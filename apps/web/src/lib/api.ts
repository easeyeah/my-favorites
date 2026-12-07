/**
 * 服务端 API 客户端与领域类型（管理台唯一数据出口）。
 * 配置持久化：serverUrl → localStorage；token → localStorage（记住设备）或 sessionStorage（会话级）。
 * 演示模式（?mock / VITE_MOCK=1）：网络层统一改走 lib/mock.ts 的内存后端，页面代码无感知。
 */
import { isMock, mockBlob, mockRequestAsync, mockRootPost, MOCK_SERVER_INFO } from './mock'

const CONFIG_KEY = 'mf-admin-config'
const TOKEN_KEY = 'mf-admin-token'

export interface AdminConfig {
    serverUrl: string
    token: string
}

export interface HealthInfo {
    ok: boolean
    form: string
    version: string
    deployMode?: 'unified' | 'self' | 'cloud'
    registrationOpen?: boolean
}

export interface AuthIdentity {
    userId: string
    username: string | null
    displayName: string | null
    role: 'admin' | 'user'
    isAdmin: boolean
    registrationOpen: boolean
    deployMode: 'unified' | 'self' | 'cloud'
}

export interface SystemUser {
    id: string
    username: string
    display_name: string | null
    role: 'admin' | 'user'
    disabled_at: string | null
    created_at: string
}

/** 由页面托管方式推断默认服务端：同源即服务端（生产由服务端静态托管；dev 由 vite 代理到 3000） */
export function defaultServerUrl(): string {
    if (typeof location === 'undefined') return 'http://127.0.0.1:3000'
    if (location.protocol.startsWith('http')) return location.origin
    return 'http://127.0.0.1:3000'
}

export function loadConfig(): AdminConfig {
    let saved: Partial<AdminConfig> = {}
    try {
        saved = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? '{}') as Partial<AdminConfig>
    } catch {
        /* 忽略坏配置，回退默认 */
    }
    const token =
        localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY) ?? tokenFor(saved.serverUrl ?? '')
    return {
        serverUrl: saved.serverUrl ?? defaultServerUrl(),
        token,
    }
}

export function saveServerUrl(serverUrl: string): void {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ serverUrl }))
}

// ---------- 多服务端：列表 + 按服务端记忆令牌（切换免重复登录） ----------

const SERVERS_KEY = 'mf-servers'
const TOKENS_KEY = 'mf-tokens'

/** 官方云服务地址（云形态上线前的规划常量；上线后零改动生效） */
export const OFFICIAL_CLOUD_URL = 'https://cloud.my-favorites.app'

export function loadServerList(): string[] {
    try {
        const list = JSON.parse(localStorage.getItem(SERVERS_KEY) ?? '[]') as string[]
        return Array.isArray(list) ? list : []
    } catch {
        return []
    }
}

export function saveServerList(urls: string[]): void {
    localStorage.setItem(SERVERS_KEY, JSON.stringify(urls))
}

export function tokenFor(serverUrl: string): string {
    try {
        const map = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? '{}') as Record<string, string>
        return map[serverUrl] ?? ''
    } catch {
        return ''
    }
}

export function rememberTokenFor(serverUrl: string, token: string): void {
    let map: Record<string, string> = {}
    try {
        map = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? '{}') as Record<string, string>
    } catch {
        /* 忽略坏数据 */
    }
    if (token) map[serverUrl] = token
    else delete map[serverUrl]
    localStorage.setItem(TOKENS_KEY, JSON.stringify(map))
}

/** 记住设备 → 长期保存在 localStorage；否则仅当前标签会话。带 serverUrl 时同时按服务端记忆令牌 */
export function storeToken(token: string, remember: boolean, serverUrl?: string): void {
    sessionStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(TOKEN_KEY)
    if (serverUrl) rememberTokenFor(serverUrl, token)
    if (!token) return
    ;(remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token)
}

export class ApiError extends Error {
    constructor(
        public status: number,
        public path: string,
        message: string,
    ) {
        super(message)
        this.name = 'ApiError'
    }
}

export function apiUrl(cfg: AdminConfig, path: string): string {
    return `${cfg.serverUrl.replace(/\/$/, '')}${path}`
}

// ---------- D43「显示私密」：管理台可见性开关（服务端边界 = X-MF-Private 请求头） ----------

/** localStorage 键名（「显示私密」开关的持久化位；非凭据） */
const PRIVATE_VISIBLE_STORAGE_KEY = 'mf-show-private'

export function loadPrivateVisible(): boolean {
    try {
        return localStorage.getItem(PRIVATE_VISIBLE_STORAGE_KEY) === '1'
    } catch {
        return false
    }
}

/** 状态持久：刷新后保持上次的私密可见性 */
export function savePrivateVisible(v: boolean): void {
    try {
        localStorage.setItem(PRIVATE_VISIBLE_STORAGE_KEY, v ? '1' : '0')
    } catch {
        /* 忽略存储失败 */
    }
}

/** 读类接口统一携带：开 → 显示私密项；关（默认）→ 服务端过滤（DEV-02 边界不变） */
function privateHeaders(): Record<string, string> {
    return loadPrivateVisible() ? { 'X-MF-Private': '1' } : {}
}

