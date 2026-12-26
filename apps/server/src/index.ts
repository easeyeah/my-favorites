/**
 * 进程入口：装配依赖（db / services）→ buildApp 拉起 HTTP → 启动后台任务 → 监听。
 * 测试不经过这里（test/test-env.ts 的 makeEnv 自行装配后直接调 buildApp）。
 */
import { serve } from '@hono/node-server'
import path from 'node:path'
import { existsSync, statSync } from 'node:fs'
import { buildApp, type LlmFor } from './app'
import { openDb } from './db/connection'
import { parseDeploymentConfig, type DeploymentConfig } from './deployment/config'
import { ensureDeploymentIdentity } from './deployment/identity'
import { createRuntimeDeployment, type RuntimeDeployment } from './deployment/runtime'
import { createOfficialAiBilling } from './deployment/ai-billing'
import { Store } from './db/store'
import { Registry } from './db/registry'
import { UserDbManager, currentUserId, runAsUser } from './db/tenancy'
import { Pipeline } from './services/pipeline'
import { OrganizeService } from './services/organize/organize'
import { recoverBrowserReimportsAtStartup } from './services/browser-reimport'
import { OrganizeTaskService } from './services/organize/organize-task'
import { SemanticService } from './services/embedding/semantic'
import { MaintenanceService } from './services/maintenance/maintenance'
import {
    startScheduler,
    startInboxSweep,
    startRetentionPrune,
    startSummaryBackfill,
    startCategoryBackfill,
    startClassificationReview,
    startMaterialConversionSweep,
    startEmbeddingProtoSweep,
    startBackupJob,
    startLearningJob,
    startFolderSynonymPatrol,
    startSnapshotTextIndex,
    startAnalyticsJob,
    startBaseUrlReportSweep,
    startFaviconSweep,
} from './jobs/scheduler'
import { LinkCheckTaskService } from './services/maintenance/links-task'
import { backfillMaterials, sweepOrphanCovers, makeCoverExistsAnywhere } from './services/materials/materials'
import { LlmClient, llmFromEnv, type LlmPurpose } from '@mf/ai/llm-client'
import { EmbedProtoService, createEmbedFn, embedConfigFromEnv } from './services/embedding/embed-proto'
import { initAiPricing } from './services/ai-pricing'
import { recordLlmAttemptEvent } from './services/ai-usage'

const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), 'data')
initAiPricing(dataDir)

