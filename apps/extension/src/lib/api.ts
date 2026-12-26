/** 服务端 API 客户端与扩展配置（storage 封装） */
import { browser } from 'wxt/browser'
import { trackExtensionEvent } from './analytics'
import {
    canonicalServiceOrigin,
    sameServiceOrigin,
    type AnalyticsEventName,
    type AnalyticsSurface,
    type DeploymentKind,
} from '@mf/shared'
import { clearCapabilityCache } from './capabilities'

/** 本机设备标识请求头。尚未生成设备 ID 时不发送，避免空值覆盖服务端绑定。 */
export async function extensionClientHeaders(): Promise<Record<string, string>> {
    try {
        const stored = (await browser.storage.local.get('mfDeviceId')).mfDeviceId
        return typeof stored === 'string' && stored ? { 'X-MF-Device': stored } : {}
    } catch {
        return {}
    }
}

/** 已保存的服务按完整源区分。 */
export interface ServerEntry {
    url: string
    /** 兼容旧版自定义名称，默认取主机名 */
    label: string
    /** 兼容旧版的服务类型 */
    mode?: 'self' | 'cloud'
    /** D214 部署形态（由 /healthz 探测；旧服务缺字段时按 selfhosted） */
    deployment?: DeploymentKind
}

/** 整理通知方式：统一在管理台设置（D107 起只有 toast / silent 两档）；silent 仅保留版本记录。 */
export type NotifyStyle = 'toast' | 'silent'

export interface ExtensionConfig {
    serverUrl: string
    /** 仅管理台联动退出时保存服务及账号的摘要，不能用于登录。 */
    resumeAccount?: string
    /** 浏览器书签树中收纳盒文件夹的扩展侧 id（与服务器端 inbox 对应） */
    inboxExtId?: string
    /** 管理台授权产生的独立扩展会话，兼容已保存的扩展令牌 */
    token?: string
    /** D67：登录身份展示名（自建=管理员；云端=用户名） */
    accountName?: string
    /** D67：服务形态（自建=self 默认 / 云端=cloud）；云地址可改后不能再从 URL 推断，显式持久化 */
    serverMode?: 'self' | 'cloud'
    /** D214：当前连接的部署形态（selfhosted / cloud） */
    deployment?: DeploymentKind
    /** 本机保存的服务列表 */
    servers?: ServerEntry[]
    /** 各服务地址的令牌记忆（切换服务免重登；config.token 恒等于当前服务的令牌） */
    serverTokens?: Record<string, string>
    /** 下拉当前选中的服务地址 */
    activeServer?: string
    /** 多端同步游标（F1.7） */
    syncCursor?: number
    /** 体检角标已读标记（按天；§10③ 「周报」正名——数据源是体检 JSON） */
    reportReadDate?: string
    /** 仅兼容旧本地配置；不再消费或覆盖服务端 notify_style，通知统一在管理台设置。 */
    notifyStyle?: NotifyStyle
    /** 原型 07：收纳盒投递口位置（1=书签栏 默认 / 2=其他书签） */
    inboxParent?: string
    /** D44：管理台删除书签时是否同步删除浏览器书签（默认关；仅对有身份映射的条目生效）。
     *  D46 起由总开关 favoritesSync 接管，此字段仅作旧配置兼容（保留=尊重用户历史选择）。 */
    syncDeleteToBrowser?: boolean
    /** D46 / D274：收藏夹双向直接同步引擎开关。连接后默认开启；用户关闭后保持关闭。 */
    favoritesSync?: boolean
    /** D274：用户对同步开关的选择。缺省表示沿用默认开启；false 表示用户主动关闭。 */
    favoritesSyncPref?: boolean
}

const DEFAULTS: ExtensionConfig = { serverUrl: 'http://127.0.0.1:3000' }

function canonicalServers(servers?: ServerEntry[]): ServerEntry[] | undefined {
    if (!servers) return servers
    const seen = new Set<string>()
    const next: ServerEntry[] = []
    for (const server of servers) {
        const url = canonicalServiceOrigin(server.url)
        if (seen.has(url)) continue
        seen.add(url)
        next.push({ ...server, url, label: server.label || new URL(url).host })
    }
    return next
}

function canonicalTokens(tokens?: Record<string, string>): Record<string, string> | undefined {
    if (!tokens) return tokens
    const next: Record<string, string> = {}
    for (const [url, token] of Object.entries(tokens)) {
        if (!token) continue
        next[canonicalServiceOrigin(url)] = token
    }
    return next
}

