import { supportsPurpose } from '../pipeline/purpose-match'
import { isCatchAllFolderName } from '../pipeline/purpose'
import { PRIVATE_FOLDER_NAME, stripFolderCodePrefix } from '@mf/shared'
import { MAX_MAPPING_FOLDERS, MIN_NEW_FOLDER_ITEMS, PLAN_MAP_TIMEOUT_MS, PlanError, type FolderNode, type PlanContext } from './plan-contract'
import { nameTokens, relPathOf, folderNameOf } from './plan-helpers'
import { mapSystem, libraryMapSystem } from './plan-prompts'
import { matchExistingChildFolder, matchExistingTopFolder } from './plan-match'

export async function mapFolders(ctx: PlanContext): Promise<void> {
    const { host, store, task, library, root, preferExistingDirs, tree } = ctx
    // ---------- ③ 与旧目录做语义映射：按稳定 ID 复用库内任意目录，或新建（D94：与来源无关的新建顶级目录；D110：整库范围建在现有目录之下或顶级） ----------
    await host.checkpoint()
    host.note('正在对照库内现有目录，决定复用还是新建')
    const subtree = new Set(library ? [] : store.folderSubtreeIds(task.folder_id))
    const samples = store.folderSampleTitles(3)
    // 候选 = 库内全部普通目录；系统收纳盒、「私人收藏」（敏感内容专用目录）及其后代不可作为落点
    const excluded = new Set<string>()
    for (const f of store.listFolders()) {
        if (f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) {
            for (const sid of store.folderSubtreeIds(f.id)) excluded.add(sid)
        }
    }
    const pool = ctx.pool
    for (const f of store.listFolders()) {
        if (excluded.has(f.id)) continue
        const aiCreated = f.source === 'ai_created'
        const count = store.listBookmarks({ folderId: f.id, limit: 1000 }).length
        // D95：来源目录里之前自动整理建的、不足成组门槛的小目录，正是过细整理的产物，里面的书签本次会被重新归位——
        // 不作为复用候选。否则模型（或同名兜底）一旦选中它，里面的书签就被判成「已在合适位置」，放错的结果原样保留
        // （整库范围没有「来源目录里」这层限制：全库的这类小目录同样不是复用候选）
        if (aiCreated && (library || subtree.has(f.id)) && count < MIN_NEW_FOLDER_ITEMS) continue
        // D232：所选重新归类只对照具体目录，兜底目录不进候选
        if (task.scope === 'selection' && isCatchAllFolderName(f.name)) continue
        pool.set(f.id, {
            name: f.name,
            count,
            // 候选是全库目录，路径一律从顶级写起（「工作 / 开发 / 前端」），模型才分得清内外
            path: relPathOf(store, f.id, ''),
            samples: samples.get(f.id) ?? [],
            top: !f.parent_id,
            inSource: subtree.has(f.id),
            // D95：之前的自动整理建的目录——可能是放错的结果，要让模型知道别盲目复用
            aiCreated,
        })
    }
    const sourceSamples = library ? [] : (samples.get(root!.id) ?? [])
    const toMap: Array<{ key: string; name: string; count: number; samples: string[] }> = []
    for (const [name, agg] of tree) {
        toMap.push({ key: `t:${name}`, name, count: agg.count, samples: agg.samples })
        for (const [sname, s] of agg.subs) {
            toMap.push({ key: `s:${name}/${sname}`, name: sname, count: s.count, samples: s.samples })
        }
    }
    const reuse = new Map<string, string | null>()
    /** D128：精确复用的顶级大类——允许在其下补建缺失子目录（仍不改旧子目录） */
    const reusedCategoryKeys = new Set<string>()
    /** 一级主题不复用现有目录时建在哪里 */
    const placement = new Map<string, 'inside' | 'top' | 'under'>()
    /** D110：place = under 时，新目录建在这个现有目录之下 */
    const underParent = new Map<string, string>()
    /** D95：一级新建节点的退路——同类太少不值得建目录时，改为归入的这个现有大类（不建目录，书签直接放进去） */
    const fallback = ctx.fallback
    if (toMap.length > 0 && !preferExistingDirs) {
        // D120 全新分类（已有目录优先=关，默认）：不与现有目录做映射/复用——按内容归纳的主题树本身就是新结构。
        // 整库范围一级主题建顶级；目录范围建在来源目录之下（整理「此目录」的 containment 语义不变）。
        for (const node of toMap) {
            reuse.set(node.key, null)
            if (node.key.startsWith('t:')) {
                placement.set(node.key, library ? 'top' : 'inside')
                fallback.set(node.key, null)
            }
        }
        // D121 同名折叠（全新分类）：主题名与目标位置上的现有目录同名 = 同一个目录
        // （提交期 ensureNode 本来就会同父同名复用），规划期直接转为复用节点——预览树与真实结果一致。
        // 只折「目标位置」上的同名：整库 = 顶级；目录范围 = 来源目录的直接子目录。子主题仅当父已复用时折叠。
        for (const node of toMap) {
            if (!node.key.startsWith('t:')) continue
            const name = node.key.slice(2)
            const hit = library
                ? store.listFolders().find(f => !f.parent_id && f.is_system_inbox !== 1 && f.name === name)
                : store.listFolders().find(f => f.parent_id === root!.id && f.name === name)
            if (hit) reuse.set(node.key, hit.id)
        }
        // D128：全新分类的「精确复用」——顶级大类名与现有顶级目录精确同名/编号前缀/唯一包含时才复用；
        // 不做语义映射（那是已有目录优先模式），避免把旧结构整体拉回来。
        if (library) {
            const folders = store.listFolders()
            for (const [name] of tree) {
                const key = `t:${name}`
                if (reuse.get(key)) continue
                const hit = matchExistingTopFolder(name, folders)
                if (hit) {
                    reuse.set(key, hit)
                    reusedCategoryKeys.add(key)
                }
            }
        }
        for (const [skey, rid] of [...reuse.entries()]) {
            if (!skey.startsWith('t:') || !rid) continue
            for (const node of toMap) {
                if (!node.key.startsWith('s:')) continue
                const subName = node.key.slice(2).split('/').pop() ?? ''
                const child = matchExistingChildFolder(subName, rid, store.listFolders())
                if (child) reuse.set(node.key, child)
            }
        }
    } else if (toMap.length > 0) {
        // 顶级目录与来源子树优先进入提示词（跨根复用的前提是模型看得到其他根），其后按书签数降序
        // 顶级目录与来源子树优先进入提示词（跨根复用的前提是模型看得到其他根），其后按书签数降序
        const rank = (f: { top: boolean; inSource: boolean; count: number }): number[] => [
            f.inSource ? 1 : 0,
            f.top ? 1 : 0,
            f.count,
        ]
        const foldersForPrompt = [...pool]
            .sort((a, b) => {
                const ra = rank(a[1])
                const rb = rank(b[1])
                return rb[0]! - ra[0]! || rb[1]! - ra[1]! || rb[2]! - ra[2]!
            })
            .slice(0, MAX_MAPPING_FOLDERS)
            .map(([id, f]) => ({ id, path: f.path, samples: f.samples, ...(f.aiCreated ? { aiCreated: true } : {}) }))
        let mapped: Map<
            string,
            { reuseId?: string | null; place?: string; parentId?: string | null; fallbackId?: string | null }
        >
        try {
            type MappedNode = {
                key?: string
                reuseId?: string | null
                place?: string
                parentId?: string | null
                fallbackId?: string | null
            }
            const out = await host.callJson<{ nodes?: MappedNode[] }>(
                library
                    ? [
                          { role: 'system', content: libraryMapSystem() },
                          { role: 'user', content: JSON.stringify({ nodes: toMap, folders: foldersForPrompt }) },
                      ]
                    : [
                          { role: 'system', content: mapSystem(root!.name, sourceSamples) },
                          {
                              role: 'user',
                              content: JSON.stringify({ source: root!.name, nodes: toMap, folders: foldersForPrompt }),
                          },
                      ],
                PLAN_MAP_TIMEOUT_MS,
            )
            mapped = new Map((out?.nodes ?? []).map(n => [String(n?.key ?? ''), n ?? {}]))
        } catch (err) {
            // 规划是本次整理的前提：模型无响应时明确失败，不静默退化成「全建新目录」再宣称整理成功。
            // D118（D102⑤）：把底层原因带进任务 error——「无响应」「超时」「限流」的下一步动作不同
            const detail = err instanceof Error ? err.message.slice(0, 160) : '未知错误'
            throw new PlanError('plan_mapping_failed', `目录方案规划失败（${detail}），尚未应用任何调整。可稍后重试。`)
        }
        const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, '')
        const byNorm = new Map<string, string[]>()
        const byPrefix = new Map<string, string[]>()
        for (const [id, f] of pool) {
            byNorm.set(norm(f.name), [...(byNorm.get(norm(f.name)) ?? []), id])
            // D99：编号前缀归一化池（「B1 工具」剥成「工具」）——同名兜底的第二层，唯一才命中
            const pk = stripFolderCodePrefix(f.name)
            byPrefix.set(pk, [...(byPrefix.get(pk) ?? []), id])
        }
        // 模型漏答 place 时的兜底：主题名与来源目录（及其现有子目录）名称毫无共同词元 → 视为无关，建顶级目录。
        // 只看用户自己的目录名——自动整理建过的目录名都是历史主题，算进来会让每个出现过的主题都显得「相关」
        const sourceTokens = new Set<string>()
        if (!library) {
            for (const f of store.listFolders()) {
                if (!subtree.has(f.id) || f.is_system_inbox === 1 || f.source === 'ai_created') continue
                for (const t of nameTokens(f.name)) sourceTokens.add(t)
            }
        }
        const fallbackPlace = (topic: string): 'inside' | 'top' =>
            [...nameTokens(topic)].some(t => sourceTokens.has(t)) ? 'inside' : 'top'
        // D110 整库范围漏答（或仍答 inside）时的兜底：主题名与哪个用户自己的顶级目录共享词元最多且唯一 → 建在它之下；
        // 并列或毫无共同词元 → 顶级。同样只看用户自己的目录名，歧义不猜
        const topTokens = library
            ? store
                  .listFolders()
                  .filter(
                      f => !f.parent_id && f.is_system_inbox !== 1 && f.source !== 'ai_created' && !excluded.has(f.id),
                  )
                  .map(f => ({ id: f.id, tokens: nameTokens(f.name) }))
            : []
        const heuristicParent = (topic: string): string | null => {
            const tokens = nameTokens(topic)
            let best: { id: string; score: number } | null = null
            let tie = false
            for (const f of topTokens) {
                const score = [...tokens].filter(t => f.tokens.has(t)).length
                if (score === 0) continue
                if (!best || score > best.score) {
                    best = { id: f.id, score }
                    tie = false
                } else if (score === best.score) tie = true
            }
            return best && !tie ? best.id : null
        }
        for (const node of toMap) {
            const raw = mapped.get(node.key)
            const compatible = (id: string) => {
                const folder = pool.get(id)
                return !!folder && supportsPurpose({ label: node.name }, folder.name)
            }
            // 模型是否对这个 key 明确回答了「复用谁」——答了 null 也是回答，不能被同名兜底覆盖
            const answered = raw !== undefined && raw.reuseId !== undefined
            const picked = raw?.reuseId ? String(raw.reuseId) : null
            // 同名兜底只在模型没答这个 key 时启用（来源目录里自动整理建的小目录已在候选筛选里排除）；
            // D99：同名归一未命中时再试编号前缀归一化——同为确定性兜底，歧义（多个候选）不猜
            const sameName = byNorm.get(norm(node.name)) ?? []
            const prefixHits = sameName.length === 0 ? (byPrefix.get(stripFolderCodePrefix(node.name)) ?? []) : []
            reuse.set(
                node.key,
                picked && compatible(picked)
                    ? picked
                    : !answered && sameName.length === 1
                      ? sameName[0]!
                      : !answered && prefixHits.length === 1
                        ? prefixHits[0]!
                        : null,
            )
            if (node.key.startsWith('s:')) continue
            const fbId = typeof raw?.fallbackId === 'string' ? raw.fallbackId : ''
            if (library) {
                // 明确答 top → 顶级；答 under 且父目录可用 → 建在它之下；其余（漏答 / 父目录无效 / 仍答 inside）→ 名称兜底
                const pid = typeof raw?.parentId === 'string' && compatible(raw.parentId) ? raw.parentId : null
                const parent =
                    raw?.place === 'under' && pid ? pid : raw?.place === 'top' ? null : heuristicParent(node.name)
                if (parent && compatible(parent)) {
                    placement.set(node.key, 'under')
                    underParent.set(node.key, parent)
                } else placement.set(node.key, 'top')
                fallback.set(node.key, fbId && compatible(fbId) ? fbId : null)
            } else {
                placement.set(
                    node.key,
                    raw?.place === 'top' || raw?.place === 'inside' ? raw.place : fallbackPlace(node.name),
                )
                // D95：与来源无关的主题若同类太少不值得建目录，改归模型指定的最接近大类——不能指回来源目录自己或它的子树（那等于没挪）
                fallback.set(node.key, fbId && compatible(fbId) && !subtree.has(fbId) ? fbId : null)
            }
        }
    }
    const folderNodes = ctx.folderNodes
    const nodeByKey = ctx.nodeByKey
    // 候选节点先全部建出来：成组门槛（D95）与顶级数量闸（D94）都在 ⑤ 按真实承接数筛，筛掉的节点不落任何变更
    for (const [name, agg] of tree) {
        const key = `t:${name}`
        const reuseId = reuse.get(key) ?? null
        const place = placement.get(key)
        const parent = place === 'under' ? underParent.get(key) : undefined
        const node: FolderNode = reuseId
            ? { key, name: folderNameOf(store, reuseId), parentKey: null, reuseId, id: reuseId }
            : {
                  key,
                  name,
                  parentKey: null,
                  reuseId: null,
                  id: null,
                  placement: library ? (place === 'under' ? 'under' : 'top') : place === 'top' ? 'top' : 'inside',
                  ...(parent ? { parentId: parent } : {}),
              }
        folderNodes.push(node)
        nodeByKey.set(key, node)
        // 新的二级目录只挂在「新建的一级主题」或「被整理目录自身」之下——不在别处的现有目录里派生子目录
        // （整库范围没有被整理目录：只有新建的一级主题之下可以派生）
        const canCreateSub = !reuseId || reusedCategoryKeys.has(key) || (!library && reuseId === root!.id)
        for (const [sname, s] of agg.subs) {
            const sKey = `s:${name}/${sname}`
            const sReuse = reuse.get(sKey) ?? null
            if (sReuse) {
                const subNode: FolderNode = {
                    key: sKey,
                    name: folderNameOf(store, sReuse),
                    parentKey: key,
                    reuseId: sReuse,
                    id: sReuse,
                }
                folderNodes.push(subNode)
                nodeByKey.set(sKey, subNode)
            } else if (canCreateSub) {
                const subNode: FolderNode = { key: sKey, name: sname, parentKey: key, reuseId: null, id: null }
                folderNodes.push(subNode)
                nodeByKey.set(sKey, subNode)
            }
            // 不能新建子目录时，该子主题的条目落到所属主题（不越层、不丢条目）
        }
    }
}