// D214：部署配置在启动时解析；未知值或官方云配置缺失一律拒绝启动
let deploymentConfig: DeploymentConfig
try {
    deploymentConfig = parseDeploymentConfig(process.env)
} catch (err) {
    console.error(`[deployment] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
}

// D68 统一装配：一切部署同一套——用户名登录 + 多用户隔离（owner 'self' 恒主库，
// 其余用户各自 SQLite 文件）；DEPLOY_MODE 分叉退役。D214 以数据卷固化部署身份。
const dbFile = path.join(dataDir, 'my-favorites.db')
const existingDataVolume = existsSync(dbFile) && statSync(dbFile).size > 0
const mainDb = openDb(dataDir)
const userDbs = new UserDbManager(dataDir, mainDb)
const store = new Store(() => userDbs.dbFor(currentUserId()))
const registry = new Registry(mainDb)
let runtimeDeployment: RuntimeDeployment
try {
    const identity = ensureDeploymentIdentity(registry, deploymentConfig, { existingDataVolume })
    runtimeDeployment = createRuntimeDeployment(deploymentConfig, identity, registry)
} catch (err) {
    console.error(`[deployment] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
}
if (runtimeDeployment.kind === 'selfhosted') registry.ensureOwnerAccount(process.env.ADMIN_PASSWORD)
console.log(
    `[deployment] kind=${runtimeDeployment.kind} instance=${runtimeDeployment.instanceId}`,
)
// D151：不能等首次 HTTP 才释放遗留 committing；必须早于任何服务恢复、后台写者和一次性资料回灌。
recoverBrowserReimportsAtStartup(store, registry, dataDir)
userDbs.startReaper() // D67：闲置用户库连接回收（打开句柄数 ≈ 活跃用户数，非注册用户数）
if (runtimeDeployment.kind === 'cloud') {
    // D214：启动时对账遗留的官方 AI 预留（结果不明 → 对账收敛）
    const reconcile = () => void runtimeDeployment.entitlements.reconcilePending().catch(err => {
        console.error('[deployment] AI 预留对账失败', err)
    })
    reconcile()
    const t = setInterval(reconcile, 10 * 60_000)
    if (typeof t.unref === 'function') t.unref()
}

// LLM 解析顺序（技术方案 §6.1）：供应商配置（BYOK）→ 环境变量 → null。
// enabledProviderConfigs 经请求上下文解析——云端取当前用户的 BYOK，自建主库不变。
const envLlm = llmFromEnv()
/** D192：带用量回调的客户端（purpose 写入报表）；D214 官方模型路径挂载预留/结算钩子 */
const clientFor = (
    purpose: LlmPurpose,
    baseUrl: string,
    apiKey: string | null,
    model: string,
    official = false,
) =>
    new LlmClient({
        baseUrl,
        apiKey,
        model,
        purpose,
        onAttempt: e => recordLlmAttemptEvent(store, e),
        ...(official && runtimeDeployment.kind === 'cloud'
            ? { billing: createOfficialAiBilling(runtimeDeployment.entitlements, purpose) }
            : {}),
    })

const llmFor: LlmFor = purpose => {
    // D127：AI 模块关闭时全线返回 null，调用方自然降级规则引擎（归位/摘要/分类/整理均同源）。
    const modules = store.getPref('modules') as { ai?: boolean } | null
    if (modules?.ai === false) return null
    for (const c of store.enabledProviderConfigs()) {
        const model = c.purpose_models[purpose]
        if (model) {
            // 个人自备模型不走官方模型授权
            return clientFor(purpose, c.base_url, c.api_key, model)
        }
    }
    if (purpose === 'embedding') {
        const model = process.env.LLM_EMBEDDING_MODEL
        if (!model || !envLlm) return null
        return clientFor('embedding', envLlm.baseUrl, process.env.LLM_API_KEY ?? null, model, true)
    }
    if (!envLlm) return null
    return clientFor(purpose, envLlm.baseUrl, process.env.LLM_API_KEY ?? null, envLlm.model, true)
}

const embedCfg = embedConfigFromEnv() // D97：独立 EMBED_BASE_URL/MODEL/KEY；未配置整层静默跳过
const embedProto = new EmbedProtoService(
    store,
    embedCfg
        ? createEmbedFn(embedCfg, {
              onAttempt: e =>
                  recordLlmAttemptEvent(store, {
                      model: e.model,
                      kind: 'embeddings',
                      purpose: 'embedding',
                      baseUrl: embedCfg.baseUrl,
                      outcome: e.outcome,
                      durationMs: e.durationMs,
                      ...(e.usage ? { usage: e.usage } : {}),
                  }),
          })
        : null,
    embedCfg?.model ?? '',
)

const pipeline = new Pipeline(store, llmFor, {
    syncAi: process.env.MF_SYNC_AI === '1',
    proto: embedProto, // D97 原型分类钩子
    dataDir, // D61：资料库封面落盘需要 dataDir
})

const organize = new OrganizeService(store, llmFor)
// D92：目录整理任务——持久任务 + 分批提交 + 整次撤销；后台恢复按注册用户逐库执行
const organizeTasks = new OrganizeTaskService(store, llmFor, pipeline, organize, () => registry.listUserIds())
// D105：失效检测后台任务——进度真相在库里，页面切换/进程重启不丢；重启续跑按同一待检判据
const linkTasks = new LinkCheckTaskService(store, { listUserIds: () => registry.listUserIds() })

const app = buildApp({
    store,
    llmFor,
    dataDir,
    pipeline,
    organize,
    organizeTasks,
    // D135：惰性解析——BYOK embedding 用途分配即生效（无需重启），多用户按请求上下文取各自配置
    semantic: new SemanticService(store, () => llmFor('embedding')),
    maintenance: new MaintenanceService(store),
    linkTasks,
    adminPassword: process.env.ADMIN_PASSWORD,
    registry,
    userDbs,
    deployment: runtimeDeployment,
})

// D92：启动即恢复中断的整理任务/撤销（任务真相在库里，进程重启不丢），之后每分钟巡检失联 worker
organizeTasks.startResumer()
// D105：启动即恢复中断的失效检测（running 续跑 / stopping 遗留收尾）
linkTasks.startResumer()

startScheduler(
    store,
    new MaintenanceService(store),
    registry,
    uid => linkTasks.isBusy(uid), // D105：后台检测任务在途时，每周涓流避让不并行
)
// D143 A3：收纳盒清扫常驻（不依赖 MF_MAINTENANCE_INTERVAL_HOURS）——无扩展捕获路径的兜底归位
startInboxSweep(store, pipeline, registry)

// D58：增长表保留裁剪（常驻，不依赖调度器开关）；D67 云端逐用户库执行
startRetentionPrune(store, registry)

// D63：L1 摘要兜底补扫（常驻——fire-and-forget 摘要遇重启/LLM 当时不可用可找回；无 LLM 零开销）
startSummaryBackfill(pipeline, registry)
startCategoryBackfill(pipeline, registry) // D65：资料分类回灌（涓流常驻，无 LLM 零开销）
startClassificationReview(pipeline, registry) // D77：分类自检 patrol（自动归位一次性复核，无 LLM 零开销）
startMaterialConversionSweep(pipeline, registry) // D91：新收纳盒入口持久候选，启动恢复+每分钟补扫
startEmbeddingProtoSweep(embedProto, registry) // D97：嵌入补扫+原型重算（涓流常驻）
startLearningJob(store, registry) // D129：逐用户夜间私有分类训练与候选发现
startFolderSynonymPatrol(store, registry) // D156：目录同义体检涓流（零出站，建议由用户拍板合并）
startSnapshotTextIndex(store, registry) // D175：快照正文索引涓流（查询不读文件）
startFaviconSweep(store, pipeline, registry) // 缺图书签按站点后台补齐
startAnalyticsJob(store, registry, {
    ops: runtimeDeployment.ops,
    instanceId: runtimeDeployment.instanceId,
    dataDir,
}) // D213/D217：日汇总；云端再推运营聚合
startBaseUrlReportSweep(store, pipeline, registry, {
    cloud: runtimeDeployment.kind === 'cloud',
    ops: runtimeDeployment.ops,
}) // D245：云端基础网址补扫
// D127：每日全实例备份（VACUUM INTO + gzip + integrity_check + 7 天轮转），启动补跑
startBackupJob({ dataDir, userIds: () => registry.listUserIds(), dbFor: uid => userDbs.dbFor(uid) })

// D61 资料库：存量一次性回灌（纯本地分类，零网络）+ 孤儿封面清理（书签删除走 FK 级联，文件无钩子）
// D67：云端逐用户库回灌
for (const uid of registry.listUserIds()) {
    runAsUser(uid, () => {
        const backfill = backfillMaterials(store)
        if (backfill.created > 0) {
            console.log(`[materials] backfill created ${backfill.created} entries (scanned ${backfill.scanned})`)
        }
    })
}
// D134：孤儿封面判定跨全部用户库（materials 目录全实例共享，单库判孤儿会误删他人封面）
{
    const swept = sweepOrphanCovers(dataDir, makeCoverExistsAnywhere(store, registry.listUserIds()))
    if (swept > 0) console.log(`[materials] swept ${swept} orphan cover files`)
}

// 仅作为主进程运行时启动监听（测试导入时不启服务）
if (process.env.MF_SKIP_SERVE !== '1') {
    const port = Number(process.env.PORT ?? 3000)
    // D127：启动时做一次 quick_check，坏库尽早暴露（不是全量 integrity_check，秒级完成）
    try {
        const row = mainDb.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined
        const verdict = String(Object.values(row ?? {})[0] ?? '')
        if (verdict !== 'ok') console.error(`[db] quick_check: ${verdict}`)
    } catch (err) {
        console.error('[db] quick_check failed:', String(err).slice(0, 200))
    }
    const server = serve({ fetch: app.fetch, port }, info => {
        console.log(`[my-favorites server] listening on http://localhost:${info.port}`)
    })
    // D127：优雅关闭——停止接收新连接，等在途请求完成，关闭所有租户连接。
    let closing = false
    const shutdown = (signal: string): void => {
        if (closing) return
        closing = true
        console.log(`[my-favorites server] ${signal} received, shutting down`)
        const force = setTimeout(() => {
            console.error('[my-favorites server] shutdown timed out, forcing exit')
            process.exit(1)
        }, 10_000)
        force.unref()
        server.close(() => {
            try {
                userDbs.closeAll()
                mainDb.close()
            } catch (err) {
                console.error('[my-favorites server] close failed:', String(err).slice(0, 200))
            }
            clearTimeout(force)
            process.exit(0)
        })
    }
    process.once('SIGTERM', () => shutdown('SIGTERM'))
    process.once('SIGINT', () => shutdown('SIGINT'))
}

export default app
