/**
 * D173：整理版本只读投影——首页摘要与详情面板共用。
 * 覆盖生产侧全部 action.type；私密可见性在此单点闸门；不下发内部 JSON / 模型原文。
 * 返工：批量预载消除 N+1；删除/未知权限保守隐藏；默认响应不泄露原始动作总数；
 * canRevert 与可见范围对齐（隐藏动作存在时禁止整批撤销）。
 */
import type { Store } from '../../db/store'
import type { BookmarkRow, FolderRow } from '../../db/store/rows'
import {
    asId,
    asString,
    reasonFromRaw,
    type ActionDisplaySnapshot,
    type VersionActionRaw,
} from '../../db/store/organize-display'

export type PathSource = 'recorded' | 'current' | 'unavailable'
export type ActionSensitivity = 'public' | 'private' | 'unknown'

export interface VersionActionView {
    index: number
    type: string
    /** 面向用户的操作名（移动 / 建目录 / …） */
    op: string
    title: string | null
    fromLabel: string | null
    toLabel: string | null
    reason: string | null
    /** reason 缺失时前端显示「当时未记录原因」 */
    reasonMissing: boolean
    pathSource: PathSource
    hidden: boolean
    unavailable: boolean
    bookmarkId: string | null
}

export interface VersionSampleView {
    title: string | null
    fromLabel: string | null
    toLabel: string | null
    reason: string | null
    reasonMissing: boolean
    op: string
}

export interface VersionSummaryView {
    id: string
    session_id: string | null
    kind: string
    reverted: number
    created_at: string
    /** 与 visibleActionCount 相同——默认不暴露原始动作总数 */
    actionCount: number
    label: string | null
    task_id: string | null
    task_batch: number | null
    visibleActionCount: number
    headline: string
    sample: VersionSampleView | null
    canRevert: boolean
    revertBlockedReason: string | null
}

export interface VersionDetailView {
    id: string
    kind: string
    label: string | null
    task_id: string | null
    task_batch: number | null
    reverted: number
    created_at: string
    canRevert: boolean
    revertBlockedReason: string | null
    /** 与 visibleTotal 相同——默认不暴露原始动作总数 */
    actionCount: number
    visibleTotal: number
    headline: string
    undoHint: string
    actions: VersionActionView[]
    limit: number
    offset: number
}

export const VERSION_UNDO_HINT = '撤销会恢复这次整理前的位置，保留你之后的手动修改'
export const PRIVATE_SCOPE_REQUIRED = 'private_scope_required'
export const PRIVATE_SCOPE_HINT = '此次变更含私密或已删除条目，请先开启「显示私密」核对完整范围后再撤销'

interface ProjectionCtx {
    bookmarks: Map<string, BookmarkRow>
    folders: Map<string, FolderRow>
    pathCache: Map<string, string[]>
}

function pathLabel(path: string[] | null | undefined): string | null {
    if (!path || path.length === 0) return null
    return path.join(' / ')
}

function folderPathOf(ctx: ProjectionCtx, folderId: string | null | undefined): string[] | null {
    if (!folderId) return null
    const cached = ctx.pathCache.get(folderId)
    if (cached) return cached
    const parts: string[] = []
    const seen = new Set<string>()
    let cur: string | null | undefined = folderId
    while (cur && !seen.has(cur)) {
        seen.add(cur)
        const f = ctx.folders.get(cur)
        if (!f) break
        parts.unshift(f.name)
        cur = f.parent_id
    }
    if (parts.length === 0) return null
    ctx.pathCache.set(folderId, parts)
    return parts
}

function collectBookmarkIds(actions: unknown[]): string[] {
    const ids: string[] = []
    for (const a of actions) {
        if (!a || typeof a !== 'object') continue
        const raw = a as VersionActionRaw
        const bid = asId(raw.bookmarkId)
        const kid = asId(raw.keepId)
        if (bid) ids.push(bid)
        if (kid) ids.push(kid)
        if (Array.isArray(raw.archivedRows)) {
            for (const row of raw.archivedRows) {
                const id = asId((row as { id?: unknown })?.id)
                if (id) ids.push(id)
            }
        }
    }
    return ids
}

