import {  canonicalizeUrl, AUTO_MOVE_CONFIDENCE, classifyByRules, matchCategoryFolderGlobally, matchFolderByCodePrefix, rulePathOf } from '@mf/shared'
import { type OrganizeTaskItemRow, type OrganizeTaskRow } from '../../db/store'
import { isUnrootedOrganizeScope } from './organize-scope'
import { type FolderNode, type ItemPlan, type PlanOutcome, type PlanHost } from './plan-contract'
import { fail, keep } from './plan-helpers'

// ==================== 规则降级（未配置模型） ====================

/**
 * 无模型：只把域名规则命中、且「库内恰有一个同名目录」的条目归到该目录（按稳定 ID）。
 * D94：目标是库内任意目录——同名目录优先取来源目录内的那个，来源内没有时取全库唯一的那个，仍歧义则保留。
 * 不凭固定域名映射造一棵号称智能的新树，也不做任何资料转换；其余保留并说明规则未命中。
 * D110：整库范围没有「来源目录内」这一层——直接看全库是否唯一。
 */
export function planRuleOnly(host: Pick<PlanHost, 'store' | 'protoClassify'>, task: OrganizeTaskRow, items: OrganizeTaskItemRow[]): PlanOutcome {
    const { store } = host
    const library = isUnrootedOrganizeScope(task.scope)
    const subtree = new Set(library ? [] : store.folderSubtreeIds(task.folder_id))
    const insideRows: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }> = []
    const everywhereRows: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }> = []
    const protectedIds = new Set(store.protectedFolderIds())
    for (const f of store.listFolders()) {
        if (protectedIds.has(f.id)) continue
        everywhereRows.push(f)
        if (subtree.has(f.id)) insideRows.push(f)
    }
    const nodes = new Map<string, FolderNode>()
    const out: ItemPlan[] = []
    for (const it of items) {
        const bm = store.getBookmark(it.bookmark_id)
        if (!bm) {
            out.push(fail(it, 'bookmark_unavailable', 0))
            continue
        }
        const parsed = canonicalizeUrl(bm.url_canonical)
        const rule = parsed ? classifyByRules(parsed.registrableDomain, bm.title) : null
        if (!rule || rule.confidence < AUTO_MOVE_CONFIDENCE) {
            // D97 二阶段：规则未命中 → 原型 margin 直出（负例降级在 classify 内），否则保持原位
            const verdict = host.protoClassify?.(it.bookmark_id)
            if (verdict?.direct && verdict.top[0] && !protectedIds.has(verdict.top[0].folderId) && bm.folder_id !== verdict.top[0].folderId) {
                const targetId = verdict.top[0].folderId
                const key = `e:${targetId}`
                if (!nodes.has(key)) {
                    nodes.set(key, { key, name: verdict.top[0].name, parentKey: null, reuseId: targetId, id: targetId })
                }
                out.push({
                    itemId: it.id,
                    bookmarkId: it.bookmark_id,
                    decision: 'move',
                    targetKey: key,
                    category: null,
                    materialType: null,
                    reason: 'proto_margin',
                    retryable: 0,
                    kind: 'bookmark',
                    evidenceRef: null,
                })
                continue
            }
            out.push(keep(it, verdict?.warning ? 'proto_rejected_memory' : 'rule_unmatched'))
            continue
        }
        // D99：统一复用梯子——精确名（子树内优先于全库，多命中=歧义保留不猜）→
        // 编号前缀归一化唯一匹配（子树内任意深度优先，其次全库顶级，与 pipeline 全库口径一致）。
        // D155：规则带「站点类型」时按层级路径解析（「开发/技术社区」→ 有则落子目录，无则退领域「开发」），
        // 只复用现有目录，绝不新建（无模型降级模式语义不变）。
        let targetId: string | null = null
        let ambiguous = false
        const ruleSegments = rulePathOf(rule)
        if (ruleSegments.length > 1) {
            const inHit = matchCategoryFolderGlobally(insideRows, ruleSegments.join('/'))
            const allHit = inHit ? undefined : matchCategoryFolderGlobally(everywhereRows, ruleSegments.join('/'))
            const inDomain = inHit ? undefined : matchCategoryFolderGlobally(insideRows, ruleSegments[0]!)
            const allDomain = inHit || allHit || inDomain ? undefined : matchCategoryFolderGlobally(everywhereRows, ruleSegments[0]!)
            targetId = (inHit ?? allHit ?? inDomain ?? allDomain)?.id ?? null
        } else {
            const inExact = insideRows.filter(f => f.name === rule.category)
            const allExact = everywhereRows.filter(f => f.name === rule.category)
            if (inExact.length > 1 || (inExact.length === 0 && allExact.length > 1)) {
                ambiguous = true
            } else if (inExact.length === 1) {
                targetId = inExact[0]!.id
            } else if (allExact.length === 1) {
                targetId = allExact[0]!.id
            } else {
                targetId =
                    matchFolderByCodePrefix(insideRows, rule.category)?.id ??
                    matchFolderByCodePrefix(
                        everywhereRows.filter(f => f.parent_id === null),
                        rule.category,
                    )?.id ??
                    null
            }
        }
        if (ambiguous) {
            out.push(keep(it, 'ambiguous_target'))
            continue
        }
        if (targetId === null) {
            out.push(keep(it, 'rule_target_not_found'))
            continue
        }
        if (bm.folder_id === targetId) {
            out.push(keep(it, 'already_placed'))
            continue
        }
        const key = `e:${targetId}`
        if (!nodes.has(key)) {
            // 展示名取真实落点目录名（层级时 leaf 名，如「技术社区」）
            nodes.set(key, {
                key,
                name: store.getFolder(targetId)?.name ?? rule.category,
                parentKey: null,
                reuseId: targetId,
                id: targetId,
            })
        }
        out.push({
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            decision: 'move',
            targetKey: key,
            category: null,
            materialType: null,
            reason: 'domain_rule',
            retryable: 0,
            kind: 'bookmark',
            evidenceRef: null,
        })
    }
    return {
        plan: {
            version: 1,
            scope: task.scope,
            rootFolderId: library ? '' : task.folder_id,
            folderNodes: [...nodes.values()],
            categories: [],
            topics: [],
        },
        items: out,
    }
}
