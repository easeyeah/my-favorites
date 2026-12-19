/**
 * 整理预览（待评估）· 数据面与应用语义（《整理预览与准确率评估》v3 §3–§6）
 *
 * 预览 = 规划完成后停在 review 态：书签零变更，用户在预览树上逐目录核对方案，按评估结论走既有提交阶段。
 *  - 有效方案是唯一真相：effective 判定（👎 / 不建级联 / 改名并入 / 关转资料 / 成组复算）收口在 buildReviewContext，
 *    预览树的「之后」条数、就绪度、应用前改写三处消费同一份结果（D109：展示与执行同一次求值）；
 *  - 复算只收缩、不改道：不足成组门槛的新目录不建、成员保留原位（judgeGrouping review 模式），
 *    与规划期的改道退路是有意分叉（§5.2）；
 *  - 应用不新增写路径：只把被否决条目的 plan_decision 改写为 keep，任务回 queued 走既有 commitPhase；
 *  - 提交前重查单一来源：itemStaleChecker 同时供运行器（persistPlan / commitBatch）与预览（stale 标记、就绪度）使用。
 *
 * 本模块只做纯计算与方案改写；编排（状态机、执行槽、SSE 门铃）在 organize-task.ts 运行器内。
 */
import { compareFolderNames } from '@mf/shared'
import { MIN_NEW_FOLDER_ITEMS, judgeGrouping, relPathOf, type FolderNode, type TaskPlan } from './organize-task-plan'
import type { BookmarkRow, OrganizeTaskItemRow, OrganizeTaskRow, Store } from '../../db/store'
import { bookmarkGate } from '../sensitive/sensitive'

/** 一屏十行、约一分钟——评估是抽样不是普查（§6.7） */
export const SPOT_CHECK_BATCH = 10
/** 节点内明细是密集只读数据，取规范允许的页大小上限（§6.7） */
export const PREVIEW_NODE_PAGE = 25
/** 估满阈值：认可/不对合计不足 20 条样本不出百分比（§4.2，常数即决策） */
export const SPOT_CHECK_MIN_FOR_RATE = 20

export interface PreviewNode {
    /** f:<目录ID> / n:<计划节点key> / materials / c:<分类路径> */
    key: string
    kind: 'folder' | 'new' | 'materials' | 'category'
    name: string
    path: string
    /** 目录范围里落在来源目录之外的落点 */
    outside: boolean
    /** 显式否决（含级联否决的后代新建节点） */
    rejected: boolean
    /** 复算后不足成组门槛，应用时不会建 */
    belowThreshold: boolean
    now: number
    /** now − 有效移出 + 有效移入（被否决 / 不建的节点恒为 0） */
    after: number
    plannedIn: number
    plannedOut: number
    children: PreviewNode[]
    /** 现有目录对应的计划复用节点 key（「不放进来」的改写目标；纯目录不带） */
    planKey?: string
}

export interface PreviewItemRow {
    itemId: string | null
    bookmarkId: string
    title: string
    host: string
    favicon_url: string | null
    /** in = 移入本节点；keep = 不动；out = 移往别处；convert = 转资料 */
    action: 'in' | 'keep' | 'out' | 'convert'
    fromPath: string | null
    toPath: string | null
    reason: string | null
    /** NULL 未评 / 1 认可 / 0 不对 */
    verdict: number | null
    /** 非空 = 预览期间已变化，应用时将跳过（与提交前重查同一原因码） */
    stale: string | null
}

export interface PreviewTree {
    summary: {
        move: number
        convert: number
        keep: number
        newFolders: number
        reusedFolders: number
    }
    verdict: { ok: number; wrong: number; pool: number }
    skipConverts: boolean
    tree: PreviewNode[]
    /** 仅目录范围：落在来源目录之外的落点（新建顶级、复用的库内其他目录） */
    outside: PreviewNode[]
    materials: PreviewNode
}