/** 投影前批量收集书签 + 全量目录映射（NAS：目录通常远小于动作数，一次 listFolders 可接受） */
export function buildProjectionCtx(store: Store, actions: unknown[]): ProjectionCtx {
    const bookmarks = store.getBookmarksByIds(collectBookmarkIds(actions))
    const folders = new Map<string, FolderRow>()
    for (const f of store.listFolders()) folders.set(f.id, f)
    return { bookmarks, folders, pathCache: new Map() }
}

/**
 * 当前可见权限：不以写入期 display 快照为唯一依据。
 * - 关联书签缺失 → unknown（保守隐藏）
 * - 当前 is_private / markPrivate / 快照曾标私密 → private
 */
export function actionSensitivity(ctx: ProjectionCtx, raw: VersionActionRaw): ActionSensitivity {
    const type = asString(raw.type)
    const display = raw.display

    const ids: string[] = []
    const bid = asId(raw.bookmarkId)
    const kid = asId(raw.keepId)
    if (bid) ids.push(bid)
    if (kid) ids.push(kid)
    if (type === 'merge' && Array.isArray(raw.archivedRows)) {
        for (const row of raw.archivedRows) {
            const id = asId((row as { id?: unknown })?.id)
            if (id) ids.push(id)
        }
    }

    let anyPrivate = display?.isPrivate === true || type === 'markPrivate'
    let anyMissing = false
    for (const id of ids) {
        const bm = ctx.bookmarks.get(id)
        if (!bm) {
            anyMissing = true
            continue
        }
        if (bm.is_private === 1) anyPrivate = true
    }
    if (anyMissing) return 'unknown'
    if (anyPrivate) return 'private'
    return 'public'
}

export function versionHasHiddenActions(store: Store, actions: unknown[]): boolean {
    const ctx = buildProjectionCtx(store, actions)
    return actions.some(a => actionSensitivity(ctx, (a ?? {}) as VersionActionRaw) !== 'public')
}

function opLabel(type: string, raw: VersionActionRaw, versionKind: string): string {
    switch (type) {
        case 'move':
            return '移动'
        case 'rename': {
            const from = asString(raw.fromName) ?? asString((raw as { oldName?: unknown }).oldName)
            const to = asString(raw.toName) ?? asString(raw.name) ?? asString((raw as { newName?: unknown }).newName)
            if (from && to) return `重命名「${from}」→「${to}」`
            return '重命名'
        }
        case 'merge':
            return '合并重复'
        case 'createFolder':
            return '新建目录'
        case 'markPrivate':
            // 新逆向记录直接使用目标值。旧逆向记录只有原值，连续撤销会交替改变方向。
            if (raw.toPrivate === 0 ||
                (raw.toPrivate == null && versionKind === 'undo' && Number(raw.fromPrivate) === 1)
            ) return '取消私密'
            return '标记私密'
        case 'convertToMaterial':
            return versionKind === 'undo' ? '重新转入资料库' : '转入资料库'
        case 'pruneFolder':
            return '合并目录'
        case 'unmerge':
            return '恢复合并'
        case 'deleteFolderIfEmpty':
            return '回收空目录'
        case 'restoreBookmark':
            return '从资料库恢复'
        case 'updateBookmark':
            return '编辑书签'
        case 'moveFolder':
            return '移动目录'
        default:
            return '系统处理'
    }
}

