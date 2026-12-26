export interface AdminConfig {
    serverUrl: string
    token: string
}

import type {
    AuthCapabilities,
    BillingCatalog as SharedBillingCatalog,
    BillingOrderView as SharedBillingOrderView,
    PaymentRecordListView as SharedPaymentRecordListView,
    PaymentRecordView as SharedPaymentRecordView,
    DeploymentKind,
    EntitlementView as SharedEntitlementView,
    PreLoginCapabilities,
    SensitiveBuiltinRules,
} from '@mf/shared'

export interface HealthInfo {
    ok: boolean
    form: string
    version: string
    deployMode?: 'unified' | 'self' | 'cloud'
    registrationOpen?: boolean
    /** D134：全新生产实例首账号注册需引导凭据（与 setup 同等保护） */
    setupRequired?: boolean
    /** D214：部署形态与登录前能力（旧服务缺字段时按旧字段回退） */
    deployment?: DeploymentKind
    capabilities?: PreLoginCapabilities
}

export interface AuthIdentity {
    userId: string
    username: string | null
    displayName: string | null
    role: 'admin' | 'user'
    isAdmin: boolean
    registrationOpen: boolean
    deployMode: 'unified' | 'self' | 'cloud'
    /** D214：部署形态与登录后能力（旧服务缺字段时隐藏未知特权） */
    deployment?: DeploymentKind
    capabilities?: AuthCapabilities
}

export type EntitlementView = SharedEntitlementView
export type BillingCatalog = SharedBillingCatalog
export type BillingOrderView = SharedBillingOrderView
export type PaymentRecordView = SharedPaymentRecordView
export type PaymentRecordListView = SharedPaymentRecordListView

export interface SystemUser {
    id: string
    username: string
    display_name: string | null
    role: 'admin' | 'user'
    disabled_at: string | null
    created_at: string
}

export interface Bookmark {
    id: string
    folder_id: string
    url_raw: string
    url_canonical: string
    title: string
    description: string | null
    status: string
    last_fail_reason?: string | null
    favicon_url: string | null
    added_at: string
    last_checked_at: string | null
    pinned: number
    is_private: number
    archived_into?: string | null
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
    hasSnapshot?: boolean
    folderName?: string | null
    added_at?: string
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
    }
}

export interface LinkSummary {
    dead: number
    suspect: number
    lastCheck: { at: string; checked: number } | null
    /** D246：当前范围内是否已有书签被检测过 */
    scopeChecked?: boolean
}

export interface LinkCheckTaskView {
    id: string
    scope_folder_id: string | null
    scope_label: string
    status: 'running' | 'stopping' | 'done' | 'stopped' | 'failed'
    total: number
    checked: number
    dead: number
    suspect: number
    normal: number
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

export interface DupSuggestion {
    keep: string
    title: string
    dupes: string[]
    items: Array<{
        id: string
        title: string
        url: string
        added_at: string
        isKeep: boolean
        favicon_url?: string | null
    }>
}

export interface DupView {
    groups: number
    suggestions: DupSuggestion[]
}

export interface VersionSample {
    title: string | null
    fromLabel: string | null
    toLabel: string | null
    reason: string | null
    reasonMissing: boolean
    op: string
}

export interface VersionRow {
    id: string
    session_id: string | null
    kind: string
    reverted: number
    created_at: string
    actionCount: number
    label?: string | null
    task_id?: string | null
    task_batch?: number | null
    /** D173：私密过滤后的可见动作数（与 actionCount 同口径，不暴露原始总数） */
    visibleActionCount?: number
    headline?: string
    sample?: VersionSample | null
    canRevert?: boolean
    revertBlockedReason?: string | null
}

export interface VersionActionView {
    index: number
    type: string
    op: string
    title: string | null
    fromLabel: string | null
    toLabel: string | null
    reason: string | null
    reasonMissing: boolean
    pathSource: 'recorded' | 'current' | 'unavailable'
    hidden: boolean
    unavailable: boolean
    bookmarkId: string | null
}

export interface VersionDetail {
    id: string
    kind: string
    label: string | null
    task_id: string | null
    task_batch: number | null
    reverted: number
    created_at: string
    canRevert: boolean
    revertBlockedReason?: string | null
    /** 与 visibleTotal 同口径 */
    actionCount?: number
    visibleTotal: number
    headline: string
    undoHint: string
    actions: VersionActionView[]
    limit: number
    offset: number
}

/** D156 目录合并建议（同义体检产出；合并永不自动执行，逐条由用户确认） */
export interface FolderMergeSuggestion {
    id: string
    from_folder_id: string
    to_folder_id: string
    from_name: string
    to_name: string
    method: string
    score: number
    status: string
    evidence: string | null
    created_at: string
    updated_at: string
    aCount: number
    bCount: number
}

export interface SensitiveWordRow {
    id: string
    pattern: string
    created_at: string
}

export type { SensitiveBuiltinRules }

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
    inRejectCache: boolean
}