export interface ReviewContext {
    plan: TaskPlan
    /** itemId → 提交前重查原因（非空 = 已变化，应用时跳过） */
    stale: Map<string, string>
    /** 显式否决 + 级联否决的后代新建节点 key */
    rejectedKeys: Set<string>
    /** 复算不足成组门槛、应用时不会建的节点 key */
    belowThreshold: Set<string>
    /** 改名后与同级现有目录同名 → 并入该目录（预览树计数与应用时 ensureNode 同一解析） */
    mergedInto: Map<string, string>
    /** itemId → 有效决策：execute = 照方案执行；reason 非空 = 因评估保留原位的原因码 */
    decision: Map<string, { execute: boolean; reason: string | null }>
    /** 节点 key → 拟移入数（含后来被复算否决的；预览树 plannedIn 展示用） */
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
 * 提交前重查的单一来源（§1.4）：实体 / 生命周期 / 隐私 / 修订 / 归属任一不符即「已变化」。
 * 运行器（规划落库前、提交批次内）与预览（stale 标记、就绪度）共用；privacy 判定每检查器实例取一次快照。
 */
export function itemStaleChecker(
    store: Store,
): (bm: BookmarkRow | undefined, it: OrganizeTaskItemRow) => string | null {
    const privacyRevision = store.privacyRevision()
    // D123 出网唯一闸（私密 → 用户/内置词表 → 隐私域）：与建任务时的分流同一实现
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

/** 抽检确定性：固定种子 + 条目 id 的 FNV 散列做全序——刷新、换设备顺序不变，评过的过滤后相对顺序仍稳定（§4.1） */
function sampleKey(seed: number, itemId: string): number {
    let h = (0x811c9dc5 ^ seed) >>> 0
    for (let i = 0; i < itemId.length; i++) {
        h ^= itemId.charCodeAt(i)
        h = Math.imul(h, 0x01000193) >>> 0
    }
    return h >>> 0
}

/** 节点 key → 解析到的现有目录 id（复用 / 改名并入）；纯新建节点不在表内 */
function resolvedFolderIds(plan: TaskPlan, ctx: ReviewContext): Map<string, string> {
    const out = new Map<string, string>()
    for (const n of plan.folderNodes) {
        if (n.reuseId) out.set(n.key, n.reuseId)
        else {
            const merged = ctx.mergedInto.get(n.key)
            if (merged) out.set(n.key, merged)
        }
    }
    return out
}

/** 计划新建节点的展示路径（未创建的目录按规划推算完整路径）——预览树、节点明细、抽检三处共用 */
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
 * 有效方案判定（§5.1 的唯一真相）。三段式：
 *  ① 显式否决级联与改名并入解析（与 ensureNode 的同父同名复用同一口径：只有父链已解析到现有目录时才可能并入）；
 *  ② 逐条 stale 与初步决策（否决 / 关转资料 / 👎）并累计各节点拟移入；
 *  ③ judgeGrouping review 模式复算成组门槛（只收缩、不改道；传浅拷贝——judgeGrouping 会就地改结构），
 *     落在不建节点上的条目回填为保留原位。
 */
export function buildReviewContext(store: Store, task: OrganizeTaskRow, plan: TaskPlan): ReviewContext {
    const skipConverts = task.skip_convert === 1
    const items = store.organizeTaskItemsByDecision(task.id, [])
    const staleOf = itemStaleChecker(store)
    const nodeByKey = new Map(plan.folderNodes.map(n => [n.key, n]))

    // ① 显式否决 → 级联否决全部后代「新建」节点（复用后代是真实存在的目录，不级联）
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

    // 改名并入：只有父链已解析到现有目录时同级同名才可能存在（新建父目录在应用前不存在，其下不可能有同名兄弟）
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

    // ② stale + 初步决策 + 拟移入累计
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

    // ③ 成组门槛复算（merged 节点视同复用——应用时 ensureNode 并入现有目录，不受门槛限制）
    const cloneNodes = plan.folderNodes.map(n => {
        const merged = mergedInto.get(n.key)
        return merged ? { ...n, reuseId: merged } : { ...n }
    })
    const cloneByKey = new Map(cloneNodes.map(n => [n.key, n]))
    // D125：与计划同一个成组门槛（fresh=10 / prefer-existing=3；存量计划无 taxonomy 时回退 3）
    const { tooFew } = judgeGrouping(cloneNodes, cloneByKey, new Map(inflowByKey), 'review', undefined, {
        minItems: plan.taxonomy?.minItems,
    })
    const belowThreshold = tooFew

    // 回填最终决策与计数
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

/** 顶级新建目录要跟随的浏览器根：来源目录的根（目录范围）；整库范围没有来源目录，不做顶级并入解析 */
function rootBrowserRoot(store: Store, plan: TaskPlan): 'bar' | 'other' | null {
    if (plan.scope !== 'folder' || !plan.rootFolderId) return null
    const root = store.getFolder(plan.rootFolderId)
    return root ? (root.root === 'other' ? 'other' : 'bar') : null
}

// ==================== 预览树 ====================

/**
 * 预览树（§3.5/§3.6）：左栏 = 整理后的目录树。「之后」按有效方案计算——
 * 每一次 👎 / 不建 / 关转资料都立即反映；被否决 / 不建的节点变淡展示、after 恒 0、成员计回原目录。
 * 目录范围的树 = 来源子树 + 拟新建子目录，其后「目录外」落点组；整库范围 = 全部普通目录（收纳盒与
 * 「私人收藏」不参与）+ 拟新建目录；两种范围最后都跟「资料库」节点（本次涉及的资料分类）。
 */
export function buildPreviewTree(store: Store, task: OrganizeTaskRow): PreviewTree {
    const plan = readTaskPlan(task)
    if (!plan) throw new Error('preview_plan_missing')
    const library = plan.scope === 'library' || plan.scope === 'selection'
    const ctx = buildReviewContext(store, task, plan)
    const nodeByKey = new Map(plan.folderNodes.map(n => [n.key, n]))
    const resolvedId = resolvedFolderIds(plan, ctx)
    const countsByFolder = store.bookmarkCountsByFolder()
    const rootPath = library || !plan.rootFolderId ? '' : relPathOf(store, plan.rootFolderId, '')

    // ---- 实体节点：每个现有目录 f:<id> 与每个（未并入的）新建节点 n:<key> 各一个 ----
    const entities = new Map<string, PreviewNode>()
    // 计划复用节点 key → 现有目录 id 的反向表（folder 节点带 planKey，「不放进来」改写目标）
    const planKeyByFolder = new Map<string, string>()
    for (const n of plan.folderNodes) {
        if (n.reuseId && !planKeyByFolder.has(n.reuseId)) planKeyByFolder.set(n.reuseId, n.key)
    }
    const folderNodeOf = (id: string): PreviewNode => {
        const existing = entities.get(`f:${id}`)
        if (existing) return existing
        const row = store.getFolder(id)
        const plannedIn = inflowFolder(id)
        const plannedOut = ctx.outByFolder.get(id) ?? 0
        const now = countsByFolder.get(id) ?? 0
        const planKey = planKeyByFolder.get(id)
        const planNode = planKey ? plan.folderNodes.find(n => n.key === planKey) : undefined
        const node: PreviewNode = {
            key: `f:${id}`,
            kind: 'folder',
            name: row?.name ?? '',
            path: relPathOf(store, id, ''),
            outside: !library && !!build.subtree && !build.subtree.has(id),
            rejected: planNode?.rejected === true,
            belowThreshold: false,
            now,
            after: now - plannedOut + plannedIn,
            plannedIn,
            plannedOut,
            children: [],
            ...(planKey ? { planKey } : {}),
        }
        entities.set(`f:${id}`, node)
        return node
    }
    const newNodeOf = (key: string): PreviewNode => {
        const existing = entities.get(`n:${key}`)
        if (existing) return existing
        const n = nodeByKey.get(key)!
        const rejected = n.rejected === true || ctx.rejectedKeys.has(key)
        const below = ctx.belowThreshold.has(key)
        const plannedIn = ctx.inflowByKey.get(key) ?? 0
        const node: PreviewNode = {
            key: `n:${key}`,
            kind: 'new',
            name: n.name,
            path: plannedPathOf(store, plan, key),
            outside: isOutsideNew(key),
            rejected,
            belowThreshold: below,
            now: 0,
            after: rejected || below ? 0 : plannedIn,
            plannedIn,
            plannedOut: 0,
            children: [],
        }
        entities.set(`n:${key}`, node)
        return node
    }
    const inflowFolder = (id: string): number => {
        let total = 0
        for (const [key, count] of ctx.inflowByKey) {
            if (resolvedId.get(key) === id) total += count
        }
        return total
    }
    function isOutsideNew(key: string): boolean {
        if (library) return false
        const n = nodeByKey.get(key)
        if (!n) return false
        if (n.placement === 'top') return true
        if (n.reuseId) return !build.subtree!.has(n.reuseId)
        if (n.parentKey) return isOutsideNew(n.parentKey)
        return false
    }
    const build = { subtree: library ? null : new Set(store.folderSubtreeIds(plan.rootFolderId)) }

    // ---- 父实体归属 ----
    // 新建节点的父实体：父计划节点解析到现有目录 → f:<id>；父也是新建 → n:<parentKey>
    const childrenByEntity = new Map<string, string[]>()
    const attach = (entity: string, child: string): void => {
        const arr = childrenByEntity.get(entity) ?? []
        arr.push(child)
        childrenByEntity.set(entity, arr)
    }
    for (const n of plan.folderNodes) {
        if (ctx.mergedInto.has(n.key)) continue // 并入现有目录：不渲染独立节点，计数折算到被并入目录
        if (n.parentKey) {
            const parentId = resolvedId.get(n.parentKey)
            attach(parentId ? `f:${parentId}` : `n:${n.parentKey}`, `n:${n.key}`)
            continue
        }
        if (n.reuseId || ctx.mergedInto.has(n.key)) continue // 复用一级节点：新建子节点已按 parentKey 挂到 f:<reuseId>
        if (n.placement === 'under' && n.parentId) {
            attach(`f:${n.parentId}`, `n:${n.key}`)
        } else if (!library && n.placement === 'top') {
            // 目录范围的顶级新建（含被否决的）：进「目录外」组
            attach('__outside__', `n:${n.key}`)
        } else {
            // 目录范围 inside 一级 → 来源根之下；整库 top 一级 → 顶级
            attach(library ? '__root__' : `f:${plan.rootFolderId}`, `n:${n.key}`)
        }
    }

    // ---- 装配（递归挂现有子目录 + 新建节点，同级按 D111 名称自然序） ----
    const assemble = (entity: string): PreviewNode => {
        const node = entity.startsWith('f:') ? folderNodeOf(entity.slice(2)) : newNodeOf(entity.slice(2))
        const folderId = entity.startsWith('f:') ? entity.slice(2) : '\u0000none'
        const childKeys = [
            ...store
                .listFolders()
                .filter(f => (f.parent_id ?? '') === folderId)
                .map(f => `f:${f.id}`),
            ...(childrenByEntity.get(entity) ?? []),
        ]
        node.children = childKeys.map(k => assemble(k)).sort(siblingOrder(childKeys))
        return node
    }
    const siblingOrder =
        (order: string[]) =>
        (a: PreviewNode, b: PreviewNode): number => {
            const byName = compareFolderNames(a, b)
            if (byName !== 0) return byName
            return order.indexOf(a.key) - order.indexOf(b.key)
        }

    const tree: PreviewNode[] = []
    const excludedNote: string[] = []
    if (library) {
        const excluded = new Set<string>()
        for (const f of store.listFolders()) {
            if (f.is_system_inbox === 1 || f.name === '私人收藏') excluded.add(f.id)
        }
        for (const f of store.listFolders()) {
            let cur: typeof f | undefined = f
            const seen = new Set<string>()
            while (cur?.parent_id && !seen.has(cur.parent_id)) {
                seen.add(cur.parent_id)
                if (excluded.has(cur.parent_id)) {
                    excluded.add(f.id)
                    break
                }
                cur = store.getFolder(cur.parent_id)
            }
        }
        for (const f of store.listFolders()) {
            if (!f.parent_id && !excluded.has(f.id)) tree.push(assemble(`f:${f.id}`))
        }
        // D115 修复：整库范围的拟新建顶级目录此前挂在 __root__ 占位下从未装配（树上不可见、
        // 无法改名/不建）——与现有顶级目录同级并入树根，按 D111 名称自然序排位（现有目录优先）
        for (const child of childrenByEntity.get('__root__') ?? []) {
            tree.push(assemble(child))
        }
        tree.sort((a, b) => compareFolderNames(a, b) || (a.kind === b.kind ? 0 : a.kind === 'new' ? 1 : -1))
        if (excluded.size > 0) excludedNote.push('excluded')
    } else {
        tree.push(assemble(`f:${plan.rootFolderId}`))
    }

    // ---- 目录范围的「目录外」落点组：顶级新建 + 复用的库内其他目录 ----
    const outside: PreviewNode[] = []
    if (!library) {
        for (const child of childrenByEntity.get('__outside__') ?? []) {
            const node = newNodeOf(child.slice(2))
            node.children = (childrenByEntity.get(child) ?? [])
                .map(k => assemble(k))
                .sort(siblingOrder(childrenByEntity.get(child) ?? []))
            outside.push(node)
        }
        for (const n of plan.folderNodes) {
            if (n.parentKey || !n.reuseId || build.subtree!.has(n.reuseId)) continue
            const node = folderNodeOf(n.reuseId)
            if (
                entities.get(`f:${n.reuseId}`) === node &&
                node.key &&
                !treeHas(tree, node.key) &&
                !outside.includes(node)
            ) {
                node.rejected = n.rejected === true
                node.children = (childrenByEntity.get(`f:${n.reuseId}`) ?? [])
                    .map(k => assemble(k))
                    .sort(siblingOrder(childrenByEntity.get(`f:${n.reuseId}`) ?? []))
                outside.push(node)
            }
        }
    }

    // ---- 资料库节点（§3.5：关转资料后归零，成员计回原目录） ----
    const convertsByCategory = new Map<string, number>()
    for (const it of store.organizeTaskItemsByDecision(task.id, [])) {
        const d = ctx.decision.get(it.id)
        if (it.plan_decision !== 'convert' || !d?.execute || !it.plan_category) continue
        convertsByCategory.set(it.plan_category, (convertsByCategory.get(it.plan_category) ?? 0) + 1)
    }
    const convertTotal = [...convertsByCategory.values()].reduce((a, b) => a + b, 0)
    const materials: PreviewNode = {
        key: 'materials',
        kind: 'materials',
        name: '资料库',
        path: '资料',
        outside: false,
        rejected: false,
        belowThreshold: false,
        now: 0,
        after: convertTotal,
        plannedIn: convertTotal,
        plannedOut: 0,
        children: [...convertsByCategory.entries()]
            .sort((a, b) => compareFolderNames({ name: a[0] }, { name: b[0] }))
            .map(([path, count]) => ({
                key: `c:${path}`,
                kind: 'category' as const,
                name: path.split('/').pop() ?? path,
                path: path.split('/').join(' / '),
                outside: false,
                rejected: false,
                belowThreshold: false,
                now: 0,
                after: count,
                plannedIn: count,
                plannedOut: 0,
                children: [],
            })),
    }

    // ---- 摘要：拟新建 / 复用口径与树渲染一致（并入算复用，被否决 / 不建不算） ----
    const alive = (key: string, seen = new Set<string>()): boolean => {
        if (seen.has(key)) return false
        seen.add(key)
        const n = nodeByKey.get(key)
        if (!n) return false
        if (n.rejected === true || ctx.rejectedKeys.has(key) || ctx.belowThreshold.has(key)) return false
        if (n.parentKey) return alive(n.parentKey, seen)
        return true
    }
    let newFolders = 0
    let reusedFolders = 0
    for (const n of plan.folderNodes) {
        if (n.reuseId) {
            if (n.rejected !== true && !ctx.rejectedKeys.has(n.key)) reusedFolders += 1
            continue
        }
        if (ctx.mergedInto.has(n.key)) {
            reusedFolders += 1
            continue
        }
        if (alive(n.key)) newFolders += 1
    }

    void excludedNote
    return {
        summary: {
            move: ctx.counts.move,
            convert: ctx.counts.convert,
            keep: ctx.counts.keep,
            newFolders,
            reusedFolders,
        },
        verdict: { ok: task.review_ok, wrong: task.review_wrong, pool: ctx.counts.pool },
        skipConverts: task.skip_convert === 1,
        tree,
        outside,
        materials,
    }

    function treeHas(nodes: PreviewNode[], key: string): boolean {
        return !!findInTree(nodes, key)
    }
    function findInTree(nodes: PreviewNode[], key: string): PreviewNode | undefined {
        for (const n of nodes) {
            if (n.key === key) return n
            const hit = findInTree(n.children, key)
            if (hit) return hit
        }
        return undefined
    }
}

// ==================== 节点明细 ====================

/**
 * 节点明细（§3.6）：view = in | keep | out（资料/分类节点只有 in = 将转入的条目）。
 * 同一条移动出现在目标「移入」与来源「移出」里——两侧是同一份评估数据。
 */
export function previewNodeItems(
    store: Store,
    task: OrganizeTaskRow,
    nodeKey: string,
    view: 'in' | 'keep' | 'out',
    limit = PREVIEW_NODE_PAGE,
    offset = 0,
): { items: PreviewItemRow[]; total: number } {
    const plan = readTaskPlan(task)
    if (!plan) throw new Error('preview_plan_missing')
    const ctx = buildReviewContext(store, task, plan)
    const nodeByKey = new Map(plan.folderNodes.map(n => [n.key, n]))
    const resolvedId = resolvedFolderIds(plan, ctx)
    const staleOf = itemStaleChecker(store)
    const items = store.organizeTaskItemsByDecision(task.id, [])

    const rowOf = (
        it: OrganizeTaskItemRow,
        action: PreviewItemRow['action'],
        toPath: string | null,
    ): PreviewItemRow => {
        const bm = store.getBookmark(it.bookmark_id)
        const d = ctx.decision.get(it.id)
        return {
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            title: bm?.title ?? it.title ?? '',
            host: bm ? hostOf(bm.url_canonical) : '',
            favicon_url: bm?.favicon_url ?? null,
            action,
            fromPath: bm ? relPathOf(store, bm.folder_id, '') : null,
            toPath,
            reason: d?.reason ?? it.plan_reason,
            verdict: it.verdict,
            stale: ctx.stale.get(it.id) ?? null,
        }
    }

    let rows: PreviewItemRow[] = []

    if (nodeKey === 'materials' || nodeKey.startsWith('c:')) {
        const category = nodeKey.startsWith('c:') ? nodeKey.slice(2) : null
        rows = items
            .filter(it => {
                if (it.plan_decision !== 'convert') return false
                if (category && it.plan_category !== category) return false
                return ctx.decision.get(it.id)?.execute === true
            })
            .map(it => rowOf(it, 'convert', `资料 / ${(it.plan_category ?? '').split('/').join(' / ')}`))
    } else if (nodeKey.startsWith('n:')) {
        const key = nodeKey.slice(2)
        if (!nodeByKey.has(key)) throw new Error('preview_node_not_found')
        const dropped = ctx.rejectedKeys.has(key) || ctx.belowThreshold.has(key)
        if (view === 'in') {
            rows = dropped
                ? []
                : items
                      .filter(
                          it =>
                              it.plan_decision === 'move' &&
                              it.plan_target_key === key &&
                              ctx.decision.get(it.id)?.execute === true,
                      )
                      .map(it => rowOf(it, 'in', plannedPathOf(store, plan, key)))
        } else if (view === 'keep' && dropped) {
            // 被否决 / 不建的节点：「保留」里是它的拟承接成员——将保留原位，带原因
            rows = items
                .filter(
                    it =>
                        it.plan_decision === 'move' &&
                        it.plan_target_key === key &&
                        ctx.decision.get(it.id)?.execute === false,
                )
                .map(it => rowOf(it, 'keep', null))
        }
    } else if (nodeKey.startsWith('f:')) {
        const folderId = nodeKey.slice(2)
        if (!store.getFolder(folderId)) throw new Error('preview_node_not_found')
        const keysHere = new Set<string>()
        for (const [key, id] of resolvedId) if (id === folderId) keysHere.add(key)
        const currentIn = (bm: BookmarkRow | undefined): boolean => bm?.folder_id === folderId
        if (view === 'in') {
            rows = items
                .filter(it => {
                    if (it.plan_decision !== 'move' || !keysHere.has(it.plan_target_key ?? '')) return false
                    return ctx.decision.get(it.id)?.execute === true
                })
                .map(it => rowOf(it, 'in', relPathOf(store, folderId, '')))
        } else if (view === 'out') {
            rows = items
                .filter(it => {
                    if (!ctx.decision.get(it.id)?.execute) return false
                    const bm = store.getBookmark(it.bookmark_id)
                    if (!currentIn(bm)) return false
                    if (it.plan_decision === 'convert') return true
                    if (it.plan_decision !== 'move') return false
                    return resolvedId.get(it.plan_target_key ?? '') !== folderId
                })
                .map(it =>
                    it.plan_decision === 'convert'
                        ? rowOf(it, 'convert', `资料 / ${(it.plan_category ?? '').split('/').join(' / ')}`)
                        : rowOf(it, 'out', outPathOf(store, plan, it.plan_target_key ?? '')),
                )
        } else {
            // 保留：本目录现有有效书签 − 有效移出；带任务判断的原因（含被否决 / 已变化），无任务判断的普通成员不带原因
            const outIds = new Set<string>()
            for (const it of items) {
                if (!ctx.decision.get(it.id)?.execute) continue
                if (it.plan_decision !== 'move' && it.plan_decision !== 'convert') continue
                if (currentIn(store.getBookmark(it.bookmark_id))) outIds.add(it.bookmark_id)
            }
            const live = store.listBookmarks({ folderId, limit: 'all' })
            rows = live
                .filter(bm => !outIds.has(bm.id))
                .map(bm => {
                    const it = store.getOrganizeTaskItemByBookmark(task.id, bm.id)
                    if (!it) {
                        return {
                            itemId: null,
                            bookmarkId: bm.id,
                            title: bm.title,
                            host: hostOf(bm.url_canonical),
                            favicon_url: bm.favicon_url,
                            action: 'keep' as const,
                            fromPath: null,
                            toPath: null,
                            reason: null,
                            verdict: null,
                            stale: null,
                        }
                    }
                    return rowOf(it, 'keep', null)
                })
        }
    } else {
        throw new Error('preview_node_not_found')
    }

    return { items: rows.slice(offset, offset + limit), total: rows.length }
}

/** 移出行的去向路径：目标已存在写真实路径，未创建写规划推算路径 */
function outPathOf(store: Store, plan: TaskPlan, key: string): string {
    const n = plan.folderNodes.find(x => x.key === key)
    if (!n) return key
    if (n.reuseId) return relPathOf(store, n.reuseId, '')
    return plannedPathOf(store, plan, key)
}

// ==================== 抽检 ====================

/** 随机抽检（§3.7/§4.1）：均匀随机、服务端固定种子洗牌；只含拟移动 / 拟转资料且尚未评估的条目 */
export function previewSample(
    store: Store,
    task: OrganizeTaskRow,
    limit = SPOT_CHECK_BATCH,
): { items: PreviewItemRow[]; pool: number } {
    const plan = readTaskPlan(task)
    if (!plan) throw new Error('preview_plan_missing')
    const ctx = buildReviewContext(store, task, plan)
    const items = store.organizeTaskItemsByDecision(task.id, [])
    const staleOf = itemStaleChecker(store)
    const seed = task.sample_seed ?? 0
    const pool: Array<{ it: OrganizeTaskItemRow; k: number }> = []
    for (const it of items) {
        if (it.plan_decision !== 'move' && it.plan_decision !== 'convert') continue
        if (it.verdict !== null) continue
        if (!ctx.decision.get(it.id)?.execute) continue
        if (staleOf(store.getBookmark(it.bookmark_id), it)) continue
        pool.push({ it, k: sampleKey(seed, it.id) })
    }
    pool.sort((a, b) => a.k - b.k || (a.it.id < b.it.id ? -1 : 1))
    const rows = pool
        .slice(0, Math.max(1, limit))
        .map(({ it }) =>
            it.plan_decision === 'convert'
                ? rowFor(store, ctx, it, 'convert', `资料 / ${(it.plan_category ?? '').split('/').join(' / ')}`)
                : rowFor(store, ctx, it, 'out', outPathOf(store, plan, it.plan_target_key ?? '')),
        )
    return { items: rows, pool: pool.length }
}

function rowFor(
    store: Store,
    ctx: ReviewContext,
    it: OrganizeTaskItemRow,
    action: PreviewItemRow['action'],
    toPath: string | null,
): PreviewItemRow {
    const bm = store.getBookmark(it.bookmark_id)
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        title: bm?.title ?? it.title ?? '',
        host: bm ? hostOf(bm.url_canonical) : '',
        favicon_url: bm?.favicon_url ?? null,
        action,
        fromPath: bm ? relPathOf(store, bm.folder_id, '') : null,
        toPath,
        reason: ctx.decision.get(it.id)?.reason ?? it.plan_reason,
        verdict: it.verdict,
        stale: null,
    }
}

// ==================== 就绪度 ====================

/** 就绪度（§3.4/§5.3）：预计可应用 N 条 · 预览期间已变化 M 条（应用时将跳过）；来源目录被删直接拦截 */
export function previewReadiness(
    store: Store,
    task: OrganizeTaskRow,
): { applicable: number; stale: Array<{ reason: string; count: number }>; rootMissing: boolean } {
    const plan = readTaskPlan(task)
    if (!plan) return { applicable: 0, stale: [], rootMissing: true }
    const ctx = buildReviewContext(store, task, plan)
    const byReason = new Map<string, number>()
    for (const reason of ctx.stale.values()) byReason.set(reason, (byReason.get(reason) ?? 0) + 1)
    return {
        applicable: ctx.applicable,
        stale: [...byReason.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
        rootMissing: plan.scope === 'folder' && !!plan.rootFolderId && !store.getFolder(plan.rootFolderId),
    }
}

// ==================== 应用前改写 ====================

export interface ApplyRewrite {
    /** 被评估否决 / 目录不建 / 关转资料 / 复算不建的条目：plan_decision 改写为 keep + 原因码 */
    rewrites: Array<{ itemId: string; reason: string }>
    /** 照方案执行的条数（0 = nothing_to_apply） */
    applicable: number
}

/**
 * 应用前改写（§5.1）：「应用」不带参数——按已落库的评估决定把不执行的条目改写为 keep，
 * 随后任务回 queued 走既有提交阶段（planPhase 无待规划条目直接返回）。已变化（stale）条目不改写，
 * 交给提交时的重查跳过；被否决条目的落点一并清空，提交阶段不再触碰目标目录。
 */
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

/** D230：所选重新归类的逐条建议清单。与预览树同一份有效方案，界面按条核对。 */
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
