import type { Store } from '../store'

export interface FolderRow {
    id: string
    parent_id: string | null
    name: string
    sort: number
    source: string
    is_system_inbox: number
    created_at: string
    /** D81 §3-A：浏览器根映射（bar=书签栏 / other=其他书签）——不同根下同名目录不串号 */
    root?: string
    /** 目录修订号（D81 复核 R05，v16）：改名/搬家递增；同步回执与变更载荷携带，baseRevision 冲突检测依据 */
    rev?: number
}

/** 目录变更载荷统一出口（upsert/move 共用字段口径：id/name/parent_id/root/rev） */
export const folderChangePayload = (f: FolderRow): Record<string, unknown> => ({
    id: f.id,
    name: f.name,
    parent_id: f.parent_id,
    root: f.root === 'other' ? 'other' : 'bar',
    rev: f.rev ?? 0,
})

export interface BookmarkRow {
    id: string
    folder_id: string
    url_raw: string
    url_canonical: string
    title: string
    description: string | null
    status: string
    favicon_url: string | null
    cover_url: string | null
    added_at: string
    last_checked_at: string | null
    pinned: number
    is_private: number
    created_at: string
    /** A3-5 软归档：被合并时指向保留方；NULL = 正常书签 */
    archived_into?: string | null
    /** D91 收纳盒自动转资料：非 NULL = 已软移出书签体系（资料面正常可见，书签面/同步快照排除） */
    materialized_at?: string | null
    materialized_from_folder_id?: string | null
    materialized_generation?: number
    materialized_version_id?: string | null
    /** A3-4 冲突检测：用户手动修改计数（提案前后对比） */
    content_revision?: number
    /** D30 站点化三类标注（site_tool/site_ref/content；null = 未分析） */
    site_type?: string | null
    /** 疑似失效连续周期（原型 14：连续 2 周期升级确认候选） */
    suspect_streak?: number
    /** 可解释失败原因（报告明细「为什么访问不了」） */
    last_fail_reason?: string | null
    /** 查重键规则版本（DEV-13；url 编辑时随 canonical 一并更新） */
    url_key_version?: number
}

export interface MaterialConversionCandidate {
    bookmark_id: string
    entry_id: string
    url_raw: string
    content_revision: number
    privacy_revision: number
    state: string
    authorized_text: string | null
    evidence_kind: string | null
    attempts: number
    fail_reason: string | null
    next_attempt_at: string | null
    updated_at: string
}

export interface ClassificationSignalRow {
    id: string
    bookmark_id: string
    from_folder_id: string | null
    from_path: string | null
    to_folder_id: string | null
    to_path: string | null
    kind: 'move' | 'batch_move' | 'undo' | 'apply' | 'reject' | 'rename' | 'delete' | 'explicit'
    weight: number
    source: 'web' | 'extension' | 'organize' | 'preview'
    model_version: number | null
    created_at: string
    reverted_at: string | null
}

export interface ClassificationModelRow {
    version: number
    feature_model: string
    embedding_dim: number
    top_classes: string
    weights: string
    metrics: string
    trained_at: string
    sample_count: number
    active: number
}

export interface TaxonomyCandidateRow {
    id: string
    parent_folder_id: string | null
    label: string
    sample_ids: string
    count: number
    cohesion: number
    status: 'pending' | 'accepted' | 'dismissed'
    created_at: string
    updated_at: string
}

/** D105 失效检测后台任务（每库单活动任务；进度真相在库里，页面切换/重启不丢） */
export type LinkCheckTaskStatus = 'running' | 'stopping' | 'done' | 'stopped' | 'failed'

export interface LinkCheckTaskRow {
    id: string
    /** null = 全部书签 */
    scope_folder_id: string | null
    scope_label: string
    status: LinkCheckTaskStatus
    total: number
    checked: number
    dead: number
    suspect: number
    normal: number
    /** 隐私策略拦截等未探测条目（探测即外泄域名在册信号，红线②） */
    skipped: number
    error: string | null
    report_id: string | null
    started_at: string
    finished_at: string | null
}

/** D92 目录整理任务状态（计数口径：total = moved + converted + unchanged + skipped + failed + remaining） */
export type OrganizeTaskStatus =
    | 'queued'
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'completed'
    | 'completed_with_issues'
    | 'failed'
    /** 整理预览：规划完成、停在待评估（不占执行槽、不被重启接管、前端不轮询） */
    | 'review'
    /** 预览被放弃 / 取代 / 过期：零变更的终态 */
    | 'discarded'

/**
 * D110 / D229 整理范围：folder = 所选目录及全部后代（D92）；library = 全库有效书签；
 * selection = 用户点名的书签。整库与所选任务没有来源目录——folder_id 为空串，
 * 范围与落点以 scope 为准，不得把空串当目录 ID 用。
 */
export type OrganizeTaskScope = 'folder' | 'library' | 'selection'

