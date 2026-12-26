/**
 * 所选重新归类的待评估数据面，以及提交前重查。
 *
 * 目录 / 整库整理规划完成后直接提交。所选范围规划完成后停在 review，确认后才改库。
 * 有效方案判定收口在 buildReviewContext；应用只把不执行的条目改写为 keep，再走既有提交阶段。
 * 提交前重查单一来源：itemStaleChecker 供运行器（persistPlan / commitBatch）与待评估使用。
 */
import { judgeGrouping, relPathOf, type FolderNode, type TaskPlan } from './organize-task-plan'
import type { BookmarkRow, OrganizeTaskItemRow, OrganizeTaskRow, Store } from '../../db/store'
import { bookmarkGate } from '../sensitive/sensitive'

export interface ReviewContext {
    plan: TaskPlan
    /** itemId → 提交前重查原因（非空 = 已变化，应用时跳过） */
    stale: Map<string, string>
    /** 显式否决 + 级联否决的后代新建节点 key */
    rejectedKeys: Set<string>
    /** 复算不足成组门槛、应用时不会建的节点 key */
    belowThreshold: Set<string>
    /** 改名后与同级现有目录同名 → 并入该目录 */
    mergedInto: Map<string, string>
    /** itemId → 有效决策：execute = 照方案执行；reason 非空 = 保留原位的原因码 */
    decision: Map<string, { execute: boolean; reason: string | null }>
    /** 节点 key → 拟移入数 */
    inflowByKey: Map<string, number>
    /** 当前目录 id → 有效移出数（移往别处 + 转资料） */
    outByFolder: Map<string, number>
    /** 有效拟移动 / 拟转资料数；pool = 其中尚未评估的 */
    counts: { move: number; convert: number; keep: number; pool: number }
    applicable: number
}

/** 方案 JSON 解析守卫（运行器 readPlan 与本模块共用同一形状检查） */
export function readTaskPlan(task: OrganizeTaskRow): TaskPlan | null {
    if (!task.plan_json) return null
    try {
        const plan = JSON.parse(task.plan_json) as TaskPlan
        return Array.isArray(plan.folderNodes) ? plan : null
    } catch {
        return null
    }
}

/**
 * 提交前重查的单一来源：实体 / 生命周期 / 隐私 / 修订 / 归属任一不符即「已变化」。
 * 运行器（规划落库前、提交批次内）与待评估共用；privacy 判定每检查器实例取一次快照。
 */
export function itemStaleChecker(
    store: Store,
): (bm: BookmarkRow | undefined, it: OrganizeTaskItemRow) => string | null {
    const privacyRevision = store.privacyRevision()
    const gate = bookmarkGate(store)
    return (bm, it) => {
        if (!bm) return 'deleted_during_task'
        if (bm.status === 'archived' || bm.archived_into) return 'archived_during_task'
        if (bm.materialized_at) return 'converted_elsewhere'
        if (gate(bm) || privacyRevision !== it.privacy_revision) return 'privacy_changed'
        if ((bm.content_revision ?? 1) !== it.base_revision) return 'modified_during_task'
        if (bm.folder_id !== it.base_folder_id) return 'moved_during_task'
        return null
    }
}

const hostOf = (url: string): string => {
    try {
        return new URL(url).host
    } catch {
        return url
    }
}

/** 计划新建节点的展示路径（未创建的目录按规划推算完整路径） */
function plannedPathOf(store: Store, plan: TaskPlan, key: string): string {
    const byKey = new Map(plan.folderNodes.map(n => [n.key, n]))
    const walk = (n: FolderNode, seen: Set<string>): string => {
        if (n.parentKey && !seen.has(n.parentKey)) {
            const parent = byKey.get(n.parentKey)
            if (parent) return `${walk(parent, new Set([...seen, n.parentKey]))} / ${n.name}`
        }
        if (n.placement === 'under' && n.parentId) {
            const parent = store.getFolder(n.parentId)
            return parent ? `${relPathOf(store, parent.id, '')} / ${n.name}` : n.name
        }
        if (n.placement === 'top') return n.name
        const root = plan.rootFolderId ? store.getFolder(plan.rootFolderId) : undefined
        return root ? `${relPathOf(store, root.id, '')} / ${n.name}` : n.name
    }
    const n = byKey.get(key)
    return n ? walk(n, new Set()) : key
}