export interface SensitiveAuditResult {
    scanned: number
    counts: { hit: number; high: number; medium: number; low: number }
    candidates: SensitiveAuditCandidate[]
    semantic?: SensitiveAuditSemantic
}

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
    type: string
    bookmarkTitle?: string
    fromFolder?: string
    toFolder?: string
    mergeFrom?: string[]
    folderName?: string
}

export interface OrganizeResponse {
    sessionId: string
    status: 'applied' | 'answered'
    answer: string
    actions: ProposalAction[] | null
    versionId?: string
    applied?: number
    conflicts?: Array<{ bookmarkId: string; reason: string }>
}

export type OrganizeTaskStatus =
    | 'queued'
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'completed'
    | 'completed_with_issues'
    | 'failed'
    | 'review'
    | 'discarded'

export interface OrganizeTask {
    id: string
    scope: 'folder' | 'library' | 'selection'
    folder_id: string
    folder_name: string
    status: OrganizeTaskStatus
    phase: string
    phase_note: string | null
    mode: string
    total: number
    checked: number
    remaining: number
    planned: number
    moved: number
    moved_outside?: number
    converted: number
    new_materials: number
    reused_materials: number
    unchanged: number
    skipped: number
    failed: number
    protected_count: number
    excluded_archived: number
    excluded_inbox: number
    planned_new_folders: number
    created_folders: number
    reused_folders: number
    planned_categories: number
    new_categories: number
    reused_categories: number
    topics: string[]
    error: string | null
    revision: number
    can_continue: boolean
    continue_expires_at: string | null
    undo_status: string
    undo_restored: number
    undo_kept: number
    undo_categories: number
    undo_folders: number
    created_at: string
    started_at: string | null
    phase_at: string | null
    finished_at: string | null
    summary: string | null
    preview?: boolean
    category_count?: number
    review_ok?: number
    review_wrong?: number
    skip_convert?: boolean
    proposed?: { move: number; convert: number; keep: number; skip: number; fail: number }
    vision?: { folderCount: number; listedTitles: number; truncatedFolders: number } | null
    structure?: {
        reuse?: Array<{ folderId: string; path: string[] }>
        merge?: Array<{ fromId: string; toId: string; reason: string }>
        lift?: Array<{ folderId: string; toParentId: string | null; reason: string }>
        rename?: Array<{ folderId: string; name: string; reason: string }>
        empty?: Array<{ folderId: string; path: string[] }>
        emptyPending?: Array<{ folderId: string; path: string[] }>
        result?: { reused: number; merged: number; lifted: number; renamed: number }
        correction?: { merged: number; lifted: number }
    } | null
    tree_fingerprint?: string | null
}

export interface OrganizeTaskEvent {
    seq: number
    phase: string
    message: string
    bookmark_id: string | null
    created_at: string
}

