/**
 * HTTP 装配根（技术方案 §5）：中间件 → 鉴权 → 逐个挂载路由模块 → 根级页面。
 * buildApp 注入依赖便于测试（app.request 直调）。路由实现全部在 ./routes/，
 * 本文件只保留对全部路由生效的中间件与 /healthz。
 */
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { bodyLimit } from 'hono/body-limit'
import type { LlmClient } from '@mf/ai/llm-client'
import { SERVER_VERSION } from './version'
import type { Store } from './db/store'
import type { Registry } from './db/registry'
import type { UserDbManager } from './db/tenancy'
import type { Pipeline } from './services/pipeline'
import type { OrganizeService } from './services/organize/organize'
import type { OrganizeTaskService } from './services/organize/organize-task'
import type { SemanticService } from './services/embedding/semantic'
import type { MaintenanceService } from './services/maintenance/maintenance'
import type { LinkCheckTaskService } from './services/maintenance/links-task'
import { isProductionLike, mountSecurity, setupRequired } from './security/security'
import type { FetchGuardConfig } from './security/fetch-guard'
import { createRouteContext } from './routes/context'
import type { MiddlewareHandler } from 'hono'
import { mountAdmin } from './routes/admin'
import { mountImportExport } from './routes/import-export'
import { mountBrowserReimport } from './routes/browser-reimport'
import { libraryWriteError, libraryWriteGuard } from './security/library-write-guard'
import { mountBookmarks } from './routes/bookmarks'
import { mountSearch } from './routes/search'
import { mountInbox } from './routes/inbox'
import { mountBrowser } from './routes/browser'
import { mountContent } from './routes/content'
import { mountSnapshots } from './routes/snapshots'
import { mountMaterials } from './routes/materials'
import { mountOrganize } from './routes/organize'
import { mountNav } from './routes/nav'
import { mountSync } from './routes/sync'
import { mountEvents } from './routes/events'
import { mountMaintenance } from './routes/maintenance'
import { mountSettings } from './routes/settings'
import { mountSensitive } from './routes/sensitive'
import { mountStats } from './routes/stats'
import { mountAudit } from './routes/audit'
import { mountAuth } from './routes/auth'
import { mountStatic } from './routes/static'
import { mountNavSite } from './routes/nav-site'
import { mountMaterialView } from './routes/materials'
import { mountLearning } from './routes/learning'

export type LlmFor = (purpose: 'organize' | 'summarize' | 'embedding') => LlmClient | null

export interface AppDeps {
    store: Store
    llmFor: LlmFor
    dataDir: string
    pipeline: Pipeline
    organize: OrganizeService
    /** D92：目录整理任务运行器（持久任务、分批提交、整次撤销） */
    organizeTasks: OrganizeTaskService
    semantic: SemanticService
    maintenance: MaintenanceService
    /** D105：失效检测后台任务运行器（进度真相在库里，页面切换/重启不丢） */
    linkTasks: LinkCheckTaskService
    adminPassword?: string
    /** D68 统一部署：registry（主库注册表）/ userDbs（用户库池）——所有部署形态同一套
     *  用户名登录 + 多用户隔离，不再有 self/cloud 分叉（缺省自建实例，既有测试零改动） */
    registry?: Registry
    userDbs?: UserDbManager
    /** 网络守卫配置（favicon 等出站抓取用）；缺省按环境变量推断，测试可注入回环放行 */
    guardConfig?: FetchGuardConfig
}

/**
 * D127：基线安全响应头。管理台/API/公开导航站同源；CSP 允许内联样式与脚本
 * （导航站模板与快照查看器含内联样式），但禁止外部脚本与 frame 嵌入。
 */
const baselineHeaders: MiddlewareHandler = async (c, next) => {
    await next()
    c.header('x-content-type-options', 'nosniff')
    c.header('x-frame-options', 'SAMEORIGIN')
    c.header('referrer-policy', 'strict-origin-when-cross-origin')
    c.header('permissions-policy', 'camera=(), microphone=(), geolocation=()')
    // 路由自己设置的严格 CSP（如快照净化视图 default-src 'none'）优先，全局只补缺省。
    if (!c.req.path.startsWith('/s/') && !c.res.headers.get('content-security-policy')) {
        c.header(
            'content-security-policy',
            "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
        )
    }
}