/**
 * 有效方案判定。三段式：
 *  ① 显式否决级联与改名并入解析；
 *  ② 逐条 stale 与初步决策并累计各节点拟移入；
 *  ③ judgeGrouping review 模式复算成组门槛（只收缩、不改道）。
 */
export function buildReviewContext(store: Store, task: OrganizeTaskRow, plan: TaskPlan): ReviewContext {
    const skipConverts = task.skip_convert === 1
    const items = store.organizeTaskItemsByDecision(task.id, [])
    const staleOf = itemStaleChecker(store)
    const nodeByKey = new Map(plan.folderNodes.map(n => [n.key, n]))

    const rejectedKeys = new Set<string>()
    const childrenOf = new Map<string, string[]>()
    for (const n of plan.folderNodes) {
        if (!n.parentKey) continue
        const arr = childrenOf.get(n.parentKey) ?? []
        arr.push(n.key)
        childrenOf.set(n.parentKey, arr)
    }
    const rejectCascade = (key: string): void => {
        if (rejectedKeys.has(key)) return
        rejectedKeys.add(key)
        for (const child of childrenOf.get(key) ?? []) {
            const node = nodeByKey.get(child)
            if (node && !node.reuseId) rejectCascade(child)
        }
    }
    for (const n of plan.folderNodes) if (n.rejected) rejectCascade(n.key)

    const mergedInto = new Map<string, string>()
    const resolvedIdOf = (key: string): string | undefined => {
        const n = nodeByKey.get(key)
        if (!n) return undefined
        if (n.reuseId) return n.reuseId
        return mergedInto.get(key)
    }
    const resolveParentId = (n: FolderNode): string | null | undefined => {
        if (n.parentKey) {
            if (!nodeByKey.has(n.parentKey)) return undefined
            return resolvedIdOf(n.parentKey) ?? undefined
        }
        if (n.placement === 'under') return n.parentId ?? undefined
        if (n.placement === 'top') return null
        return plan.rootFolderId || undefined
    }
    for (const n of plan.folderNodes) {
        if (n.reuseId || n.rejected || rejectedKeys.has(n.key)) continue
        const parentId = resolveParentId(n)
        if (parentId === undefined) continue
        const parentRow = parentId ? store.getFolder(parentId) : undefined
        if (parentId && !parentRow) continue
        const browserRoot = parentId ? (parentRow!.root === 'other' ? 'other' : 'bar') : rootBrowserRoot(store, plan)
        if (!browserRoot) continue
        const existing = store.findFolderUnder(n.name, parentId, browserRoot)
        if (existing) mergedInto.set(n.key, existing.id)
    }

    const stale = new Map<string, string>()
    const decision = new Map<string, { execute: boolean; reason: string | null }>()
    const inflowByKey = new Map<string, number>()
    for (const it of items) {
        const bm = store.getBookmark(it.bookmark_id)
        const s = staleOf(bm, it)
        if (s) {
            stale.set(it.id, s)
            decision.set(it.id, { execute: false, reason: s })
            continue
        }
        const pd = it.plan_decision
        if (pd === 'move') {
            const targetKey = it.plan_target_key ?? ''
            const keepReason = rejectedKeys.has(targetKey)
                ? 'folder_rejected_in_preview'
                : it.verdict === 0
                  ? 'rejected_in_preview'
                  : null
            decision.set(it.id, { execute: !keepReason, reason: keepReason })
            if (!keepReason) inflowByKey.set(targetKey, (inflowByKey.get(targetKey) ?? 0) + 1)
        } else if (pd === 'convert') {
            const keepReason = skipConverts
                ? 'convert_skipped_in_preview'
                : it.verdict === 0
                  ? 'rejected_in_preview'
                  : null
            decision.set(it.id, { execute: !keepReason, reason: keepReason })
        } else {
            decision.set(it.id, { execute: false, reason: null })
        }
    }

    const cloneNodes = plan.folderNodes.map(n => {
        const merged = mergedInto.get(n.key)
        return merged ? { ...n, reuseId: merged } : { ...n }
    })
    const cloneByKey = new Map(cloneNodes.map(n => [n.key, n]))
    const { tooFew } = judgeGrouping(cloneNodes, cloneByKey, new Map(inflowByKey), 'review', undefined, {
        minItems: plan.taxonomy?.minItems,
    })
    const belowThreshold = tooFew

    const outByFolder = new Map<string, number>()
    const counts = { move: 0, convert: 0, keep: 0, pool: 0 }
    let applicable = 0
    for (const it of items) {
        const d = decision.get(it.id)!
        if (stale.has(it.id)) {
            counts.keep += 1
            continue
        }
        const pd = it.plan_decision
        if (pd === 'move' || pd === 'convert') {
            if (d.execute && belowThreshold.has(it.plan_target_key ?? '')) {
                d.execute = false
                d.reason = 'too_few_after_review'
            }
            if (d.execute) {
                const bm = store.getBookmark(it.bookmark_id)
                if (bm) outByFolder.set(bm.folder_id, (outByFolder.get(bm.folder_id) ?? 0) + 1)
                if (pd === 'move') counts.move += 1
                else counts.convert += 1
                applicable += 1
                if (it.verdict === null) counts.pool += 1
            } else {
                counts.keep += 1
            }
        } else {
            counts.keep += 1
        }
    }

    return {
        plan,
        stale,
        rejectedKeys,
        belowThreshold,
        mergedInto,
        decision,
        inflowByKey,
        outByFolder,
        counts,
        applicable,
    }
}