export async function getConfig(): Promise<ExtensionConfig> {
    const stored = await browser.storage.local.get([
        'serverUrl',
        'inboxExtId',
        'token',
        'accountName',
        'serverMode',
        'deployment',
        'servers',
        'serverTokens',
        'activeServer',
        'resumeAccount',
        'syncCursor',
        'reportReadDate',
        'notifyStyle',
        'inboxParent',
        'syncDeleteToBrowser',
        'favoritesSync',
        'favoritesSyncPref',
    ])
    const servers = canonicalServers(stored.servers as ServerEntry[] | undefined)
    const serverTokens = canonicalTokens(stored.serverTokens as Record<string, string> | undefined)
    const serverUrl = canonicalServiceOrigin((stored.serverUrl as string | undefined) || DEFAULTS.serverUrl)
    const token = stored.token as string | undefined
    return {
        ...DEFAULTS,
        ...(stored.resumeAccount ? { resumeAccount: stored.resumeAccount as string } : {}),
        serverUrl,
        ...(stored.inboxExtId ? { inboxExtId: stored.inboxExtId as string } : {}),
        ...(token ? { token } : {}),
        ...(stored.accountName ? { accountName: stored.accountName as string } : {}),
        ...(stored.serverMode ? { serverMode: stored.serverMode as 'self' | 'cloud' } : {}),
        ...(stored.deployment ? { deployment: stored.deployment as DeploymentKind } : {}),
        ...(servers ? { servers } : {}),
        ...(serverTokens ? { serverTokens } : {}),
        ...(stored.activeServer ? { activeServer: canonicalServiceOrigin(stored.activeServer as string) } : {}),
        ...(stored.syncCursor !== undefined ? { syncCursor: stored.syncCursor as number } : {}),
        ...(stored.reportReadDate ? { reportReadDate: stored.reportReadDate as string } : {}),
        ...(stored.notifyStyle ? { notifyStyle: stored.notifyStyle as NotifyStyle } : {}),
        ...(stored.inboxParent ? { inboxParent: stored.inboxParent as string } : {}),
        ...(stored.syncDeleteToBrowser !== undefined
            ? { syncDeleteToBrowser: stored.syncDeleteToBrowser as boolean }
            : {}),
        ...(stored.favoritesSync !== undefined ? { favoritesSync: stored.favoritesSync as boolean } : {}),
        ...(stored.favoritesSyncPref !== undefined ? { favoritesSyncPref: stored.favoritesSyncPref as boolean } : {}),
    }
}

export async function saveConfig(patch: Partial<ExtensionConfig>): Promise<void> {
    // D214：切换实例或账号时清空旧能力缓存，避免旧部署特权/订阅能力被新连接复用
    if (
        'serverUrl' in patch ||
        'token' in patch ||
        'accountName' in patch ||
        'activeServer' in patch ||
        'serverMode' in patch ||
        'deployment' in patch ||
        'serverTokens' in patch
    ) {
        clearCapabilityCache()
    }
    const next = { ...patch }
    if (typeof next.serverUrl === 'string' && next.serverUrl) next.serverUrl = canonicalServiceOrigin(next.serverUrl)
    if (typeof next.activeServer === 'string' && next.activeServer)
        next.activeServer = canonicalServiceOrigin(next.activeServer)
    if (next.servers) next.servers = canonicalServers(next.servers)
    if (next.serverTokens) next.serverTokens = canonicalTokens(next.serverTokens)
    await browser.storage.local.set(next)
}

/** 完成通知专用：按当前服务 + 令牌读取管理台偏好，不缓存、不使用旧本地 notifyStyle。
 * expected 绑定发起整理时的身份；请求期间退出/切服/换号时返回 null，丢弃旧身份的通知。
 * 只能在非核心完成通知路径调用；3 秒预算覆盖请求与响应体，失败降级 toast 并留下脱敏诊断。 */