export interface OrganizeReclassifyItem {
    itemId: string
    bookmarkId: string
    title: string
    host: string
    action: 'move' | 'keep' | 'convert'
    fromPath: string | null
    toPath: string | null
    reason: string | null
    verdict: number | null
    stale: string | null
}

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
    state: string
    folder_id: string | null
    planned_count: number
    actual_count: number
    outside: boolean
}

export interface OrganizeTaskCategory {
    path: string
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
    total: number
    protectedCount: number
}

export interface NavSite {
    slug: string
    title: string
    template: string
    published: number
    revision: number
}

/** D170：公开范围模式——custom = 显式集合；all = 全部目录减去「不公开的目录」 */
export type NavScopeMode = 'all' | 'custom'

/** D170：站点的公开范围回显（不含展开的子树；excludeFolderIds 只在 all 模式有意义） */
export interface NavSiteScope {
    mode?: NavScopeMode
    folderIds?: string[]
    bookmarkIds?: string[]
    excludeFolderIds?: string[]
}

/** D170：`POST /nav/scope/preview` 的现算统计（与发布同一口径） */
export interface NavScopePreview {
    itemCount: number
    groupCount: number
    sensitiveCount: number
}

export interface NavSiteDetail extends NavSite {
    hasPassword: boolean
    scope: NavSiteScope
    itemCount: number
    /** D164：该站条目的公开+应用内点击求和（发布效果可见） */
    clicks?: number
    config?: NavSiteConfig
}

/** D164：与服务端 views/nav.ts NavSiteConfig 同形（PATCH 整体替换语义，未知键服务端忽略） */
export interface NavSiteConfig {
    themeColor?: string
    themeMode?: 'system' | 'light' | 'dark'
    showSummary?: boolean
    snapshotBadge?: boolean
    watermark?: boolean
    customCards?: Array<{ title: string; url: string; desc?: string; favicon?: string }>
    groupSort?: 'natural' | 'alpha' | 'click'
    itemSort?: 'alpha' | 'click' | 'added'
    showTopCards?: boolean
    searchEngine?: 'bing' | 'baidu' | 'google' | 'duckduckgo'
    semanticSearch?: boolean
    showClock?: boolean
}

export interface ProviderConfigRow {
    id: string
    provider_id: string
    base_url: string
    api_key: string | null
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
    materialized: 0 | 1
}

export interface MaterialDetail extends MaterialRow {
    is_private: number
    l2_text: string | null
}

/** D136：已移出资料（dismissed 恢复入口） */
export interface MaterialDismissedItem {
    id: string
    bookmark_id: string
    type: 'article' | 'video' | 'image'
    category: string | null
    title: string
    url_raw: string
    updated_at: string
}

export interface MaterialCounts {
    total: number
    article: number
    video: number
    image: number
}

export interface MaterialListResponse {
    items: MaterialRow[]
    counts: MaterialCounts
    total: number
}

export interface MaterialFacets {
    categories: Array<{ category: string; count: number }>
    tags: Array<{ tag: string; count: number }>
}

/** D175 统一检索结果 */
export type UnifiedSearchType = 'bookmark' | 'material' | 'folder' | 'snapshot'

export interface UnifiedSearchItem {
    id: string
    type: UnifiedSearchType
    title: string
    hitField: string
    snippet: string
    primary: { type: UnifiedSearchType; id: string }
    targets: Array<{ type: UnifiedSearchType; id: string; createdAt?:string }>
    url?: string
    path?: string
    isPrivate: boolean
    sortAt: string
}

export interface UnifiedSearchResponse {
    q: string
    page: number
    pageSize: number
    total: number
    mode: 'fulltext' | 'semantic' | 'hybrid'
    index: {
        pending: number
        ready: number
        failed: number
        skipped: number
        reasons?: string[]
        status: 'idle' | 'indexing' | 'degraded'
    }
    results: UnifiedSearchItem[]
}