function rootBrowserRoot(store: Store, plan: TaskPlan): 'bar' | 'other' | null {
    if (plan.scope !== 'folder' || !plan.rootFolderId) return null
    const root = store.getFolder(plan.rootFolderId)
    return root ? (root.root === 'other' ? 'other' : 'bar') : null
}

export interface ApplyRewrite {
    rewrites: Array<{ itemId: string; reason: string }>
    applicable: number
}

export interface ReclassifyItemRow {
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

/** D230：所选重新归类的逐条建议清单。 */
export function reclassifyItems(
    store: Store,
    task: OrganizeTaskRow,
    limit = 10,
    offset = 0,
): { items: ReclassifyItemRow[]; total: number; applicable: number } {
    const plan = readTaskPlan(task)
    if (!plan) throw new Error('preview_plan_missing')
    const ctx = buildReviewContext(store, task, plan)
    const items = store.organizeTaskItemsByDecision(task.id, [])
    const rows: ReclassifyItemRow[] = items.map(it => {
        const bm = store.getBookmark(it.bookmark_id)
        const d = ctx.decision.get(it.id)
        const execute = d?.execute === true
        let action: ReclassifyItemRow['action'] = 'keep'
        let toPath: string | null = null
        if (execute && it.plan_decision === 'convert') {
            action = 'convert'
            toPath = `资料 / ${(it.plan_category ?? '').split('/').join(' / ')}`
        } else if (execute && it.plan_decision === 'move' && it.plan_target_key) {
            action = 'move'
            toPath = plannedPathOf(store, plan, it.plan_target_key)
        }
        return {
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            title: bm?.title ?? it.title ?? '',
            host: bm ? hostOf(bm.url_canonical) : '',
            action,
            fromPath: bm ? relPathOf(store, bm.folder_id, '') : null,
            toPath,
            reason: it.verdict === 0 ? 'user_keep' : (d?.reason ?? it.plan_reason),
            verdict: it.verdict,
            stale: ctx.stale.get(it.id) ?? null,
        }
    })
    return {
        items: rows.slice(offset, offset + limit),
        total: rows.length,
        applicable: ctx.applicable,
    }
}

export function computeApplyRewrite(store: Store, task: OrganizeTaskRow): ApplyRewrite {
    const plan = readTaskPlan(task)
    if (!plan) return { rewrites: [], applicable: 0 }
    const ctx = buildReviewContext(store, task, plan)
    const items = store.organizeTaskItemsByDecision(task.id, ['remaining'])
    const rewrites: ApplyRewrite['rewrites'] = []
    let applicable = 0
    for (const it of items) {
        if (it.plan_decision !== 'move' && it.plan_decision !== 'convert') continue
        if (ctx.stale.has(it.id)) continue
        const d = ctx.decision.get(it.id)
        if (d?.execute) {
            applicable += 1
            continue
        }
        if (d?.reason) rewrites.push({ itemId: it.id, reason: d.reason })
    }
    return { rewrites, applicable }
}