export interface OrganizeTaskRow {
    id: string
    request_id: string
    scope: OrganizeTaskScope
    folder_id: string
    folder_name: string
    /** D110：整库范围里留在收纳盒、由收纳盒流程处理的条数（目录范围恒为 0） */
    excluded_inbox: number
    status: OrganizeTaskStatus
    /** scope | evidence | plan | commit | summarize */
    phase: string
    /** 运行器阶段说明（进行中的批次/等待；仅本进程内存态，重启后为空） */
    phase_note: string | null
    /** ai | rule_only */
    mode: string
    total: number
    moved: number
    converted: number
    new_materials: number
    reused_materials: number
    unchanged: number
    skipped: number
    failed: number
    /** 受保护条目数（私密/隐私域/敏感宿主）：计入 skipped，不落明细行 */
    protected_count: number
    excluded_archived: number
    planned_new_folders: number
    created_folders: number
    reused_folders: number
    planned_categories: number
    new_categories: number
    reused_categories: number
    plan_json: string | null
    error: string | null
    lease: string | null
    lease_at: string | null
    revision: number
    can_continue: number
    continue_expires_at: string | null
    /** none | pending | running | completed | partial | failed */
    undo_status: string
    undo_scope: string | null
    undo_cursor: number
    undo_restored: number
    undo_kept: number
    undo_categories: number
    undo_folders: number
    created_at: string
    started_at: string | null
    phase_at: string | null
    finished_at: string | null
    /** 整理预览：1 = 规划完成后停在待评估（review），应用走既有提交阶段（D112 一次交付） */
    preview: number
    /** 抽检洗牌种子（服务端固定种子洗牌：刷新、换设备顺序不变） */
    sample_seed: number | null
    /** 预览分支开关：1 = 应用时转资料一律保留为书签（convert_skipped_in_preview） */
    skip_convert: number
    /** 抽检认可 / 不对计数（落任务行——明细裁剪后整理记录仍能显示） */
    review_ok: number
    review_wrong: number
    /** D125 整理大类体系：期望顶层大类数量（5–15；0 = 未指定，按 prefs/默认 8） */
    category_count: number
    /** D252 规划检查点 */
    checkpoint_json?: string | null
    vision_json?: string | null
    structure_json?: string | null
    tree_fingerprint?: string | null
}

export interface OrganizeTaskEventRow {
    id: string
    task_id: string
    seq: number
    phase: string
    message: string
    bookmark_id: string | null
    created_at: string
}

/** 任务内一条来源收藏：await 前基线 + 逐条判断。decision = remaining | moved | converted | keep | skip | fail */
export interface OrganizeTaskItemRow {
    id: string
    task_id: string
    bookmark_id: string
    seq: number
    title: string | null
    base_folder_id: string
    base_revision: number
    privacy_revision: number
    /** bookmark | material | undetermined（规划后确定） */
    kind: string | null
    material_type: string | null
    /** cache | crawl | url_rule */
    evidence_ref: string | null
    decision: string
    reason: string | null
    plan_decision: string | null
    plan_target_key: string | null
    plan_category: string | null
    plan_material_type: string | null
    plan_reason: string | null
    from_path: string | null
    to_path: string | null
    category_before: string | null
    /** absent | active | dismissed */
    material_before: string | null
    attempts: number
    batch: number | null
    version_id: string | null
    retryable: number
    updated_at: string
    /** 评估标记（仅待评估态可写）：NULL 未评 / 1 认可 / 0 不对 */
    verdict: number | null
    verdict_at: string | null
}

export interface MaterialFilter {
    type?: string
    q?: string
    tag?: string
    category?: string
    uncategorized?: boolean
    folderId?: string
    limit?: number
    offset?: number
    includePrivate?: boolean
}

/**
 * 「失效」页判定口径（单一来源：列表 listBookmarks、计数 countInvalid、一键归档 archiveDead 共用——
 * D103「报告与执行同源」）。D248 起只认确认失效 status='dead'。
 * b 是固定别名，使用处必须带同别名。
 */
export const INVALID_DEAD_COND = "b.status = 'dead'"
export const INVALID_BASE_WHERE = 'b.archived_into IS NULL AND b.materialized_at IS NULL'

/** 一组重复书签的建议（Store.duplicateSuggestions）：keep = 保留方，dupes = 待合并副本，items = 按保留优先排序的组内全部条目 */
export interface DuplicateSuggestion {
    key: string
    keep: string
    title: string
    dupes: string[]
    items: Array<{
        id: string
        title: string
        url: string
        added_at: string
        isKeep: boolean
        favicon_url: string | null
    }>
}

/** D156 合并建议行（v31）：method = name（确定性判据）；语义证据在 evidence JSON（只供展示） */
export interface FolderMergeSuggestionRow {
    id: string
    from_folder_id: string
    to_folder_id: string
    method: string
    score: number
    status: string
    evidence: string | null
    fail_reason: string | null
    created_at: string
    updated_at: string
}

export type OrganizeInventoryRow = Pick<BookmarkRow, 'id' | 'folder_id' | 'title' | 'url_canonical' | 'url_raw' | 'is_private' | 'archived_into' | 'materialized_at' | 'materialized_from_folder_id' | 'status' | 'content_revision'>
