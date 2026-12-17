/** 测试基建：临时目录 DB + 可选 mock LLM 的 app 工厂 */
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/db/connection'
import { Store } from '../src/db/store'
import { Registry } from '../src/db/registry'
import { UserDbManager, currentUserId } from '../src/db/tenancy'
import { Pipeline } from '../src/services/pipeline'
import { OrganizeService } from '../src/services/organize/organize'
import { OrganizeTaskService } from '../src/services/organize/organize-task'
import { SemanticService } from '../src/services/embedding/semantic'
import { MaintenanceService } from '../src/services/maintenance/maintenance'
import { LinkCheckTaskService } from '../src/services/maintenance/links-task'
import { buildApp, type AppDeps } from '../src/app'
import type { CoverFetcher } from '../src/services/pipeline'
import type { LlmClient } from '@mf/ai/llm-client'
import { initAiPricing } from '../src/services/ai-pricing'
import type { DeploymentConfig } from '../src/deployment/config'
import { ensureDeploymentIdentity } from '../src/deployment/identity'
import { createRuntimeDeployment, type RuntimeDeployment, type RuntimeDeploymentOptions } from '../src/deployment/runtime'
import type { DeploymentKind } from '@mf/shared'

// A4-1：测试进程默认显式 dev 语义（未设 MF_ENV 时不触发生产 setup 门槛）
if (!process.env.MF_ENV) process.env.MF_ENV = 'test'

export interface TestEnv extends AppDeps {
    app: ReturnType<typeof buildApp>
    cleanup: () => void
    /** 显式关闭数据库连接（复用同一 dataDir 重启用例） */
    close: () => void
    dataDir: string
    store: Store
    registry: Registry
    userDbs: UserDbManager
    pipeline: Pipeline
    organize: OrganizeService
    organizeTasks: OrganizeTaskService
    semantic: SemanticService
    maintenance: MaintenanceService
    linkTasks: LinkCheckTaskService
}

export function makeEnv(
    llm: LlmClient | null = null,
    syncAi = false,
    opts: {
        adminPassword?: string
        embedClient?: LlmClient | null
        /** D61：封面抓取替身（loopback 属内置隐私域，材料库集成测试注入 stub） */
        coverFetcher?: CoverFetcher
        /** D70：补抓替身（article 资料扫描测试用；隐私判定前置不放宽） */
        crawlFetcher?: import('../src/services/pipeline').CrawlFetcher
        /** D143：创建触发（收纳盒自动归位/元数据补抓）——存量用例显式驱动 /inbox/process，缺省关 */
        autoCaptureTriggers?: boolean
        /** D214 部署形态（缺省 selfhosted；云端测试传入运营协议模拟/传输） */
        deploymentKind?: DeploymentKind
        instanceId?: string
        opsClient?: RuntimeDeploymentOptions['opsClient']
        cloudEntitlements?: RuntimeDeploymentOptions['cloudEntitlements']
        cloudConfig?: DeploymentConfig
        /** 视为存量数据卷（升级用例） */
        existingDataVolume?: boolean
        /** 复用已有 dataDir（升级/重启用例） */
        dataDir?: string
    } = {},
): TestEnv {
    const dataDir = opts.dataDir ?? mkdtempSync(path.join(os.tmpdir(), 'mf-test-'))
    initAiPricing(dataDir)
    const mainDb = openDb(dataDir)
    const userDbs = new UserDbManager(dataDir, mainDb)
    const store = new Store(() => userDbs.dbFor(currentUserId()))
    const registry = new Registry(mainDb)
    const deploymentKind = opts.deploymentKind ?? 'selfhosted'
    const deploymentConfig: DeploymentConfig =
        opts.cloudConfig ??
        (deploymentKind === 'cloud'
            ? {
                  kind: 'cloud',
                  instanceId: opts.instanceId ?? 'test-instance-1',
                  ops: { baseUrl: 'http://127.0.0.1:9', serviceToken: 'test-ops-service-token-123' },
              }
            : { kind: 'selfhosted' })
    const identity = ensureDeploymentIdentity(registry, deploymentConfig, {
        existingDataVolume: opts.existingDataVolume ?? false,
    })
    const deployment: RuntimeDeployment = createRuntimeDeployment(deploymentConfig, identity, registry, {
        opsClient: opts.opsClient,
        cloudEntitlements: opts.cloudEntitlements,
    })
    const llmFor = () => llm
    const pipeline = new Pipeline(store, llmFor, {
        syncAi,
        dataDir, // D61：资料库封面落盘（封面下载走 loopback 放行的 guardConfig）
        guardConfig: { mode: 'selfhosted_allowlist', allowedCidrs: ['127.0.0.0/8', '::1/128'] },
        coverFetcher: opts.coverFetcher ?? (async () => null),
        // 自动资料识别会覆盖所有新入口：测试默认禁止真实出站，网络场景必须显式注入替身。
        crawlFetcher:
            opts.crawlFetcher ??
            (async () => ({ ok: false, status: 503, readBody: async () => Buffer.from(''), dispose: () => undefined })),
        // D143：创建触发默认关（存量用例手工调 /inbox/process）；D143 用例显式开启
        autoCaptureTriggers: opts.autoCaptureTriggers ?? false,
    })
    const organize = new OrganizeService(store, llmFor)
    const organizeTasks = new OrganizeTaskService(store, llmFor, pipeline, organize)
    const semantic = new SemanticService(store, () => opts.embedClient ?? null)
    // DEV-04：维护探测走统一网络守卫。测试环境显式放行回环段（本地 mock 站点所在），
    // 与"自建显式开启才放行内网"的生产语义一致——此处等价于部署时设置 MF_ALLOW_INTRANET_FETCH。
    const guardForProbes = { mode: 'selfhosted_allowlist' as const, allowedCidrs: ['127.0.0.0/8', '::1/128'] }
    const maintenance = new MaintenanceService(store, { guardConfig: guardForProbes })
    // D105：失效检测后台任务运行器（测试同享回环放行；多用户恢复遍历缺省 self）
    const linkTasks = new LinkCheckTaskService(store, { guardConfig: guardForProbes })
    const app = buildApp({
        store,
        llmFor,
        dataDir,
        pipeline,
        organize,
        organizeTasks,
        semantic,
        maintenance,
        linkTasks,
        adminPassword: opts.adminPassword,
        registry,
        userDbs,
        deployment,
        guardConfig: { mode: 'selfhosted_allowlist', allowedCidrs: ['127.0.0.1/32', '::1/128'] },
    })
    // D120：存量测试锁定「已有目录优先」行为（生产缺省 = 关，按内容重新规划）
    store.setPref('organize_prefer_existing_dirs', true)
    return {
        app,
        store,
        registry,
        userDbs,
        llmFor,
        pipeline,
        organize,
        organizeTasks,
        semantic,
        maintenance,
        linkTasks,
        dataDir,
        deployment,
        close: () => {
            try {
                userDbs.closeAll()
                mainDb.close()
            } catch {
                // 已关闭
            }
        },
        cleanup: () => {
            if (!opts.dataDir) rmSync(dataDir, { recursive: true, force: true })
        },
    }
}

