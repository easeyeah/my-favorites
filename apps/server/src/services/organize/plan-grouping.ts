import { MIN_NEW_FOLDER_ITEMS, type FolderNode } from './plan-contract'

/**
 * D95 成组门槛判定内核（整理预览 v24：规划与复算共用同一份规则，处置按模式分级——不是两份拷贝）。
 *
 * 输入节点图与各节点「真的会搬进去」的承接数，输出不足门槛而撤销的节点集合；folderNodes / nodeByKey / inflow
 * 会被就地修改（撤销 = 从结构中移除；plan 模式依赖这一点，review 模式请传浅拷贝）。两种模式：
 *  - plan（规划期）：与既有行为逐一等价——不足门槛的二级先撤销并把承接数回流一级；一级不足时只保住一个
 *    子目录就连子目录一起合并；仍不足的一级先交给 onTopBelowThreshold 退归现有大类（D95/D110 retireToFallback），
 *    退不成才撤销（too_few_to_group）。被撤销节点的成员由规划末段的落点循环改挂存活节点，不进 tooFew。
 *  - review（预览复算）：只收缩、不改道——撤销节点的成员一律保留原位（too_few_after_review），
 *    不回流、不退归、不合并空壳；一级仍有 ≥1 个存活子目录就作为归组目录保留（树呈现什么就建什么）。
 * 上限闸（顶级数量闸 / 新建总数 / 资料分类上限）不在这里——它们只在规划期、本判定之后跑；
 * 复算只减不增，天然不会超限。
 */
export interface GroupingOutcome {
    /** 不足门槛而撤销、成员保留原位的节点 key（plan 模式只含一级；二级在 plan 模式被改挂父节点） */
    tooFew: Set<string>
    /** 终态承接数：plan 模式含二级回流与子目录合并；review 模式不回流 */
    inflow: Map<string, number>
}

export function judgeGrouping(
    folderNodes: FolderNode[],
    nodeByKey: Map<string, FolderNode>,
    inflow: Map<string, number>,
    mode: 'plan' | 'review',
    onTopBelowThreshold?: (node: FolderNode) => boolean,
    opts: { minItems?: number } = {},
): GroupingOutcome {
    // D125：成组门槛按模式分级——fresh（全新分类/大类体系）10 条，prefer-existing 沿用 3。
    // 计划与预览复算必须传同一个值（计划落 plan.taxonomy.minItems），否则「预览树 ≠ 应用结果」。
    const minItems = opts.minItems ?? MIN_NEW_FOLDER_ITEMS
    const dropNode = (key: string): void => {
        const node = nodeByKey.get(key)
        if (!node) return
        nodeByKey.delete(key)
        folderNodes.splice(folderNodes.indexOf(node), 1)
    }
    const tooFew = new Set<string>()
    if (mode === 'review') {
        for (const [key, node] of [...nodeByKey]) {
            if (node.parentKey === null || node.reuseId) continue
            if ((inflow.get(key) ?? 0) >= minItems) continue
            dropNode(key)
            tooFew.add(key)
        }
        for (const [key, node] of [...nodeByKey]) {
            if (node.parentKey !== null || node.reuseId) continue
            const own = inflow.get(key) ?? 0
            const subs = folderNodes.filter(n => n.parentKey === key && !n.reuseId)
            if (own >= minItems || subs.length >= 1) continue
            dropNode(key)
            tooFew.add(key)
        }
        return { tooFew, inflow }
    }
    for (const [key, node] of [...nodeByKey]) {
        if (node.parentKey === null || node.reuseId) continue
        if ((inflow.get(key) ?? 0) >= minItems) continue
        inflow.set(node.parentKey!, (inflow.get(node.parentKey!) ?? 0) + (inflow.get(key) ?? 0))
        dropNode(key)
    }
    for (const [key, node] of [...nodeByKey]) {
        if (node.parentKey !== null || node.reuseId) continue
        const own = inflow.get(key) ?? 0
        const subs = folderNodes.filter(n => n.parentKey === key && !n.reuseId)
        if (own >= minItems || subs.length >= 2) continue
        if (subs.length === 1) {
            inflow.set(key, own + (inflow.get(subs[0]!.key) ?? 0))
            dropNode(subs[0]!.key)
            continue
        }
        if (onTopBelowThreshold?.(node)) continue
        dropNode(key)
        tooFew.add(key)
    }
    return { tooFew, inflow }
}