export function buildApp(deps: AppDeps): Hono {
    const ctx = createRouteContext(deps)
    const { registry, adminPassword } = ctx

    const api = new Hono().basePath('/api/v1')
    api.onError(libraryWriteError)
    // A1-3 日志脱敏：hono 默认 logger 会输出完整 path+query（含 /by-url?url= 的完整隐私 URL）。
    // 自定义 logger：只输出方法、路径模板（去 query）、状态、耗时。
    api.use(async (c, next) => {
        const start = Date.now()
        // D127：请求 ID 贯穿日志与响应头，排障时能把客户端现象与服务端耗时对上。
        const reqId = c.req.header('x-request-id') ?? crypto.randomUUID()
        c.header('x-request-id', reqId)
        await next()
        const pathOnly = c.req.path.split('?')[0]
        const ms = Date.now() - start
        console.log(`${reqId.slice(0, 8)} ${c.req.method} ${pathOnly} → ${c.res?.status ?? '?'} ${ms}ms`)
        if (ms >= 1000) console.warn(`[slow] ${reqId.slice(0, 8)} ${c.req.method} ${pathOnly} ${ms}ms`)
    })
    // DEV-05 来源白名单：CORS 不代替认证，只决定是否下发跨域头。
    // 允许：显式配置（MF_ALLOWED_ORIGINS 逗号分隔，含扩展 chrome-extension:// origin）；
    // 非生产语义下放行 localhost 与浏览器扩展开发源。未认可来源不下发 CORS 头（浏览器拒绝跨域），
    // 非浏览器请求仍走认证中间件。
    const allowedOrigins = new Set(
        (process.env.MF_ALLOWED_ORIGINS ?? '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean),
    )
    // CORS 不代替认证，只决定是否下发跨域头。API 与根路由（/auth/login、/healthz）共用同一策略，
    // 否则分离部署的 Web 管理台无法跨源登录（根路由此前无 CORS，预检必败）。
    const sharedCors = cors({
        origin: origin => {
            if (!origin) return null
            if (allowedOrigins.has(origin)) return origin
            if (!isProductionLike()) {
                if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin
                if (origin.startsWith('chrome-extension://')) return origin
                if (origin.startsWith('moz-extension://')) return origin
            }
            return null
        },
        allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-MF-Private', 'X-MF-Device'],
    })
    api.use('*', baselineHeaders)
    api.use('*', sharedCors)
    // D127：全局请求体上限（JSON 导入最大 32MB）；认证端点单独收紧到 64KB，先于鉴权执行。
    api.use(
        '*',
        bodyLimit({
            maxSize: 32 * 1024 * 1024,
            onError: c => c.json({ error: 'payload_too_large', hint: '请求体超过 32MB 上限' }, 413),
        }),
    )
    api.use(
        '/auth/*',
        bodyLimit({
            maxSize: 64 * 1024,
            onError: c => c.json({ error: 'payload_too_large', hint: '认证请求超过 64KB 上限' }, 413),
        }),
    )

    // ---------- 鉴权（F6.2 + A4-1 + DEV-05 + D68 统一） ----------
    // 注册/用户名登录对一切部署形态开放（root 级公开路由）；令牌即请求上下文。
    // setup 门槛仅在「生产语义 + 无管理员 + 无任何注册用户」时拦截（首部署可 setup 或 register 二选一）。
    mountSecurity(api, registry, adminPassword)
    api.use('*', libraryWriteGuard(ctx.store, () => ctx.browserReimport.recover()))
    // D127：服务端感知能力模块开关（随账号 prefs 落库）。关闭只拒绝该能力入口，数据与公开页保留。
    // D158：kbexport（知识库导出）接入同一汇聚点——新模块门控进这里，不另起灶台。
    api.use('*', async (c, next) => {
        const mods = (ctx.store.getPref('modules') as { navsite?: boolean; ai?: boolean; kbexport?: boolean } | null) ?? null
        const path = c.req.path
        if (mods?.navsite === false && path.startsWith('/api/v1/nav/')) {
            return c.json({ error: 'module_disabled', module: 'navsite' }, 404)
        }
        if (mods?.ai === false && (path.startsWith('/api/v1/organize/') || path === '/api/v1/bookmarks/suggest')) {
            return c.json({ error: 'module_disabled', module: 'ai' }, 404)
        }
        if (mods?.kbexport === false && path === '/api/v1/materials/export') {
            return c.json({ error: 'module_disabled', module: 'kbexport' }, 404)
        }
        return next()
    })

    // ---------- 业务路由（实现见 ./routes/；挂载顺序不影响匹配——各资源前缀互不遮蔽，
    // 同前缀内静态段先于 :id 段由各模块内部保证） ----------
    mountAdmin(api, ctx)
    mountBrowserReimport(api, ctx)
    mountImportExport(api, ctx)
    mountBookmarks(api, ctx)
    mountSearch(api, ctx)
    mountInbox(api, ctx)
    mountBrowser(api, ctx)
    mountContent(api, ctx)
    mountSnapshots(api, ctx)
    mountMaterials(api, ctx)
    mountOrganize(api, ctx)
    mountNav(api, ctx)
    mountSync(api, ctx)
    mountEvents(api, ctx)
    mountMaintenance(api, ctx)
    mountSettings(api, ctx)
    mountSensitive(api, ctx)
    mountStats(api, ctx)
    mountAudit(api, ctx)
    mountLearning(api, ctx)

    // ---------- 根级路由：健康检查 / 登录注册 / 管理台静态托管 / 公开导航站 ----------
    const root = new Hono()
    root.onError(libraryWriteError)
    root.use('*', baselineHeaders)
    root.use('*', sharedCors)
    root.use(
        '/auth/*',
        bodyLimit({
            maxSize: 64 * 1024,
            onError: c => c.json({ error: 'payload_too_large', hint: '认证请求超过 64KB 上限' }, 413),
        }),
    )
    root.get('/healthz', c =>
        c.json({
            ok: true,
            form: process.env.MF_FORM ?? 'self-hosted',
            version: SERVER_VERSION,
            // D73：所有部署同一张登录页；注册入口只由管理员控制的持久化开关决定。
            deployMode: 'unified',
            registrationOpen: registry.registrationOpen(),
            // D134：全新生产实例首账号需引导凭据——登录/注册页据此显示凭据输入
            setupRequired: setupRequired(registry),
        }),
    )
    mountAuth(root, api, ctx)
    mountStatic(root)
    mountNavSite(root, ctx)
    // D161 单条资料查看/下载的根级签名路由——必须先于 api 挂载（/materials/:id/view 不带
    // Bearer，靠短期签名放行；api 的鉴权中间件不能先截）。
    mountMaterialView(root, ctx)

    root.route('/', api)
    return root
}