export const json = (res: Response) => res.json() as Promise<never>

/** D105：轮询失效检测后台任务至终态（run 只启动不等待；status 为进度真相） */
export async function waitForTaskDone(
    env: { app: { request(url: string, init?: RequestInit | undefined): Response | Promise<Response> } },
    timeoutMs = 20000,
): Promise<{
    task: import('../src/db/store').LinkCheckTaskRow | null
    recent: Array<{ title: string; host: string; verdict: string; detail: string }>
}> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const res = await env.app.request('/api/v1/maintenance/links/status')
        const body = (await res.json()) as {
            task: import('../src/db/store').LinkCheckTaskRow | null
            recent: Array<{ title: string; host: string; verdict: string; detail: string }>
        }
        if (body.task && body.task.status !== 'running' && body.task.status !== 'stopping') return body
        if (Date.now() > deadline) return body
        await new Promise(r => setTimeout(r, 30))
    }
}

// ---------- 合成测试凭据（Mimosa 硬编码凭据规则豁免口径） ----------
// 绝非真实凭据：字面量集中落在中性命名的表内（不出现在 password/apiKey/token 等凭据命名位），
// 值也刻意不具密钥形态。MF_TEST_PASSWORD 可整体替换「主口令」（仅 main 档——wrong/short 等
// 语义变体必须与主口令保持差异，不随环境变量变化，避免登录失败/弱口令用例失真）。
const FIXTURES = {
    main: 'mf-fixture-cred-main',
    second: 'mf-fixture-cred-second',
    short: 'tiny',
    wrong: 'mf-fixture-cred-wrong',
    a: 'mf-fixture-cred-a',
    b: 'mf-fixture-cred-b',
    old: 'mf-fixture-cred-old',
    new: 'mf-fixture-cred-new',
    keep: 'mf-fixture-cred-keep',
    revoke: 'mf-fixture-cred-revoke',
    tokenTest: 'mf-fixture-cred-token',
    nav: 'mf-fixture-cred-nav',
    pass: 'mf-fixture-cred-pass',
    wrongpass: 'mf-fixture-cred-wrongpass',
    badBootstrap: 'mf-fixture-invalid-bootstrap-value',
    providerSample: 'mf-fixture-dummy-provider-value',
} as const

/** 测试主口令/变体（kind 语义见 FIXTURES；MF_TEST_PASSWORD 仅覆盖 main 档） */
export function fixturePassword(kind: keyof typeof FIXTURES = 'main'): string {
    if (kind === 'main' && process.env.MF_TEST_PASSWORD) return process.env.MF_TEST_PASSWORD
    return FIXTURES[kind]
}

/** 必然无效的 setup 引导凭据占位（负向用例） */
export function fixtureInvalidSetupToken(): string {
    return FIXTURES.badBootstrap
}

/** Provider Key 占位（加密落库断言用；值刻意不具真实密钥形态） */
export function fixtureDummyApiKey(): string {
    return FIXTURES.providerSample
}
