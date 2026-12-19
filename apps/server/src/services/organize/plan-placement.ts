import { MIN_NEW_FOLDER_ITEMS_FRESH, MOVE_CONFIDENCE, MOVE_CONFIDENCE_FRESH, MAX_NEW_FOLDERS, MAX_NEW_FOLDERS_LIBRARY, MAX_NEW_TOP_FOLDERS, MAX_NEW_TOP_FOLDERS_FRESH, MIN_NEW_FOLDER_ITEMS, PlanError, type FolderNode, type RawVerdict, type PlanContext } from './plan-contract'
import { normalizeFolderName, PRIVATE_FOLDER_NAME } from '@mf/shared'
import { isCatchAllFolderName } from '../pipeline/purpose'
import { fail, keep, folderNameOf } from './plan-helpers'
import { judgeGrouping } from './plan-grouping'
import { matchExistingAnyFolder } from './plan-match'

export function placeBookmarks(ctx: PlanContext): void {
    const { store, usable, verdicts, plans, preferExistingDirs, library, pool, fallback, folderNodes, nodeByKey, taxonomyMeta } = ctx
    // ---------- ⑤ 书签分支落点：目标与当前是同一目录 ID 才算「已在合适位置」 ----------

    // D119 同义节点归并：模型把多个主题/子主题映射到同一目标时（复用同一现有目录 = reuseId 相同；
    // 或同父同名的新建），提交期 ensureNode 本来就会把它们落进同一个目录——规划必须先合并成同一个节点
    // （判定键与父子引用重写、成组门槛按归并后的真实总数复算），否则预览树呈现 N 个同名节点而应用只有
    // 1 个目录（违背「预览树 = 应用结果」），且成组门槛被同名碎片稀释（D95 失效：每组只数到 1–2 条）。
    {
        const groups = new Map<string, FolderNode>()
        const alias = new Map<string, string>()
        // 第一遍：一级节点归组（复用节点优先作代表——保留节点的 name/id 以真实目录为准）
        for (const n of [...folderNodes]
            .filter(x => !x.parentKey)
            .sort((a, b) => Number(Boolean(b.reuseId)) - Number(Boolean(a.reuseId)))) {
            const g = n.reuseId ? `r:${n.reuseId}` : `t:${n.placement ?? 'top'}:${n.parentId ?? ''}:${n.name}`
            const kept = groups.get(g)
            if (kept) alias.set(n.key, kept.key)
            else groups.set(g, n)
        }
        // 第二遍：二级节点先改指保留父，再按「保留父 + 名字」归组（同组必落同一目录）
        for (const n of folderNodes) {
            if (n.parentKey && alias.has(n.parentKey)) n.parentKey = alias.get(n.parentKey)!
        }
        for (const n of [...folderNodes]
            .filter(x => x.parentKey)
            .sort((a, b) => Number(Boolean(b.reuseId)) - Number(Boolean(a.reuseId)))) {
            const g = n.reuseId ? `r:${n.reuseId}` : `s:${n.parentKey}:${n.name}`
            const kept = groups.get(g)
            if (kept) alias.set(n.key, kept.key)
            else groups.set(g, n)
        }
        // 判定键重写（条目目标、落点推断都消费 verdicts 的 topicKey/subKey）
        for (const v of verdicts.values()) {
            if (alias.has(v.topicKey)) v.topicKey = alias.get(v.topicKey)!
            if (v.subKey && alias.has(v.subKey)) v.subKey = alias.get(v.subKey)!
        }
        // 被并节点移出集合；nodeByKey 只保留代表节点
        const keptKeys = new Set([...groups.values()].map(n => n.key))
        for (let i = folderNodes.length - 1; i >= 0; i--) {
            if (!keptKeys.has(folderNodes[i]!.key)) folderNodes.splice(i, 1)
        }
        nodeByKey.clear()
        for (const n of folderNodes) nodeByKey.set(n.key, n)
    }
    // ---------- D156 同义闸：AI 拟新建 → 命中既有同名目录则改复用（只拦 AI，不拦用户；fresh 模式不装，§1） ----------
    // D119 的同义归并只在**单次规划内**生效（同 reuseId / 同父同名），跨次生成之间没有记忆：
    // LLM 每轮都可能把「开发」写成「B 开发」「AI开发工具」这类同义新名字，池子因此单调膨胀。
    // 这里在归并之后、成组门槛之前，把「名称归一相等」的拟新建节点转为复用节点——
    // 命中依据是确定性判据（编号前缀/空白/大小写），语义相似不在此列（真实库回测证伪，D156 §2.0）。
    if (preferExistingDirs) {
        const existing = store.listFolders().filter(f => f.is_system_inbox !== 1)
        for (const node of folderNodes) {
            if (node.reuseId || node.key === 't:未归类' || isCatchAllFolderName(node.name)) continue
            // 目标父：top → 根级；under → 指定 parentId；inside → 来源目录（无法校验则不动）
            const targetParentId =
                node.placement === 'top' ? null : node.placement === 'under' ? (node.parentId ?? null) : undefined
            if (targetParentId === undefined) continue
            const want = normalizeFolderName(node.name)
            if (!want) continue
            const hits = existing.filter(
                f =>
                    (f.parent_id ?? null) === targetParentId &&
                    normalizeFolderName(f.name) === want &&
                    !(ctx.task.scope === 'selection' && isCatchAllFolderName(f.name)),
            )
            // 歧义（两个同名候选）不猜——宁可不复用也不误落
            if (hits.length !== 1) continue
            node.reuseId = hits[0]!.id
            node.id = hits[0]!.id
            node.name = hits[0]!.name
            delete node.placement
            delete node.parentId
            node.fallback = true
        }
    }
    // ---------- D156 同义闸结束 ----------
    if (!preferExistingDirs && ctx.task.scope !== 'selection') {
        // D120 全新分类：完全拿不准（unsure / 无主题）的条目归入唯一的「未归类」目录——
        // 不再散落旧目录（那会让新旧两套并存、顶级永远清不空）。应用后旧目录自然清空，壳目录一眼可见。
        // D121（第三次修正）：需要「未归类」兜底的 = 无判定 / unsure / 置信低于 fresh 阈值的条目。
        // 不能只看 use——本循环稍后会把低置信条目改写成 site，先检测后改写的顺序依赖这里一并判断置信。
        // 也不看 plans——主题循环已给 unsure 预置 keep 计划，plans.has 恒真会让节点永远建不出来。
        const hasUnclassified = usable.some(it => {
            const v = verdicts.get(it.bookmark_id)
            return !v || v.use === 'unsure' || v.confidence < MOVE_CONFIDENCE_FRESH
        })
        if (hasUnclassified && !nodeByKey.has('t:未归类')) {
            const node: FolderNode = {
                key: 't:未归类',
                name: '未归类',
                parentKey: null,
                reuseId: null,
                id: null,
                placement: library ? 'top' : 'inside',
                ...(library ? {} : {}),
            }
            folderNodes.push(node)
            nodeByKey.set(node.key, node)
        }
        for (const it of usable) {
            const v = verdicts.get(it.bookmark_id)
            // D120：fresh 模式下，有主题但置信不足（< MOVE_CONFIDENCE_FRESH）或完全拿不准的条目一律进「未归类」——
            // 保留原位会让旧目录清不空、新旧并存（用户拍板要脱离旧结构）。主题循环给 unsure 预置了 keep 计划，
            // 这里 plans.delete 让落点阶段按新判定重新分配。
            if (v && v.use !== 'unsure' && v.confidence >= MOVE_CONFIDENCE_FRESH) continue
            verdicts.set(it.bookmark_id, {
                use: 'site',
                topic: '未归类',
                subtopic: '',
                topicKey: 't:未归类',
                subKey: null,
                confidence: 1,
                reason: 'fresh_unclassified',
            })
            plans.delete(it.bookmark_id)
        }
    }

    const moveThreshold = preferExistingDirs ? MOVE_CONFIDENCE : MOVE_CONFIDENCE_FRESH
    const movableKeyOf = (v: RawVerdict): string | null => {
        if (v.use === 'unsure' || !(v.confidence >= moveThreshold)) return null
        const key = v.subKey && nodeByKey.has(v.subKey) ? v.subKey : v.topicKey
        return nodeByKey.has(key) ? key : null
    }
    /** 各节点本轮真正会搬进去的条数（已在目标目录里的不算） */
    const inflowOf = (): Map<string, number> => {
        const inflow = new Map<string, number>()
        for (const it of usable) {
            if (plans.has(it.bookmark_id)) continue
            const v = verdicts.get(it.bookmark_id)
            const key = v ? movableKeyOf(v) : null
            if (!key) continue
            const node = nodeByKey.get(key)!
            const bm = store.getBookmark(it.bookmark_id)
            if (node.id && bm && bm.folder_id === node.id) continue // 已在目标目录里，不算「搬进去」
            inflow.set(key, (inflow.get(key) ?? 0) + 1)
        }
        return inflow
    }
    const dropNode = (key: string): void => {
        const node = nodeByKey.get(key)
        if (!node) return
        nodeByKey.delete(key)
        folderNodes.splice(folderNodes.indexOf(node), 1)
    }
    const newCount = (): number => folderNodes.filter(n => !n.reuseId).length

    /**
     * D95 成组门槛：新目录直接承接的条数不足 MIN_NEW_FOLDER_ITEMS 就不建（复用现有目录不受限）。
     * 在用途与资料判定之后统计，才是「真的会搬进去」的条数。
     *  - 二级新目录不足 → 撤销，条目回流一级主题；
     *  - 一级新目录直接承接不足：没有保住的新子目录 → 不建，条目保留原位；只保住一个 → 连它一起撤销
     *    （空壳归组目录里套一个子目录，同样是三条书签占两层）；保住两个及以上 → 保留（成组的归组目录）。
     */
    const inflow = inflowOf()
    /** 新建节点退为复用现有目录（D95 / D110）：退路可用则节点转为复用并返回 true；复用现有目录不受成组门槛限制 */
    const retireToFallback = (node: FolderNode, fbId: string | null | undefined): boolean => {
        if (!fbId || !pool.has(fbId) || !store.getFolder(fbId)) return false
        node.reuseId = fbId
        node.id = fbId
        node.name = folderNameOf(store, fbId)
        delete node.placement
        delete node.parentId
        node.fallback = true
        return true
    }
    // D95 成组门槛判定收口到 judgeGrouping（整理预览的复算共用同一内核，处置按模式分级——不是两份拷贝）
    const { tooFew } = judgeGrouping(
        folderNodes,
        nodeByKey,
        inflow,
        'plan',
        node =>
            // 与来源目录无关的主题不留在原地：同类太少不值得建目录时，归入模型指定的最接近大类（转为复用节点，不受门槛限制）。
            // 属于来源目录主题的子方向（inside）本来就属于这里，同类太少就保留原位；整库范围没有 inside，新建节点一律可退到大类。
            // D120：「未归类」是全新分类的兜底 catch-all，条数天然可多可少——豁免成组门槛（否则 2 条就被 D95 撤销，
            // 拿不准的条目重新散落回旧目录，违背 fresh 的本意）
            node.key === 't:未归类'
                ? true
                : retireToFallback(node, node.placement === 'inside' ? null : fallback.get(node.key)),
        // D125：10 条门槛只在「大类编排真的生效」时启用；大类 pass 不可用 → 回退旧语义（3），
        // 与「回退原始主题」同一降级路径——能力不可用时不让整理结果凭空变差。
        { minItems: !preferExistingDirs && taxonomyMeta ? MIN_NEW_FOLDER_ITEMS_FRESH : MIN_NEW_FOLDER_ITEMS },
    )
    // D94：一次整理不能在根级铺出一排新目录——成组之后拟新建的顶级主题按承接数降序只保留前 N 个，其余条目保留原位并说明
    // D120：顶级数量闸按语境分级（见 MAX_NEW_TOP_FOLDERS_FRESH 注释）
    const topCap = preferExistingDirs ? MAX_NEW_TOP_FOLDERS : MAX_NEW_TOP_FOLDERS_FRESH
    const cappedTop = new Set(
        folderNodes
            .filter(n => n.parentKey === null && !n.reuseId && n.placement === 'top')
            .map(n => n.key)
            .sort((a, b) => (inflow.get(b) ?? 0) - (inflow.get(a) ?? 0))
            .slice(topCap),
    )
    for (const key of cappedTop) dropNode(key)
    // D110：上限按范围分级——整库来源是全库，条目数是一个目录的几十倍
    const folderCap = library ? MAX_NEW_FOLDERS_LIBRARY : MAX_NEW_FOLDERS
    const tooMany = new Set<string>()
    if (newCount() > folderCap) {
        // 先做一次受限粗化：放弃新建的二级目录，条目归到所属一级主题
        for (const n of folderNodes.filter(x => x.parentKey !== null && !x.reuseId)) dropNode(n.key)
        if (newCount() > folderCap) {
            if (!library) {
                throw new PlanError(
                    'too_many_folders',
                    `目录方案过细：拟新建 ${newCount()} 个目录，超过单次上限 ${MAX_NEW_FOLDERS}，尚未应用任何调整。`,
                )
            }
            // 整库整理跑一趟要几十分钟，不能因为方案超上限就整次失败、零变更——保留承接最多的目录；
            // 超出的主题退归模型指定的现有大类，没有大类可退的保留原位并说明
            for (const n of folderNodes
                .filter(x => x.parentKey === null && !x.reuseId)
                .sort((a, b) => (inflow.get(b.key) ?? 0) - (inflow.get(a.key) ?? 0))
                .slice(folderCap)) {
                if (!retireToFallback(n, fallback.get(n.key))) {
                    dropNode(n.key)
                    tooMany.add(n.key)
                }
            }
        }
    }

    for (const it of usable) {
        if (plans.has(it.bookmark_id)) continue
        const v = verdicts.get(it.bookmark_id)
        if (!v) {
            plans.set(it.bookmark_id, fail(it, 'model_output_incomplete', 1))
            continue
        }
        if (v.use === 'unsure' || !(v.confidence >= moveThreshold)) {
            plans.set(it.bookmark_id, keep(it, 'insufficient_evidence'))
            continue
        }
        const key = v.subKey && nodeByKey.has(v.subKey) ? v.subKey : v.topicKey
        const node = nodeByKey.get(key) ?? nodeByKey.get(v.topicKey)
        if (!node) {
            // 一级主题本身没有节点：如实给出原因——新建目录数量到上限（顶级 / 整库），或同类太少不值得单独建目录
            plans.set(
                it.bookmark_id,
                keep(
                    it,
                    cappedTop.has(v.topicKey)
                        ? 'new_roots_capped'
                        : tooFew.has(v.topicKey)
                          ? 'too_few_to_group'
                          : tooMany.has(v.topicKey)
                            ? 'new_folders_capped'
                            : 'insufficient_evidence',
                ),
            )
            continue
        }
        const bm = store.getBookmark(it.bookmark_id)!
        if (node.id && bm.folder_id === node.id) {
            plans.set(it.bookmark_id, keep(it, 'already_placed'))
            continue
        }
        plans.set(it.bookmark_id, {
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            decision: 'move',
            targetKey: node.key,
            category: null,
            materialType: null,
            reason: node.fallback ? 'fallback_category' : v.reason || 'topic_match',
            retryable: 0,
            kind: 'bookmark',
            evidenceRef: null,
        })
    }

    // D230：所选重新归类经常只有一两条。同类不够新建目录时，优先归入库内唯一同名的现有目录，
    // 避免单条操作总是「保留原位」。歧义不猜。
    if (ctx.task.scope === 'selection') {
        const folders = store.listFolders().filter(f => f.is_system_inbox !== 1 && f.name !== PRIVATE_FOLDER_NAME)
        const uniqueByName = (name: string): string | null => {
            const want = normalizeFolderName(name)
            if (!want || isCatchAllFolderName(name)) return null
            const hits = folders.filter(f => normalizeFolderName(f.name) === want && !isCatchAllFolderName(f.name))
            if (hits.length === 1) return hits[0]!.id
            if (hits.length > 1) return null
            return matchExistingAnyFolder(name, folders)
        }
        const reuseExisting = (it: (typeof usable)[number], folderId: string, reason: string): void => {
            const bm = store.getBookmark(it.bookmark_id)
            if (!bm) return
            if (bm.folder_id === folderId) {
                plans.set(it.bookmark_id, keep(it, 'already_placed'))
                return
            }
            const key = `e:${folderId}`
            if (!nodeByKey.has(key)) {
                const node: FolderNode = {
                    key,
                    name: folderNameOf(store, folderId),
                    parentKey: null,
                    reuseId: folderId,
                    id: folderId,
                }
                folderNodes.push(node)
                nodeByKey.set(key, node)
            }
            plans.set(it.bookmark_id, {
                itemId: it.id,
                bookmarkId: it.bookmark_id,
                decision: 'move',
                targetKey: key,
                category: null,
                materialType: null,
                reason,
                retryable: 0,
                kind: 'bookmark',
                evidenceRef: null,
            })
        }
        for (const it of usable) {
            const plan = plans.get(it.bookmark_id)
            if (!plan || plan.decision !== 'keep' || plan.reason !== 'too_few_to_group') continue
            const v = verdicts.get(it.bookmark_id)
            if (!v) continue
            const folderId = uniqueByName(v.subtopic) ?? uniqueByName(v.topic)
            if (!folderId) continue
            reuseExisting(it, folderId, 'fallback_category')
        }
        // D232：重新归类不得把书签建议进「未归类」这类兜底目录。有具体现有目录就改过去，否则留在原处。
        for (const it of usable) {
            const plan = plans.get(it.bookmark_id)
            if (!plan || plan.decision !== 'move' || !plan.targetKey) continue
            const node = nodeByKey.get(plan.targetKey)
            const targetName = node?.reuseId ? folderNameOf(store, node.reuseId) : (node?.name ?? '')
            if (plan.targetKey !== 't:未归类' && !isCatchAllFolderName(targetName)) continue
            const v = verdicts.get(it.bookmark_id)
            const folderId = v ? (uniqueByName(v.subtopic) ?? uniqueByName(v.topic)) : null
            if (folderId) reuseExisting(it, folderId, 'fallback_category')
            else plans.set(it.bookmark_id, keep(it, 'reclassify_unsure'))
        }
    }
}