async function api<T>(cfg: AdminConfig, path: string, init?: RequestInit, timeoutMs = 10 * 60_000): Promise<T> {
    if (isMock()) {
        const bodyStr = typeof init?.body === 'string' ? init.body : undefined
        const data = await mockRequestAsync(init?.method ?? 'GET', path, {
            query: new URLSearchParams(path.split('?')[1] ?? ''),
            body: bodyStr ? (JSON.parse(bodyStr) as unknown) : undefined,
            headers: init?.headers as Record<string, string> | undefined,
        })
        if (data === undefined) throw new ApiError(404, path, '演示模式未覆盖该接口')
        return data as T
    }
    let res: Response
    try {
        // D82：调用方信号（视图切换取消旧请求）与长兜底超时合并——任一触发即中止。
        // 长兜底：维护任务（死链探测）是同步长任务，可达数分钟
        const timeout = AbortSignal.timeout(timeoutMs)
        res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
            headers: {
                'content-type': 'application/json',
                ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
                ...(init?.headers as Record<string, string> | undefined),
            },
        })
    } catch (err) {
        // 调用方主动取消（视图切换）原样抛出，与网络失败区分——刷新批次据此静默丢弃
        if (init?.signal?.aborted) throw err
        throw new ApiError(0, path, err instanceof Error ? err.message : String(err))
    }
    if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; hint?: string }
        throw new ApiError(res.status, path, body.hint ?? body.error ?? `HTTP ${res.status}`)
    }
    return (await res.json()) as T
}

/** 二进制/文本下载（导出）：失败同样抛 ApiError */
async function apiDownload(cfg: AdminConfig, path: string): Promise<Blob> {
    if (isMock()) {
        await new Promise(r => setTimeout(r, 300))
        return mockBlob(path)
    }
    const res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
        signal: AbortSignal.timeout(2 * 60_000),
        headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
    })
    if (!res.ok) {
        // D102⑤ 失败可解释：下载类端点的错误体是 JSON（error/hint），人话提示直接可用
        const err = (await res.json().catch(() => ({}))) as { error?: string; hint?: string }
        throw new ApiError(res.status, path, err.hint ?? err.error ?? `HTTP ${res.status}`)
    }
    return res.blob()
}

async function apiRawText(cfg: AdminConfig, path: string, body: string): Promise<unknown> {
    if (isMock()) {
        const data = await mockRequestAsync('POST', path, { query: new URLSearchParams(), html: body })
        if (data === undefined) throw new ApiError(404, path, '演示模式未覆盖该接口')
        return data
    }
    const res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
        method: 'POST',
        signal: AbortSignal.timeout(2 * 60_000),
        headers: {
            'content-type': 'text/html',
            ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
        },
        body,
    })
    if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as { error?: string }
        throw new ApiError(res.status, path, j.error ?? `HTTP ${res.status}`)
    }
    return res.json()
}

/** 不带鉴权探活：返回 null 表示不可达 */
export async function probeHealth(serverUrl: string): Promise<HealthInfo | null> {
    if (isMock()) return MOCK_SERVER_INFO
    try {
        const res = await fetch(`${serverUrl.replace(/\/$/, '')}/healthz`, {
            signal: AbortSignal.timeout(5000),
        })
        if (!res.ok) return null
        return (await res.json()) as HealthInfo
    } catch {
        return null
    }
}

