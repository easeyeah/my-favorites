/**
 * 路由共享上下文：buildApp 解析完依赖后交给各路由模块（routes/*.ts）的唯一入口。
 * 路由模块只做参数解析 / 权限判定 / 组装响应——业务一律走 services，SQL 一律走 db/store。
 * 各路由模块签名统一为 mountXxx(api, ctx)；挂在根级页面的为 mountXxx(root, ctx)。
 */
import type { Context } from 'hono'
import type { BookmarkRow } from '../db/store'
import { Registry, type AdminUserRow, type UserRow } from '../db/registry'
import { UserDbManager, currentUserId } from '../db/tenancy'
import { ChangeHub } from '../services/events'
import { BrowserReimportService } from '../services/browser-reimport'
import { dispatchWebhooks } from '../services/hooks'
import { fetchGuardConfigFromEnv, type FetchGuardConfig } from '../security/fetch-guard'
import type { AppDeps } from '../app'
import { resolveRuntimeDeployment, type RuntimeDeployment } from '../deployment/runtime'
import type { DeploymentPolicy } from '../deployment/policy'
import { EntitlementDenied, type EntitlementService } from '../deployment/entitlements'
import { configureAnalyticsRuntime } from '../services/analytics'

export interface RouteContext extends Omit<AppDeps, 'registry' | 'userDbs' | 'guardConfig' | 'deployment'> {
    /** 主库注册表（用户 / 令牌 / 部署级设置 / slug 索引）——AppDeps 里可选，到这里必已解析 */
    registry: Registry
    /** 用户库池（多用户隔离：每用户独立 SQLite 文件） */
    userDbs: UserDbManager
    /** 网络守卫配置（favicon 等出站抓取用）；缺省按环境变量推断，测试可注入回环放行 */
    guardConfig: FetchGuardConfig
    /** D214 部署形态/身份策略/权益服务 */
    deployment: RuntimeDeployment
    policy: DeploymentPolicy
    entitlements: EntitlementService
    instanceId: string
    /** D50 变更广播（Store 钩子 → SSE 订阅者） */
    hub: ChangeHub
    browserReimport: BrowserReimportService
    /** 管理员门槛：非管理员返回 403 响应，管理员返回 null（调用方 `if (denied) return denied`） */
    adminRequired: (c: Context) => Response | null
    /** 书签列表：X-MF-Private 头为已鉴权管理面的显式显示开关，缺省过滤私密书签 */
    listVisibleBookmarks: (c: {
        req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined }
    }) => BookmarkRow[]
}

export function createRouteContext(deps: AppDeps): RouteContext {
    const store = deps.store
    // D68 统一部署：registry（主库注册表）/ userDbs（用户库池）——所有部署形态同一套
    // 用户名登录 + 多用户隔离，不再有 self/cloud 分叉（缺省自建实例，既有测试零改动）
    const registry = deps.registry ?? new Registry(store.db)
    const userDbs = deps.userDbs ?? new UserDbManager(deps.dataDir, store.db)
    const deployment = resolveRuntimeDeployment(registry, deps.deployment)
    const policy = deployment.policy
    const entitlements = deployment.entitlements
    // D217：自建关闭产品分析采集；仅云端可开
    configureAnalyticsRuntime({ cloud: policy.isCloud })
    store.auditInstanceId = deployment.instanceId
    if (entitlements.kind === 'cloud') {
        store.assertBookmarkCapacity = (delta, replace = false) => {
            const current = replace ? 0 : store.countBookmarks().total
            const decision = entitlements.checkQuota(currentUserId(), 'bookmarks', current, delta)
            if (decision.failure) throw new EntitlementDenied(decision.failure)
        }
    }
    // 旧单管理员部署自动 provisioning owner 用户名账号（admin/旧密码）——统一表单可登录既有数据
    if (deployment.kind === 'selfhosted') registry.ensureOwnerAccount(deps.adminPassword)
    const guardConfig = deps.guardConfig ?? fetchGuardConfigFromEnv()

    // D50：变更广播（Store 钩子 → SSE 订阅者）
    const hub = new ChangeHub()
    store.onRecorded = ch => hub.publish(ch)
    // D92：整理任务状态门铃——书签变更门铃不是任务进度（模型等待/失败/零动作/停止都没有书签变更），
    // 单独一类事件只带 taskId，数据真相仍走 REST 任务快照。回调运行在任务所属用户的上下文内。
    deps.organizeTasks.onChange = taskId =>
        hub.publish({ entity: 'organize_task', entity_id: taskId, op: 'change', device: null, user: currentUserId() })
    deps.organizeTasks.onApplied = task =>
        dispatchWebhooks(store, 'bookmark.organized', { applied: task.moved + task.converted })

    const adminRequired = (c: Context): Response | null => {
        // D218：用户台无实例管理面（自建单用户 / 云端归运营）
        return c.json(
            {
                error: 'instance_management_unavailable',
                hint: policy.isCloud
                    ? '官方云不提供实例管理；账号与设备由「账号与安全」自助管理'
                    : '自建为单用户实例，不提供系统管理与实例审计（D218）',
            },
            403,
        )
    }

    const listVisibleBookmarks = (c: {
        req: { header: (n: string) => string | undefined; query: (n: string) => string | undefined }
    }): BookmarkRow[] => {
        // D135：私密过滤进 SQL（此前 LIMIT 后 JS 过滤，含私密库的页实际条数缩水）
        return store.listBookmarks({
            folderId: c.req.query('folderId'),
            status: c.req.query('status'),
            // 原型 11：站点类型 / 有快照筛选（切片 B 分析标注后可用）
            siteType: c.req.query('siteType') || undefined,
            hasSnapshot: c.req.query('hasSnapshot') === '1',
            includePrivate: privateVisible(c),
            limit: c.req.query('limit') ? Math.min(Number(c.req.query('limit')), 1000) : undefined,
            offset: c.req.query('offset') ? Math.max(Number(c.req.query('offset')), 0) : undefined,
        })
    }

    const browserReimport = new BrowserReimportService(store, registry, deps.dataDir)
    return {
        ...deps,
        registry,
        userDbs,
        guardConfig,
        deployment,
        policy,
        entitlements,
        instanceId: deployment.instanceId,
        hub,
        browserReimport,
        adminRequired,
        listVisibleBookmarks,
    }
}

// ---------- 请求辅助（只依赖请求本身，不持有应用状态） ----------

export const esc = (v: string): string =>
    v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export const safeUser = (user: UserRow): AdminUserRow => ({
    id: user.id,
    username: user.username,
    display_name: user.display_name,
    role: user.role,
    disabled_at: user.disabled_at,
    created_at: user.created_at,
})

/** X-MF-Private 为已鉴权管理面的显式显示开关：携带才返回私密书签 */
export const privateVisible = (c: { req: { header: (n: string) => string | undefined } }): boolean =>
    c.req.header('x-mf-private') === '1'

/**
 * DEV-05 客户端标识：仅在显式信任代理（MF_TRUST_PROXY=1，自建反代白名单）时
 * 采信 X-Forwarded-For；否则用 TCP 对端地址——伪造代理头不能绕过限速。
 * D58：同时作为审计日志 source（登录失败/限速/配置变更的来源追溯）。
 */
export const clientKeyOf = (c: { req: { header: (n: string) => string | undefined }; env: unknown }): string => {
    if (process.env.MF_TRUST_PROXY === '1') {
        const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
        if (fwd) return fwd
    }
    const incoming = (c.env as { incoming?: { socket?: { remoteAddress?: string } } })?.incoming
    return incoming?.socket?.remoteAddress ?? 'local'
}
