import { type OrganizeTaskItemRow, type OrganizeTaskRow } from '../../db/store'
import { ORGANIZE_CATEGORY_COUNT_MAX, PlanError, type ItemPlan, type PlanOutcome, type PlanHost, type PlanContext } from './plan-contract'
import { isUnrootedOrganizeScope } from './organize-scope'
import { fail } from './plan-helpers'
import { clampCategoryCount, readFixedTaxonomy } from './plan-taxonomy'
import { discoverTopics, consolidateTopics, orchestrateTaxonomy } from './plan-topics'
import { mapFolders } from './plan-mapping'
import { judgeMaterials } from './plan-materials'
import { placeBookmarks } from './plan-placement'

// ==================== AI 规划 ====================

export async function planWithAi(
    host: PlanHost,
    task: OrganizeTaskRow,
    items: OrganizeTaskItemRow[],
    /** D120 已有目录优先（prefs organize_prefer_existing_dirs，默认关）：开 = 与现有目录映射/复用（旧行为）；关 = 全新分类 */
    preferExistingDirs = true,
): Promise<PlanOutcome> {
    const { store } = host
    // D232：所选重新归类是改几条放错的书签，不是整库重建。一律对照已有目录，不跑大类编排。
    const preferExisting = task.scope === 'selection' ? true : preferExistingDirs
    // D110 / D229：整库与所选范围没有来源目录——落点由模型指定建在哪个现有目录之下或顶级
    const unrooted = isUnrootedOrganizeScope(task.scope)
    const library = task.scope === 'library'
    const root = unrooted ? null : store.getFolder(task.folder_id)
    if (!unrooted && !root)
        throw new PlanError('root_folder_missing', '被整理的目录已被删除，任务已停止，未应用剩余调整。')
    const scopeName = task.scope === 'selection' ? '所选书签' : library ? '整个书签库' : `目录「${root!.name}」`
    // D125：大类数量 = 任务列 > pref > 默认；整库 fresh 模式优先复用已应用骨架（求稳）
    const categoryCount = clampCategoryCount(task.category_count || store.getPref('organize_category_count'))
    const fixedTaxonomy = library && !preferExisting ? readFixedTaxonomy(store) : null
    const userRules = store.getOrganizeRules()
    const plans = new Map<string, ItemPlan>()
    const usable: OrganizeTaskItemRow[] = []
    for (const it of items) {
        if (store.getBookmark(it.bookmark_id)) usable.push(it)
        else plans.set(it.bookmark_id, fail(it, 'bookmark_unavailable', 0))
    }
    const ctx: PlanContext = {
        host,
        task,
        store,
        library: unrooted,
        root,
        scopeName,
        preferExistingDirs: preferExisting,
        categoryCount,
        fixedTaxonomy,
        userRules,
        usable,
        plans,
        verdicts: new Map(),
        modelTag: host.modelName(),
        isolationBudget: { calls: 0 },
        tree: new Map(),
        taxonomyMeta: null,
        pool: new Map(),
        fallback: new Map(),
        folderNodes: [],
        nodeByKey: new Map(),
        categories: [],
    }
    // ① 主题发现 → ② 合并同义 → ②.5 大类编排 → ③ 目录映射 → ④ 内容资料 → ⑤ 书签落点
    await discoverTopics(ctx)
    await consolidateTopics(ctx)
    await orchestrateTaxonomy(ctx)
    await mapFolders(ctx)
    await judgeMaterials(ctx)
    placeBookmarks(ctx)

    // 每条输入都必须有判断：未覆盖的条目按失败收尾（提交阶段据此终结，不留永久 remaining）
    const itemsOut: ItemPlan[] = []
    for (const it of items) {
        itemsOut.push(plans.get(it.bookmark_id) ?? fail(it, 'not_planned', 1))
    }
    return {
        plan: {
            version: 1,
            scope: task.scope,
            rootFolderId: unrooted ? '' : root!.id,
            folderNodes: ctx.folderNodes,
            categories: ctx.categories,
            topics: [...ctx.tree.keys()].slice(0, ORGANIZE_CATEGORY_COUNT_MAX),
            ...(ctx.taxonomyMeta ? { taxonomy: ctx.taxonomyMeta } : {}),
        },
        items: itemsOut,
    }
}