/** 未认证请求（登录/首启设置） */
async function rootPost<T>(
    cfg: AdminConfig,
    path: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
): Promise<T> {
    if (isMock()) {
        const json = mockRootPost(path, body) as Record<string, unknown>
        if (json && typeof json.error === 'string') {
            const err = new ApiError(400, path, json.error)
            ;(err as ApiError & { payload?: Record<string, unknown> }).payload = json
            throw err
        }
        return json as T
    }
    const res = await fetch(apiUrl(cfg, path), {
        method: 'POST',
        signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify(body),
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
        const err = new ApiError(res.status, path, String(json.error ?? `HTTP ${res.status}`))
        ;(err as ApiError & { payload?: Record<string, unknown> }).payload = json
        throw err
    }
    return json as T
}

export const auth = {
    /** 兼容旧客户端：留空用户名，仅使用旧管理员密码登录 owner。 */
    login: (cfg: AdminConfig, password: string, label: string) =>
        rootPost<{ token: string; tokenId: string }>(cfg, '/auth/login', { password, label }),
    /** D73：所有部署统一的用户名 + 密码登录。 */
    loginAccount: (cfg: AdminConfig, username: string, password: string, label: string) =>
        rootPost<{ token: string; tokenId: string; username?: string; displayName?: string | null }>(
            cfg,
            '/auth/login',
            { username, password, label },
        ),
    /** 注册是否可用仅由目标实例管理员的注册开关决定。 */
    register: (cfg: AdminConfig, username: string, password: string, label: string) =>
        rootPost<{ token: string; tokenId: string; username?: string; displayName?: string | null }>(
            cfg,
            '/auth/register',
            { username, password, label },
        ),
    /** 当前身份与系统管理权限（所有部署同一契约）。 */
    me: (cfg: AdminConfig) => api<AuthIdentity>(cfg, '/auth/me'),
    /** 修改当前账号密码；owner 的 env 密码由部署配置管理。 */
    changePassword: (cfg: AdminConfig, oldPassword: string, newPassword: string) =>
        api<{ changed: boolean }>(cfg, '/auth/password', {
            method: 'POST',
            body: JSON.stringify({ oldPassword, newPassword }),
        }),
    /** 首启设置：生产语义要求部署引导凭据（MF_SETUP_TOKEN env / dataDir 引导文件），走请求头下发 */
    setup: (cfg: AdminConfig, password: string, setupToken: string) =>
        rootPost<{ token?: string }>(cfg, '/api/v1/admin/setup', { password }, { 'x-mf-setup-token': setupToken }),
}

/** 鉴权探测：200=已认证（或服务端未启用鉴权）；401=需要登录 */
export async function probeAuthorized(cfg: AdminConfig): Promise<'authed' | 'unauthorized' | 'offline'> {
    if (isMock()) return 'authed'
    try {
        const res = await fetch(apiUrl(cfg, '/api/v1/stats'), {
            signal: AbortSignal.timeout(5000),
            headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
        })
        return res.ok ? 'authed' : 'unauthorized'
    } catch {
        return 'offline'
    }
}

export const apiCall = api
export const apiDownloadBlob = apiDownload
export const apiPostHtml = apiRawText

// ---------- 领域类型（与服务端 store.ts 对齐） ----------

export interface Bookmark {
    id: string
    folder_id: string
    url_raw: string
    url_canonical: string
    title: string
    description: string | null
    status: string // normal | dead | suspect | archived
    /** 最近一次检测/抓取写回的失败原因（服务端 SELECT * 带回；失效页行的原因文案以此为准，实时） */
    last_fail_reason?: string | null
    favicon_url: string | null
    added_at: string
    last_checked_at: string | null
    pinned: number
    is_private: number
    archived_into?: string | null
    /** D30 站点化三类标注（site_tool/site_ref/content；null = 未分析） */
    site_type?: string | null
}

export interface Folder {
    id: string
    name: string
    parent_id: string | null
    is_system_inbox: number
}

export interface FolderTreeNode extends Folder {
    directCount: number
    totalCount: number
}

export interface CacheInfo {
    l1_summary?: string | null
    l1_tags?: string[]
    keywords?: string[]
    lang?: string | null
    fetched_via?: string
    fetched_at?: string
    fail_reason?: string | null
    l2_text?: string | null
}

export interface BookmarkDetail extends Bookmark {
    cache: CacheInfo | null
}

/** D54 收纳盒「最近归位」行（去向目录 + 理由 + 可撤销版本）。
 *  D91：转资料行 materialized=1，去向显示「资料库」，撤销走 convert_version_id */
export interface InboxPlaced {
    bookmark_id: string
    title: string
    url_canonical: string
    reason: string | null
    updated_at: string
    version_id: string | null
    folder_name: string | null
    materialized?: number
    convert_version_id?: string | null
}

export interface Stats {
    total: number
    dead: number
    suspect: number
    folders: number
    navSites: number
}

export interface HealthReport {
    dead: number
    suspect: number
    duplicates: number
    stale: number
    oldestBookmark: string | null
    snapshotUsageMb: number
}

export interface LinkResult {
    id: string
    url: string
    title?: string
    verdict: 'normal' | 'suspect' | 'dead'
    detail: string
    /** 原型 14：📸 有快照 → 「失效≠丢失」回看入口 */
    hasSnapshot?: boolean
    folderName?: string | null
    added_at?: string
}

export interface ArchiveCandidate {
    id: string
    title: string
    url_canonical: string
    folder_id: string
    added_at: string
    hasSnapshot: boolean
}

export interface LinkCheckReport {
    id: string
    created_at: string
    findings: {
        checked: number
        dead: number
        suspect: number
        normal: number
        deadWithSnapshot?: number
        results?: LinkResult[]
        /** 归档建议（永不自动执行，红线③；一键归档由用户点） */
        archiveCandidates?: ArchiveCandidate[]
    }
}

/** D108 「失效」页实时摘要：数字与下方列表同口径同范围；检测报告只用于「上次何时检了多少」 */
export interface LinkSummary {
    dead: number
    suspect: number
    lastCheck: { at: string; checked: number } | null
    archiveCandidates: ArchiveCandidate[]
}

/** D105 失效检测后台任务快照（进度真相在服务端，页面切换/重启不丢） */
export interface LinkCheckTaskView {
    id: string
    /** null = 全部书签 */
    scope_folder_id: string | null
    scope_label: string
    status: 'running' | 'stopping' | 'done' | 'stopped' | 'failed'
    total: number
    checked: number
    dead: number
    suspect: number
    normal: number
    /** 隐私策略拦截等未探测条目（红线②：探测即外泄域名在册信号） */
    skipped: number
    error: string | null
    report_id: string | null
    started_at: string
    finished_at: string | null
}

export interface LinkCheckStatus {
    task: LinkCheckTaskView | null
    recent: Array<{ title: string; host: string; verdict: 'normal' | 'suspect' | 'dead'; detail: string }>
}

/**
 * 重复书签实时视图（D109）：服务端每次请求现算，「重复」页签列什么、「合并全部」就合什么。
 * 不再读落库的 duplicate_scan 报告快照——没有入口重新生成它，快照会停在生成那一刻。
 */
export interface DupSuggestion {
    keep: string
    title: string
    dupes: string[]
    /** 组内全部条目，保留方在首位（站点图标与「重复副本」行据此渲染） */
    items: Array<{ id: string; title: string; url: string; added_at: string; isKeep: boolean }>
}

export interface DupView {
    groups: number
    suggestions: DupSuggestion[]
}

export interface VersionRow {
    id: string
    session_id: string | null
    kind: string
    reverted: number
    created_at: string
    actionCount: number
    /** D91：版本用途标签（'material_convert' = 收纳盒自动转资料批次；'organize_task' = D92 目录整理批次） */
    label?: string | null
    /** D92：所属目录整理任务（这类版本的撤销走任务协调器） */
    task_id?: string | null
    task_batch?: number | null
}

/** D123 用户词表行（`sensitive_word`） */
export interface SensitiveWordRow {
    id: string
    pattern: string
    created_at: string
}

/** D123 体检档位：hit 词表命中 / high 双信号 / medium 仅标题 / low 仅可疑 TLD */
export type SensitiveAuditTier = 'hit' | 'high' | 'medium' | 'low'

export interface SensitiveAuditCandidate {
    bookmarkId: string
    title: string
    url: string
    folderId: string
    folderName: string
    tier: SensitiveAuditTier
    score: number
    signals: string[]
    /** 模型曾拒收过它（比启发式更硬的证据） */
    inRejectCache: boolean
}

export interface SensitiveAuditResult {
    scanned: number
    counts: { hit: number; high: number; medium: number; low: number }
    candidates: SensitiveAuditCandidate[]
    /** D124 语义第二道闸的状态（请求带 semantic=1 时返回；只读已有向量，零模型调用） */
    semantic?: SensitiveAuditSemantic
}

/** D124 语义层不可用原因：no_vectors 未配置本地 embedding / insufficient_seeds 种子不足 5 条 */
export type SensitiveSemanticReason = 'ready' | 'no_vectors' | 'insufficient_seeds'

export interface SensitiveSemanticLayer {
    available: boolean
    reason: SensitiveSemanticReason
    threshold: number
    minSim: number
    sensitiveCount: number
    normalCount: number
    embedded: number
    eligible: number
}

export interface SensitiveAuditSemantic {
    layer: SensitiveSemanticLayer
    judged: number
    flagged: number
}

export interface ProposalAction {
    type: string // move | merge | createFolder | ...
    bookmarkTitle?: string
    fromFolder?: string
    toFolder?: string
    mergeFrom?: string[]
    folderName?: string
}

/** D27 act + undo：一次调用直接生效；actions 为只读明细（事后呈现，不承担确认职责） */
export interface OrganizeResponse {
    sessionId: string
    status: 'applied' | 'answered'
    answer: string
    actions: ProposalAction[] | null
    versionId?: string
    applied?: number
    conflicts?: Array<{ bookmarkId: string; reason: string }>
}

// ---------- D92 目录整理任务（《书签目录自动整理重设计》） ----------

export type OrganizeTaskStatus =
    | 'queued'
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'completed'
    | 'completed_with_issues'
    | 'failed'
    /** 整理预览：规划完成、停在待评估（书签零变更，等用户应用 / 放弃） */
    | 'review'
    /** 预览被放弃 / 取代 / 过期：零变更的终态 */
    | 'discarded'

/** 一次目录整理任务的快照（REST 是事实源；SSE 只做「有变化」门铃） */
export interface OrganizeTask {
    id: string
    /** D110：folder = 目录及全部子目录；library = 全部书签（此时 folder_id 为空串、folder_name 为「全部书签」） */
    scope: 'folder' | 'library'
    folder_id: string
    folder_name: string
    status: OrganizeTaskStatus
    /** scope | plan | commit | done */
    phase: string
    phase_note: string | null
    /** ai | rule_only（规则检查结束 ≠ AI 整理成功） */
    mode: string
    /** total = moved + converted + unchanged + skipped + failed + remaining */
    total: number
    checked: number
    remaining: number
    planned: number
    moved: number
    /** D94：已移动条目中归入来源目录之外的条数（跨根复用 / 新建顶级目录）；明细已裁剪的历史任务不带 */
    moved_outside?: number
    converted: number
    new_materials: number
    reused_materials: number
    unchanged: number
    skipped: number
    failed: number
    protected_count: number
    excluded_archived: number
    /** D110：整库范围里留在收纳盒、由收纳盒流程处理的条数（目录范围为 0） */
    excluded_inbox: number
    planned_new_folders: number
    created_folders: number
    reused_folders: number
    planned_categories: number
    new_categories: number
    reused_categories: number
    topics: string[]
    error: string | null
    /** 单调递增：轮询/门铃据此判断有无变化 */
    revision: number
    can_continue: boolean
    continue_expires_at: string | null
    /** none | pending | running | completed | partial | failed */
    undo_status: string
    undo_restored: number
    undo_kept: number
    undo_categories: number
    undo_folders: number
    created_at: string
    started_at: string | null
    phase_at: string | null
    finished_at: string | null
    /** 终态说明（服务端按计数生成）；进行中为 null */
    summary: string | null
    /** 整理预览：preview = 预览任务（规划后停在待评估） */
    preview?: boolean
    /** D125 期望顶层大类数量（0 = 未指定，服务端按偏好/默认 8） */
    category_count?: number
    review_ok?: number
    review_wrong?: number
    skip_convert?: boolean
    /** 待评估态的方案构成（拟移动 / 拟转资料 / 保持 / 跳过 / 失败） */
    proposed?: { move: number; convert: number; keep: number; skip: number; fail: number }
}

// ---------- 整理预览（待评估，《整理预览与准确率评估》v3） ----------

export interface OrganizePreviewNode {
    key: string
    kind: 'folder' | 'new' | 'materials' | 'category'
    name: string
    path: string
    outside: boolean
    rejected: boolean
    belowThreshold: boolean
    now: number
    after: number
    plannedIn: number
    plannedOut: number
    children: OrganizePreviewNode[]
    /** 现有目录对应的计划复用节点 key（「不放进来」的改写目标；纯目录不带） */
    planKey?: string
}
export interface OrganizePreviewTree {
    task: OrganizeTask
    summary: { move: number; convert: number; keep: number; newFolders: number; reusedFolders: number }
    verdict: { ok: number; wrong: number; pool: number }
    skipConverts: boolean
    tree: OrganizePreviewNode[]
    outside: OrganizePreviewNode[]
    materials: OrganizePreviewNode
}
export interface OrganizePreviewItem {
    itemId: string | null
    bookmarkId: string
    title: string
    host: string
    favicon_url: string | null
    action: 'in' | 'keep' | 'out' | 'convert'
    fromPath: string | null
    toPath: string | null
    reason: string | null
    verdict: number | null
    stale: string | null
}
export interface OrganizeReadiness {
    applicable: number
    stale: Array<{ reason: string; count: number }>
    rootMissing: boolean
}

/** remaining（未形成结果）| moved | converted | keep | skip | fail */
export type OrganizeItemDecision = 'remaining' | 'moved' | 'converted' | 'keep' | 'skip' | 'fail'
export interface OrganizeTaskItem {
    id: string
    bookmark_id: string
    title: string | null
    decision: OrganizeItemDecision
    reason: string | null
    retryable: boolean
    from_path: string | null
    to_path: string | null
    category_path: string | null
    batch: number | null
    updated_at: string
}
export interface OrganizeTaskFolder {
    key: string
    path: string
    /** planned | created | reused | unapplied */
    state: string
    folder_id: string | null
    planned_count: number
    actual_count: number
    /** D94：落点在来源目录之外（复用了库内其他目录，或新建的顶级目录） */
    outside: boolean
}
export interface OrganizeTaskCategory {
    path: string
    /** planned | new | reused | unapplied */
    state: string
    planned_count: number
    actual_count: number
}
export interface OrganizeTaskList {
    tasks: OrganizeTask[]
    total: number
    active: { id: string } | null
}
export interface OrganizeTaskItemsPage {
    items: OrganizeTaskItem[]
    /** 可展示明细数（分页按它计算） */
    total: number
    /** 本筛选下仅聚合、不返回明细的受保护条目数 */
    protectedCount: number
}

export interface NavSite {
    slug: string
    title: string
    template: string
    published: number
    revision: number
}

export interface NavSiteDetail extends NavSite {
    hasPassword: boolean
    scope: { folderIds?: string[]; bookmarkIds?: string[] }
    itemCount: number
    /** 原型 13：主题色/显示选项/水印/自定义卡（整体替换语义） */
    config?: NavSiteConfig
}

export interface NavSiteConfig {
    themeColor?: string
    showSummary?: boolean
    snapshotBadge?: boolean
    watermark?: boolean
    customCards?: Array<{ title: string; url: string; desc?: string; favicon?: string }>
}

export interface ProviderConfigRow {
    id: string
    provider_id: string
    base_url: string
    api_key: string | null // 服务端只回 "********"
    has_key?: boolean
    purpose_models: Partial<Record<'organize' | 'summarize' | 'embedding', string>>
    enabled: number
    created_at?: string
}

export interface TokenRow {
    current?: boolean
    token_id: string
    label: string | null
    created_at: string
    expires_at: string | null
    revoked_at: string | null
    last_used_at: string | null
}

/** D61 资料库条目（列表行）：正文/摘要引用 content_cache；category = AI 两级分类路径（"一级/二级"） */
export interface MaterialRow {
    id: string
    bookmark_id: string
    type: 'article' | 'video' | 'image'
    category: string | null
    title: string
    url_canonical: string
    url_raw: string
    favicon_url: string | null
    folder_id: string
    folder_name: string | null
    added_at: string
    l1_summary: string | null
    l1_tags: string[]
    l2_len: number
    snapshot_count: number
    cover_url: string | null
    cover_mime: string | null
    has_cover: boolean
    signals: string[]
    meta: Record<string, unknown>
    created_at: string
    /** D91：服务端统一返回 numeric 0/1；1 = 书签已转资料，0 = 书签与资料并存。 */
    materialized: 0 | 1
}

export interface MaterialDetail extends MaterialRow {
    is_private: number
    l2_text: string | null
}

export interface MaterialCounts {
    total: number
    article: number
    video: number
    image: number
}

export interface MaterialListResponse {
    items: MaterialRow[]
    /** 全库类型计数，不随当前筛选与页码变化。 */
    counts: MaterialCounts
    /** 当前筛选匹配的总条数（分页前），不可用 counts.total 代替。 */
    total: number
}

/** D65 资料库分面统计（左侧面板）：AI 分类树计数 + AI 标签频次榜；未分类 = total − Σcategories */
export interface MaterialFacets {
    categories: Array<{ category: string; count: number }>
    tags: Array<{ tag: string; count: number }>
}

/** 资料写操作也校验业务结果：mock 的 {error} 或 {ok:false} 不得被当作成功。 */
async function mutateMaterial(cfg: AdminConfig, path: string, method: 'DELETE' | 'POST'): Promise<{ ok: true }> {
    const result = await api<{ ok?: boolean; error?: string }>(cfg, path, { method, headers: privateHeaders() })
    if (result.ok !== true || result.error) {
        throw new ApiError(result.error === 'not_found' ? 404 : 409, path, result.error ?? '资料操作未成功')
    }
    return { ok: true }
}

/**
 * 整理任务请求：演示模式以 {error: 代码} 表达业务失败（真实模式是非 2xx + {error, hint}），
 * 这里统一成 ApiError——不让 {error} 被当成成功（任务未创建却打开空详情）。
 */
async function taskRequest<T>(cfg: AdminConfig, path: string, init?: RequestInit): Promise<T> {
    const r = await api<T>(cfg, path, init)
    const code = (r as { error?: unknown } | null | undefined)?.error
    if (typeof code === 'string') {
        const status =
            code === 'folder_not_found' || code === 'task_not_found' || code === 'version_not_in_task'
                ? 404
                : code === 'empty_scope' || code === 'request_id_required' || code === 'version_not_found_or_reverted'
                  ? 400
                  : 409
        throw new ApiError(status, path, TASK_ERROR_HINT[code] ?? code)
    }
    return r
}
const TASK_ERROR_HINT: Record<string, string> = {
    folder_not_found: '目录不存在或不能整理',
    task_not_found: '整理任务不存在',
    empty_scope: '目录内没有可整理的书签',
    request_id_required: '缺少请求标识',
    task_active: '任务仍在进行中',
    task_undo_started: '这次整理已开始撤销，不能再沿原方案继续；需要时请基于最新状态重新整理',
    task_snapshot_expired: '原整理快照已过期，不能继续；请基于最新状态重新整理',
    nothing_to_continue: '没有未完成的条目',
    nothing_to_undo: '这次整理没有已生效的调整',
    version_not_in_task: '该版本不属于这次整理',
    version_not_found_or_reverted: '该版本已撤销',
}

// ---------- 常用便捷封装 ----------

export const fetchers = {
    stats: (cfg: AdminConfig) => api<Stats>(cfg, '/stats'),
    healthReport: (cfg: AdminConfig) => api<HealthReport>(cfg, '/health-report'),
    folderTree: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<FolderTreeNode[]>(cfg, '/folders/tree', { headers: privateHeaders(), signal }),
    bookmarks: (
        cfg: AdminConfig,
        q: {
            folderId?: string
            status?: string
            siteType?: string
            hasSnapshot?: boolean
            limit?: number
            offset?: number
        },
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.folderId) p.set('folderId', q.folderId)
        if (q.status) p.set('status', q.status)
        if (q.siteType) p.set('siteType', q.siteType)
        if (q.hasSnapshot) p.set('hasSnapshot', '1')
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<Bookmark[]>(cfg, `/bookmarks?${p}`, { headers: privateHeaders(), signal })
    },
    navProjection: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<{ projection: { counts: Record<string, number>; built_at?: string } | null }>(cfg, '/nav/projection', {
            headers: privateHeaders(),
            signal,
        }),
    rebuildNavProjection: (cfg: AdminConfig) =>
        api<{ ok: boolean; counts: Record<string, number>; built_at: string | null }>(cfg, '/nav/projection/rebuild', {
            method: 'POST',
        }),
    navProjectionList: (cfg: AdminConfig, kind = 'sites') =>
        api<{ rows: Array<{ domain: string; title: string; url: string; upgraded: boolean; count: number }> }>(
            cfg,
            `/nav/projection/list?kind=${kind}`,
            { headers: privateHeaders() },
        ),
    prefs: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<{
            modules?: { navsite: boolean; ai: boolean }
            [key: string]: unknown
        }>(cfg, '/settings/prefs', { headers: privateHeaders(), signal }),
    savePrefs: (cfg: AdminConfig, patch: Record<string, unknown>) =>
        api<{ ok: boolean; modules?: { navsite: boolean; ai: boolean } }>(cfg, '/settings/prefs', {
            method: 'PATCH',
            body: JSON.stringify(patch),
        }),
    bookmarksPage: (
        cfg: AdminConfig,
        q: {
            folderId?: string
            status?: string
            limit?: number
            offset?: number
        },
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.folderId) p.set('folderId', q.folderId)
        if (q.status) p.set('status', q.status)
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<{ items: Bookmark[]; total: number }>(cfg, `/bookmarks/page?${p}`, {
            headers: privateHeaders(),
            signal,
        })
    },
    bookmarkDetail: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        api<BookmarkDetail>(cfg, `/bookmarks/${id}`, { signal }),
    inboxItems: (cfg: AdminConfig, signal?: AbortSignal, options?: { placedLimit?: number; placedOffset?: number }) => {
        const p = new URLSearchParams()
        if (options?.placedLimit !== undefined) p.set('placedLimit', String(options.placedLimit))
        if (options?.placedOffset !== undefined) p.set('placedOffset', String(options.placedOffset))
        return api<{ items: unknown[]; placed: InboxPlaced[]; placedTotal: number; ambiguousCount: number }>(
            cfg,
            `/inbox/items${p.size ? `?${p}` : ''}`,
            { signal },
        )
    },
    snapshots: (cfg: AdminConfig, bookmarkId: string) =>
        api<{ snapshots: Array<{ id: string; created_at: string; size: number; via: string }> }>(
            cfg,
            `/snapshots?bookmarkId=${encodeURIComponent(bookmarkId)}`,
        ),
    snapshotViewUrl: (cfg: AdminConfig) => `${cfg.serverUrl}/api/v1/snapshots`,
    search: (cfg: AdminConfig, q: string, semantic?: 1, signal?: AbortSignal) =>
        api<{ results: Bookmark[]; mode?: string }>(
            cfg,
            `/search?q=${encodeURIComponent(q)}${semantic ? '&semantic=1' : ''}`,
            { headers: privateHeaders(), signal },
        ),
    versions: (cfg: AdminConfig) => api<{ versions: VersionRow[] }>(cfg, '/organize/versions'),
    linkReport: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<LinkCheckReport>(cfg, '/maintenance/report/latest?type=link_check', { signal }),
    /** D105 失效检测后台任务：启动（folderId=null=全部书签）/进度快照/软停止 */
    linkStart: (cfg: AdminConfig, folderId?: string | null) =>
        api<{ task: LinkCheckTaskView; created: boolean; existing: boolean }>(cfg, '/maintenance/links/run', {
            method: 'POST',
            body: JSON.stringify({ folderId: folderId ?? null }),
        }),
    /** D108：失效页实时摘要（folderId 缺省 = 全部书签） */
    linkSummary: (cfg: AdminConfig, folderId?: string, signal?: AbortSignal) =>
        api<LinkSummary>(
            cfg,
            `/maintenance/links/summary${folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''}`,
            { signal },
        ),
    linkStatus: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<LinkCheckStatus>(cfg, '/maintenance/links/status', { signal }),
    linkStop: (cfg: AdminConfig) =>
        api<{ task: LinkCheckTaskView | null }>(cfg, '/maintenance/links/stop', { method: 'POST' }),
    /** D109：重复书签实时视图（与「合并全部」共用服务端同一实现） */
    duplicates: (cfg: AdminConfig, signal?: AbortSignal) => api<DupView>(cfg, '/maintenance/duplicates', { signal }),
    navSites: (cfg: AdminConfig) => api<NavSite[]>(cfg, '/nav/sites'),
    navSiteDetail: (cfg: AdminConfig, slug: string) => api<NavSiteDetail>(cfg, `/nav/sites/${slug}`),
    providers: (cfg: AdminConfig) => api<ProviderConfigRow[]>(cfg, '/settings/providers'),
    tokens: (cfg: AdminConfig) => api<{ tokens: TokenRow[] }>(cfg, '/auth/tokens'),
    system: (cfg: AdminConfig) => api<{ registrationOpen: boolean; users: SystemUser[] }>(cfg, '/admin/system'),
    setRegistrationOpen: (cfg: AdminConfig, registrationOpen: boolean) =>
        api<{ registrationOpen: boolean }>(cfg, '/admin/system', {
            method: 'PATCH',
            body: JSON.stringify({ registrationOpen }),
        }),
    createUser: (cfg: AdminConfig, input: { username: string; password: string; role: 'admin' | 'user' }) =>
        api<{ user: SystemUser }>(cfg, '/admin/users', { method: 'POST', body: JSON.stringify(input) }),
    updateUser: (
        cfg: AdminConfig,
        id: string,
        input: { disabled?: boolean; role?: 'admin' | 'user'; newPassword?: string },
    ) =>
        api<{ user: SystemUser; revokedTokens: number }>(cfg, `/admin/users/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            body: JSON.stringify(input),
        }),
    exportUser: (cfg: AdminConfig, id: string) => apiDownload(cfg, `/admin/users/${encodeURIComponent(id)}/export`),
    /** D67 账号与安全：按非密 ID 撤销令牌 */
    revokeToken: (cfg: AdminConfig, tokenId: string) =>
        api<{ revoked: boolean }>(cfg, `/auth/tokens/${tokenId}`, { method: 'DELETE' }),
    privacyRules: (cfg: AdminConfig) => api<{ patterns: string[]; revision: number }>(cfg, '/privacy/rules'),
    // ---------- D123 敏感内容治理 ----------
    sensitiveWords: (cfg: AdminConfig) =>
        api<{ words: SensitiveWordRow[]; builtinCount: number }>(cfg, '/sensitive/words'),
    addSensitiveWord: (cfg: AdminConfig, pattern: string) =>
        api<{ id: string; pattern: string; created: boolean }>(cfg, '/sensitive/words', {
            method: 'POST',
            body: JSON.stringify({ pattern }),
        }),
    deleteSensitiveWord: (cfg: AdminConfig, id: string) =>
        api<{ ok: boolean }>(cfg, `/sensitive/words/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    sensitiveAudit: (cfg: AdminConfig, opts: { semantic?: boolean } = {}) =>
        api<SensitiveAuditResult>(cfg, `/sensitive/audit${opts.semantic ? '?semantic=1' : ''}`, {
            headers: privateHeaders(),
        }),
    markSensitivePrivate: (cfg: AdminConfig, bookmarkIds: string[]) =>
        api<{ marked: number; versionId: string | null; folderName: string }>(cfg, '/sensitive/audit/mark', {
            method: 'POST',
            body: JSON.stringify({ bookmarkIds }),
        }),
    ignoreSensitive: (cfg: AdminConfig, bookmarkIds: string[]) =>
        api<{ ignored: number }>(cfg, '/sensitive/audit/ignore', {
            method: 'POST',
            body: JSON.stringify({ bookmarkIds }),
        }),
    // ---------- D61 资料库 ----------
    materials: (
        cfg: AdminConfig,
        q: {
            type?: string
            q?: string
            category?: string
            uncategorized?: boolean
            limit?: number
            offset?: number
        } = {},
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.type) p.set('type', q.type)
        if (q.q) p.set('q', q.q)
        if (q.category) p.set('category', q.category)
        if (q.uncategorized) p.set('uncategorized', '1')
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<MaterialListResponse>(cfg, `/materials?${p}`, {
            headers: privateHeaders(),
            signal,
        })
    },
    materialFacets: (cfg: AdminConfig) => api<MaterialFacets>(cfg, '/materials/facets', { headers: privateHeaders() }),
    materialDetail: (cfg: AdminConfig, id: string) =>
        api<MaterialDetail>(cfg, `/materials/${id}`, { headers: privateHeaders() }),
    materialCover: (cfg: AdminConfig, id: string) => apiDownload(cfg, `/materials/${id}/cover`),
    materialExport: (cfg: AdminConfig, id: string) => apiDownload(cfg, `/materials/${id}/export`),
    materialDismiss: (cfg: AdminConfig, id: string) =>
        mutateMaterial(cfg, `/materials/${encodeURIComponent(id)}`, 'DELETE'),
    /** D91：转资料条目恢复为书签（资料保留；浏览器节点经同步重建） */
    materialRestore: (cfg: AdminConfig, id: string) =>
        mutateMaterial(cfg, `/materials/${encodeURIComponent(id)}/restore`, 'POST'),
    // ---------- D92 目录整理任务 ----------
    /** scope 缺省 folder（整理所选目录及子目录，须带 folderId）；library = 整理全部书签（D110，不需要目录）。
     *  preview = 整理预览：规划完成后停在待评估（review），应用走既有提交阶段。 */
    organizeTaskCreate: (
        cfg: AdminConfig,
        target: { folderId?: string; scope?: OrganizeTask['scope'] },
        requestId: string,
        opts: { preview?: boolean; categoryCount?: number } = {},
    ) =>
        taskRequest<{ task: OrganizeTask; created: boolean; existing: boolean }>(cfg, '/organize/tasks', {
            method: 'POST',
            body: JSON.stringify({
                folderId: target.folderId,
                scope: target.scope ?? 'folder',
                requestId,
                preview: opts.preview === true,
                ...(opts.categoryCount !== undefined ? { categoryCount: opts.categoryCount } : {}),
            }),
        }),
    organizeTasks: (cfg: AdminConfig, offset = 0, signal?: AbortSignal) =>
        taskRequest<OrganizeTaskList>(cfg, `/organize/tasks?limit=10&offset=${offset}`, { signal }),
    organizeTask: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ task: OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}`, { signal }),
    organizeTaskItems: (
        cfg: AdminConfig,
        id: string,
        opts: { result?: string; offset?: number } = {},
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams({ limit: '10', offset: String(opts.offset ?? 0) })
        if (opts.result) p.set('result', opts.result)
        return taskRequest<OrganizeTaskItemsPage>(cfg, `/organize/tasks/${encodeURIComponent(id)}/items?${p}`, {
            signal,
        })
    },
    organizeTaskFolders: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ folders: OrganizeTaskFolder[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/folders?limit=50`,
            { signal },
        ),
    organizeTaskCategories: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ categories: OrganizeTaskCategory[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/material-categories?limit=50`,
            { signal },
        ),
    /** 收起 ≠ 停止；只有显式停止才让运行器在下一个提交屏障停下 */
    organizeTaskStop: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/stop`, {
            method: 'POST',
            body: '{}',
        }),
    organizeTaskContinue: (cfg: AdminConfig, id: string, mode: 'remaining' | 'failed') =>
        taskRequest<{ task: OrganizeTask; reopened: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/continue`,
            {
                method: 'POST',
                body: JSON.stringify({ mode }),
            },
        ),
    /** 撤销本次整理：先停止并排空在途提交，再按批次逆序逆放；恢复书签，资料保留 */
    organizeTaskUndo: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: OrganizeTask; pending: boolean }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/undo`, {
            method: 'POST',
            body: '{}',
        }),

    // ---------- 整理预览（待评估） ----------

    /** 预览树：整理后的目录树 + 资料库节点 + 摘要与抽检计数（「之后」与应用结果同一次求值） */
    organizePreview: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<OrganizePreviewTree>(cfg, `/organize/tasks/${encodeURIComponent(id)}/preview`, { signal }),
    /** 节点明细：view = in | keep | out；节点 key 走 query 参数（key 含 / 与模型自拟字符） */
    organizePreviewItems: (
        cfg: AdminConfig,
        id: string,
        node: string,
        view: 'in' | 'keep' | 'out',
        offset = 0,
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams({ node, view, limit: '25', offset: String(offset) })
        return taskRequest<{ items: OrganizePreviewItem[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/items?${p}`,
            { signal },
        )
    },
    /** 随机抽检：服务端固定种子洗牌，刷新 / 换设备顺序不变，评过的不再出现 */
    organizePreviewSample: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ items: OrganizePreviewItem[]; pool: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/sample?limit=10`,
            { signal },
        ),
    /** 就绪度：预计可应用 N 条 · 预览期间已变化 M 条（应用时将跳过） */
    organizeReadiness: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<OrganizeReadiness>(cfg, `/organize/tasks/${encodeURIComponent(id)}/readiness`, { signal }),
    /** 逐条评估：verdict null = 撤销标记 */
    organizeVerdict: (cfg: AdminConfig, id: string, itemId: string, verdict: 'ok' | 'wrong' | null) =>
        taskRequest<{ task: OrganizeTask }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/verdict`,
            {
                method: 'PUT',
                body: JSON.stringify({ verdict }),
            },
        ),
    /** 目录级操作：拟新建节点 name / rejected（级联后代）；复用节点 rejected（不放进来） */
    organizePreviewNodePatch: (
        cfg: AdminConfig,
        id: string,
        node: string,
        patch: { name?: string; rejected?: boolean },
    ) =>
        taskRequest<{ task: OrganizeTask }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/node?${new URLSearchParams({ node })}`,
            { method: 'PATCH', body: JSON.stringify(patch) },
        ),
    /** 转资料分支开关：只影响本次预览（应用时转资料一律保留为书签） */
    organizeReviewPatch: (cfg: AdminConfig, id: string, skipConverts: boolean) =>
        taskRequest<{ task: OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/review`, {
            method: 'PATCH',
            body: JSON.stringify({ skipConverts }),
        }),
    /** 应用：按已落库评估走既有提交阶段（202 回任务快照，随后进对话框看进度） */
    organizeApply: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/apply`, {
            method: 'POST',
            body: '{}',
        }),
    /** 放弃预览：零变更，方案不再保留 */
    organizeDiscard: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/discard`, {
            method: 'POST',
            body: '{}',
        }),
}