function resolvePaths(
    ctx: ProjectionCtx,
    raw: VersionActionRaw,
    display: ActionDisplaySnapshot | undefined,
    type: string,
    allowSnapshot: boolean,
): { from: string[] | null; to: string[] | null; pathSource: PathSource } {
    if (type === 'restoreBookmark') {
        const bm = asId(raw.bookmarkId) ? ctx.bookmarks.get(asId(raw.bookmarkId)!) : undefined
        const to = allowSnapshot && display?.toPath?.length
            ? display.toPath
            : bm
              ? folderPathOf(ctx, bm.folder_id)
              : null
        return { from: ['资料库'], to, pathSource: to ? (display?.toPath?.length && allowSnapshot ? 'recorded' : 'current') : 'unavailable' }
    }
    if (type === 'convertToMaterial') {
        const from =
            allowSnapshot && display?.fromPath?.length
                ? display.fromPath
                : folderPathOf(ctx, asId(raw.fromFolderId))
        return {
            from,
            to: ['资料库'],
            pathSource: from ? (display?.fromPath?.length && allowSnapshot ? 'recorded' : 'current') : 'unavailable',
        }
    }
    if (allowSnapshot && (display?.fromPath || display?.toPath)) {
        return {
            from: display.fromPath ?? null,
            to: display.toPath ?? null,
            pathSource: 'recorded',
        }
    }
    if (type === 'moveFolder') {
        const from = folderPathOf(ctx, asId((raw as { fromParentId?: unknown }).fromParentId))
        const to = folderPathOf(ctx, asId((raw as { toParentId?: unknown }).toParentId))
        return {
            from,
            to,
            pathSource: from || to ? 'current' : 'unavailable',
        }
    }
    const fromId = asId(raw.fromFolderId)
    const toId = asId(raw.toFolderId)
    const from = folderPathOf(ctx, fromId)
    const to = folderPathOf(ctx, toId)
    if (from || to) return { from, to, pathSource: 'current' }
    if (allowSnapshot && display?.folderName) return { from: null, to: [display.folderName], pathSource: 'recorded' }
    if (asString(raw.name)) return { from: null, to: [asString(raw.name)!], pathSource: 'recorded' }
    return { from: null, to: null, pathSource: 'unavailable' }
}

function projectOne(
    ctx: ProjectionCtx,
    raw: VersionActionRaw,
    includePrivate: boolean,
    versionKind: string,
): VersionActionView | null {
    const type = asString(raw.type) ?? 'unknown'
    const sensitivity = actionSensitivity(ctx, raw)
    if (sensitivity !== 'public' && !includePrivate) return null

    const display = raw.display
    const bookmarkId = asId(raw.bookmarkId) ?? asId(raw.keepId)
    const bm = bookmarkId ? ctx.bookmarks.get(bookmarkId) : undefined
    // 删除 / 未知：即使 includePrivate 也不用快照标题冒充仍存在
    const unavailable = Boolean(bookmarkId && !bm) || (['createFolder', 'pruneFolder', 'deleteFolderIfEmpty'].includes(type) &&
        (() => {
            const folderId = asId(raw.folderId) ?? asId((raw.folder as { id?: unknown } | undefined)?.id)
            return Boolean(folderId && !ctx.folders.get(folderId) && type !== 'pruneFolder')
        })())

    const allowSnapshot = !unavailable && sensitivity !== 'unknown'

    let title: string | null = null
    if (!unavailable) {
        title = (allowSnapshot ? display?.title : null) ?? bm?.title ?? null
        if (type === 'createFolder' || type === 'pruneFolder' || type === 'deleteFolderIfEmpty') {
            const folderId = asId(raw.folderId) ?? asId((raw.folder as { id?: unknown } | undefined)?.id)
            title =
                (allowSnapshot ? display?.folderName : null) ??
                asString(raw.name) ??
                (folderId ? ctx.folders.get(folderId)?.name ?? null : null) ??
                title
        }
        if (type === 'merge') {
            const keepTitle = (allowSnapshot ? display?.keepTitle : null) ?? title
            const archived = allowSnapshot ? display?.archivedTitles : undefined
            if (archived?.length) title = `${keepTitle ?? '书签'}（合并 ${archived.length} 条）`
            else title = keepTitle
        }
        if (type === 'rename') {
            const from = asString(raw.fromName) ?? asString((raw as { oldName?: unknown }).oldName)
            const to = asString(raw.toName) ?? asString(raw.name)
            if (from && to) title = `${from} → ${to}`
            else title = to ?? from ?? title
        }
        if (type === 'moveFolder') {
            const folderId = asId(raw.folderId)
            title = (folderId ? ctx.folders.get(folderId)?.name ?? null : null) ?? title
        }
        if (type === 'updateBookmark' && !title) {
            title = asString(raw.toTitle) ?? asString(raw.fromTitle)
        }
    }

    const { from, to, pathSource } = unavailable
        ? { from: null, to: null, pathSource: 'unavailable' as const }
        : resolvePaths(ctx, raw, display, type, allowSnapshot)

    let fromLabel = pathLabel(from)
    let toLabel = pathLabel(to)
    if (type === 'createFolder' && !unavailable) {
        toLabel = title
        fromLabel = fromLabel ? `${fromLabel} 下` : '顶级'
    }

    const { reason } = allowSnapshot && !unavailable ? reasonFromRaw(raw) : { reason: null }
    const reasonMissing =
        !unavailable && !reason && !['createFolder', 'pruneFolder', 'deleteFolderIfEmpty', 'unmerge'].includes(type)

    return {
        index: 0, // 可见序号由调用方重写
        type,
        op: type === 'unknown' ? '系统处理' : opLabel(type, raw, versionKind),
        title: unavailable ? null : title,
        fromLabel: unavailable ? null : fromLabel,
        toLabel: unavailable ? null : toLabel,
        reason: unavailable ? null : reason,
        reasonMissing: unavailable ? false : reasonMissing,
        pathSource: unavailable ? 'unavailable' : pathSource,
        hidden: false,
        unavailable,
        bookmarkId,
    }
}