export async function getServerNotifyStyle(
    expected?: Pick<ExtensionConfig, 'serverUrl' | 'token'>,
): Promise<NotifyStyle | null> {
    const account = await getConfig()
    const sameAccount = (other: Pick<ExtensionConfig, 'serverUrl' | 'token'>): boolean =>
        sameServiceOrigin(other.serverUrl, account.serverUrl) && other.token === account.token
    if (expected && !sameAccount(expected)) return null
    // 退出后不匿名读取开发服务的 owner 偏好，也不借用其他服务记忆的令牌。
    if (!account.token) return 'toast'

    let style: NotifyStyle = 'toast'
    let reason: string | null = null
    try {
        // 不走 api() 的两次配置读取，避免切服务窗口将旧地址与新令牌拼到同一请求。
        const res = await fetch(`${account.serverUrl.replace(/\/+$/, '')}/api/v1/settings/prefs`, {
            headers: { authorization: `Bearer ${account.token}`, ...(await extensionClientHeaders()) },
            signal: AbortSignal.timeout(3000),
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            priority: 'low',
        })
        if (!res.ok) {
            reason = `http_${res.status}`
        } else {
            const prefs = (await res.json()) as { notifyStyle?: unknown } | null
            if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) {
                reason = 'invalid_response'
            } else if (prefs.notifyStyle === 'toast' || prefs.notifyStyle === 'silent') {
                style = prefs.notifyStyle
            } else if (prefs.notifyStyle !== undefined) {
                reason = 'invalid_notify_style'
            }
        }
    } catch (err) {
        reason = err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'request_failed'
    }

    // 成功和失败回退都要核对身份，不能将旧账号的 silent 或 fallback 应用到新账号。
    if (!sameAccount(await getConfig())) return null
    if (reason) console.warn('[notify] server preference unavailable; falling back to toast:', reason)
    try {
        // 仅诊断，不存令牌、偏好值、响应体或原始异常；失败不影响已完成的整理。
        await browser.storage.local.set({
            mfNotifyPrefsLastError: reason ? { reason, at: new Date().toISOString() } : null,
        })
    } catch {
        console.warn('[notify] preference diagnostic could not be stored')
    }
    return sameAccount(await getConfig()) ? style : null
}

const EVENTS = [
    'bookmark_saved',
    'install',
    'import_completed',
    'stage1_result_viewed',
    'diff_accepted',
    'organize_applied',
    'nav_generated',
    'ntp_enabled',
    'inbox_auto_sorted',
    'snapshot_created',
    'weekly_report_clicked',
    'browser_reordered',
] as const
export type EventName = (typeof EVENTS)[number]

/**
 * D213：版本化事件（使用已认证配置 + 扩展端队列；未授权时服务端拒绝且不入队）。
 * 失败只记本地原因计数，不阻塞业务。
 */
export async function trackEvent<K extends AnalyticsEventName>(
    name: K,
    props: Record<string, unknown>,
    surface: AnalyticsSurface = 'extension',
): Promise<void> {
    try {
        const cfg = await getConfig()
        if (!cfg.token || !cfg.serverUrl) return
        // D217：自建不入队；仅 cloud / serverMode=cloud 才走同意检查与上报
        await trackExtensionEvent(
            {
                serverUrl: cfg.serverUrl,
                token: cfg.token,
                accountName: cfg.accountName,
                deployment: cfg.deployment,
                serverMode: cfg.serverMode,
            },
            name,
            props,
            surface,
        )
    } catch {
        // 分析永不阻塞业务
    }
}

/**
 * 旧事件名兼容入口：
 *  - install / bookmark_saved 映射到版本化契约（浏览器 UI 层能可靠观测的事实）；
 *  - 其余旧事件由服务端权威业务记录或已退役（ntp_enabled / stage1_result_viewed 仅作历史参考），不再上报。
 */
export async function sendEvent(name: EventName, _props?: Record<string, unknown>): Promise<void> {
    if (name === 'install') {
        await trackEvent('install', { source: 'unknown' })
        return
    }
    if (name === 'bookmark_saved') {
        await trackEvent('bookmark_saved', { surface: 'extension', persisted: true, duplicate: false })
    }
}

export async function api<T>(pathname: string, init?: RequestInit & { idempotencyKey?: string }, stillCurrent?: () => boolean): Promise<T> {
    const { serverUrl, token } = await getConfig()
    if (stillCurrent && !stillCurrent()) throw new Error('request_superseded')
    const headers: Record<string, string> = {
        'content-type': 'application/json',
        ...(init?.headers as Record<string, string> | undefined),
    }
    if (init?.idempotencyKey) headers['Idempotency-Key'] = init.idempotencyKey
    if (token) headers['Authorization'] = `Bearer ${token}`
    Object.assign(headers, await extensionClientHeaders())
    const res = await fetch(`${serverUrl}/api/v1${pathname}`, { ...init, headers })
    if (!res.ok) {
        // 读响应体里的校验详情（zod 400 会带 issues），错误信息可诊断
        let detail = ''
        try {
            const body = (await res.json()) as { detail?: unknown; error?: string; hint?: string }
            if (body.error) detail = body.error
            if (body.hint) detail += ` ${body.hint}`
            if (Array.isArray(body.detail)) {
                detail +=
                    ' ' +
                    body.detail
                        .map(d => JSON.stringify(d))
                        .join('; ')
                        .slice(0, 300)
            }
        } catch {
            // body 非 JSON
        }
        throw new Error(`api ${pathname} failed: HTTP ${res.status}${detail ? ` — ${detail}` : ''}`)
    }
    return (await res.json()) as T
}