function sanitizeBatchLabel(label: string | null, visibleCount: number): string | null {
    if (!label) return null
    if (label.startsWith('批量移动')) return `批量移动 ${visibleCount} 条`
    return label
}

function headlineFor(
    kind: string,
    label: string | null,
    taskBatch: number | null,
    visibleCount: number,
    sample: VersionActionView | null,
): string {
    const safeLabel = sanitizeBatchLabel(label, visibleCount)
    if (safeLabel === 'material_convert' || label === 'material_convert') {
        return kind === 'undo' ? `重新收入资料库，${visibleCount} 项` : `自动收入资料库，${visibleCount} 项`
    }
    if (label === 'organize_task') {
        const batch = taskBatch ? ` · 第 ${taskBatch} 批` : ''
        return kind === 'undo' ? `撤销目录整理${batch}，${visibleCount} 项` : `目录整理${batch}，${visibleCount} 项变更`
    }
    if (safeLabel && safeLabel.startsWith('批量移动')) return safeLabel
    if (sample?.type === 'markPrivate') return `${sample.op}，${visibleCount} 项`
    if (kind === 'undo') {
        if (sample?.type === 'restoreBookmark') return `从资料库恢复，${visibleCount} 项`
        return `撤销操作，${visibleCount} 项变更`
    }

    const dest = sample?.toLabel?.split(' / ').pop()
    if (dest && sample?.type === 'move') return `「${dest}」重分类，${visibleCount} 项变更`
    if (sample?.type === 'merge') return `合并重复，${visibleCount} 项变更`
    if (sample?.type === 'convertToMaterial') return `转入资料库，${visibleCount} 项`
    if (sample?.type === 'restoreBookmark') return `从资料库恢复，${visibleCount} 项`
    if (sample?.type === 'createFolder') return `新建目录，${visibleCount} 项变更`
    if (sample?.type === 'rename') return `重命名目录，${visibleCount} 项变更`
    if (sample?.type === 'moveFolder') return `移动目录，${visibleCount} 项变更`
    if (sample?.type === 'updateBookmark') return `编辑书签，${visibleCount} 项变更`
    return `自动整理，${visibleCount} 项变更`
}

function sampleOf(action: VersionActionView): VersionSampleView {
    return {
        title: action.unavailable ? null : action.title,
        fromLabel: action.fromLabel,
        toLabel: action.toLabel,
        reason: action.reason,
        reasonMissing: action.reasonMissing,
        op: action.op,
    }
}

function projectVisible(
    ctx: ProjectionCtx,
    actions: unknown[],
    includePrivate: boolean,
    versionKind: string,
): VersionActionView[] {
    const out: VersionActionView[] = []
    for (const a of actions) {
        const view = projectOne(ctx, (a ?? {}) as VersionActionRaw, includePrivate, versionKind)
        if (view) {
            view.index = out.length
            out.push(view)
        }
    }
    return out
}

function revertGate(
    reverted: number,
    actions: unknown[],
    includePrivate: boolean,
    ctx: ProjectionCtx,
): { canRevert: boolean; revertBlockedReason: string | null } {
    if (reverted !== 0) return { canRevert: false, revertBlockedReason: null }
    if (includePrivate) return { canRevert: true, revertBlockedReason: null }
    const hidden = actions.some(a => actionSensitivity(ctx, (a ?? {}) as VersionActionRaw) !== 'public')
    if (hidden) return { canRevert: false, revertBlockedReason: PRIVATE_SCOPE_REQUIRED }
    return { canRevert: true, revertBlockedReason: null }
}

export function projectVersionSummary(
    store: Store,
    row: {
        id: string
        session_id: string | null
        kind: string
        reverted: number
        created_at: string
        actionCount: number
        label: string | null
        task_id: string | null
        task_batch: number | null
    },
    actions: unknown[],
    includePrivate: boolean,
    ctx?: ProjectionCtx,
): VersionSummaryView {
    const projection = ctx ?? buildProjectionCtx(store, actions)
    const visible = projectVisible(projection, actions, includePrivate, row.kind)
    const first = visible[0] ?? null
    const gate = revertGate(row.reverted, actions, includePrivate, projection)
    const label = sanitizeBatchLabel(row.label, visible.length)
    return {
        id: row.id,
        session_id: row.session_id,
        kind: row.kind,
        reverted: row.reverted,
        created_at: row.created_at,
        actionCount: visible.length,
        label,
        task_id: row.task_id,
        task_batch: row.task_batch,
        visibleActionCount: visible.length,
        headline: headlineFor(row.kind, row.label, row.task_batch, visible.length, first),
        sample: first ? sampleOf(first) : null,
        canRevert: gate.canRevert,
        revertBlockedReason: gate.revertBlockedReason,
    }
}

/** 列表跨版本复用一次批量预载 */
export function projectVersionSummaries(
    store: Store,
    rows: Array<{
        id: string
        session_id: string | null
        kind: string
        reverted: number
        created_at: string
        actionCount: number
        label: string | null
        task_id: string | null
        task_batch: number | null
        actions: unknown[]
    }>,
    includePrivate: boolean,
): VersionSummaryView[] {
    const ctx = buildProjectionCtx(
        store,
        rows.flatMap(r => r.actions),
    )
    return rows.map(({ actions, ...meta }) => projectVersionSummary(store, meta, actions, includePrivate, ctx))
}

export function projectVersionDetail(
    store: Store,
    version: {
        id: string
        actions: unknown[]
        reverted: number
        kind: string
        label: string | null
        task_id: string | null
        task_batch?: number | null
        created_at?: string
    },
    opts: { includePrivate: boolean; limit: number; offset: number; createdAt?: string },
): VersionDetailView {
    const ctx = buildProjectionCtx(store, version.actions)
    const visible = projectVisible(ctx, version.actions, opts.includePrivate, version.kind)
    const first = visible[0] ?? null
    const limit = Math.min(50, Math.max(1, opts.limit))
    const offset = Math.max(0, opts.offset)
    const slice = visible.slice(offset, offset + limit)
    const created_at = opts.createdAt ?? version.created_at ?? ''
    const gate = revertGate(version.reverted, version.actions, opts.includePrivate, ctx)
    const label = sanitizeBatchLabel(version.label, visible.length)
    return {
        id: version.id,
        kind: version.kind,
        label,
        task_id: version.task_id,
        task_batch: version.task_batch ?? null,
        reverted: version.reverted,
        created_at,
        canRevert: gate.canRevert,
        revertBlockedReason: gate.revertBlockedReason,
        actionCount: visible.length,
        visibleTotal: visible.length,
        headline: headlineFor(version.kind, version.label, version.task_batch ?? null, visible.length, first),
        undoHint: VERSION_UNDO_HINT,
        actions: slice,
        limit,
        offset,
    }
}