// ---------- API 类型 ----------
export interface BookmarkDto {
    id: string
    folder_id: string
    url_canonical: string
    title: string
    status: string
    duplicate?: boolean
}
export interface SuggestDto {
    emptyReason?: 'unconfigured' | 'restricted' | 'invalid_evidence' | 'uncertain' | 'no_match' | 'model_failed'
    category: string
    confidence: number
    source: 'domain_cache' | 'domain_map' | 'keyword' | 'llm' | 'none'
    folderId: string | null
    folderPath: string[]
    privacy: boolean
    candidates?: Array<{
        folderId: string
        name: string
        path: string[]
        confidence: number
        source: 'domain_cache' | 'domain_map' | 'keyword' | 'folder_match' | 'llm'
        reason: string
    }>
    newCategorySuggestions?: string[]
    llmCategorySuggestion?: { name: string; confidence: number; tags?: string[] } | null
    /** D156：新建建议命中已有同义目录的软提示（只提示，不阻止新建） */
    similarExisting?: { folderId: string; name: string }
}
export interface FolderDto {
    id: string
    name: string
    parent_id: string | null
    is_system_inbox: number
}

/** 收纳盒面板条目（原型 06 状态机） */
export interface InboxItemDto {
    id: string
    title: string
    url_canonical: string
    added_at: string
    is_private: number
    state: 'pending' | 'classifying' | 'placed' | 'ambiguous' | 'privacy_hold' | 'retry' | string
    confidence: number | null
    reason: string | null
    attempts: number
    suggestCategory: string | null
    domainRuleFolderId: string | null
}

export interface InboxPlacedDto {
    bookmark_id: string
    title: string
    url_canonical: string
    reason: string | null
    updated_at: string
    version_id: string | null
    /** D54：归位目标目录名（回答「它去哪了」） */
    folder_name: string | null
    /** D91：1 = 已自动转资料（去向显示「资料库」，撤销走 convert_version_id） */
    materialized?: number
    convert_version_id?: string | null
}

export interface VersionDto {
    id: string
    session_id: string | null
    kind: string
    reverted: number
    created_at: string
    actionCount: number
    label?: string | null
}
/** D27 act + undo：一次调用直接生效；actions 为只读明细（事后呈现，不承担确认职责） */
export interface OrganizeRunDto {
    sessionId: string
    status: 'applied' | 'answered'
    answer: string
    actions: Array<{
        type: 'move' | 'rename' | 'merge' | 'createFolder' | string
        bookmarkId?: string
        bookmarkTitle?: string
        fromFolder?: string
        toFolder?: string
        mergeFrom?: string[]
        folderName?: string
    }> | null
    versionId?: string
    applied?: number
    conflicts?: Array<{ bookmarkId: string; reason: string }>
}
/** 上传 MHTML 快照（F2.4 一键快照） */
export async function uploadSnapshot(bookmarkId: string, mhtml: ArrayBuffer): Promise<{ id: string; size: number }> {
    const { serverUrl, token } = await getConfig()
    const res = await fetch(`${serverUrl}/api/v1/snapshots?bookmarkId=${encodeURIComponent(bookmarkId)}`, {
        method: 'POST',
        headers: { 'content-type': 'message/rfc822', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: mhtml,
    })
    if (!res.ok) throw new Error(`snapshot upload failed: HTTP ${res.status}`)
    return (await res.json()) as { id: string; size: number }
}

export interface WeeklyReport {
    findings: { dead?: number; suspect?: number; groups?: number }
    created_at: string
}

/** 体检报告拉取（F5.5 留存钩子④；无周报生成 job，§10③ 正名） */
export async function fetchWeeklyReport(): Promise<WeeklyReport | null> {
    try {
        return await api<WeeklyReport>('/maintenance/report/latest?type=link_check', {})
    } catch {
        return null
    }
}

export interface NavDataDto {
    title: string
    groups: Array<{
        name: string
        items: Array<{
            title: string
            url: string
            favicon: string | null
            dead?: boolean
            summary?: string | null
            siteType?: string | null
            hasSnapshot?: boolean
        }>
    }>
}
