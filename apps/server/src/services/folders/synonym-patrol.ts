/**
 * D156 分类池膨胀治理：同义体检涓流（patrol）。
 *
 * 时机：用户建的目录（浏览器收藏夹栏直建、管理台手动建、导入建）**事后**检出——
 * 用户直接操作永远不拦（D77），但同义重复一旦存在会被 D99/D131 的「已有目录优先」反向强化，
 * 所以必须在落地早期主动检出、给出合并建议，而不是等用户哪天想起来体检。
 *
 * 判据（设计文档 §2.0 真实库回测结论）：
 *  - 自动类判定只认名称归一相等（shared judgeFolderSynonym，确定性零误判）；
 *  - 其余语义信号（名称相似/域名重叠/成员互换）只算分排序 + 当证据，由用户拍板。
 *
 * 非核心任务三件套（D62）：① 涓流不阻塞同步/列表；② 每轮 ≤PATROL_BATCH_PER_RUN 个目录、
 * 同层两两比较有界；③ 失败落 fail_reason 且下轮重进候选（synonym_checked_at 不写 = 重试）。
 * 零出站、零模型调用（只读本地书名/域名）。
 */
import { scoreFolderSynonym, judgeFolderSynonym, SYNONYM_SUGGEST_MIN_SCORE } from '@mf/shared'
import type { Store } from '../../db/store'
import type { Registry } from '../../db/registry'
import { runAsUser } from '../../db/tenancy'

/** 有首批书签才有语义依据；空目录走单独的「空目录」建议（不入同义比对） */
export const PATROL_MIN_BOOKMARKS = 3
/** 每轮最多处理目录数（D63/D77 涓流口径） */
export const PATROL_BATCH_PER_RUN = 10
/** 每轮最多检查的对数（防御：同层大组 O(n²)） */
export const PATROL_MAX_PAIRS = 60
/** 同一目录书签数变化 ±50% 允许重检（结构显著变动后旧结论可能失效） */
export const PATROL_RECHECK_DELTA = 0.5
/** 空目录建议的年龄门槛（天）：刚建的空目录是正常状态，不打扰 */
export const EMPTY_FOLDER_DAYS = 7

export interface SynonymPatrolResult {
    checkedFolders: number
    suggestions: number
}

/**
 * 单库一轮体检：取候选目录 → 与同层目录两两比较 → 写建议（name_equal 必入；
 * 语义分 ≥ SYNONYM_SUGGEST_MIN_SCORE 入清单并带证据）→ 标记已检。
 */
export function runSynonymPatrol(store: Store): SynonymPatrolResult {
    const candidates = store.synonymPatrolCandidates(PATROL_MIN_BOOKMARKS, PATROL_BATCH_PER_RUN * 3)
    // 有书签的才参与（SQL 里书签数是子查询；空目录/极少书签的跳过——避免无依据的噪音）
    const eligible = candidates.filter(c => c.bookmark_count >= PATROL_MIN_BOOKMARKS)
    // 已检且书签数没有显著变化的跳过（幂等）；书签数变化 ≥50%（PATROL_RECHECK_DELTA）的重检 ——
    // 结构显著变动后旧结论可能失效（新书签改变了目录语义，旧的「不同义」判断需要重来）
    const recheck = eligible.filter(c => {
        if (!c.synonym_checked_at) return true
        if (c.checked_count === null || c.checked_count === undefined) return true
        const base = Math.max(1, c.checked_count)
        return Math.abs(c.bookmark_count - c.checked_count) / base >= PATROL_RECHECK_DELTA
    })
    const batch = recheck.slice(0, PATROL_BATCH_PER_RUN)
    if (batch.length === 0) return { checkedFolders: 0, suggestions: 0 }

    const batchIds = batch.map(c => c.id)
    const pairs = store.listSynonymPairs(batchIds)
    let suggestions = 0
    let checked = 0
    const sides = new Map<string, ReturnType<Store['folderSynonymSide']>>()
    const sideOf = (id: string) => {
        if (!sides.has(id)) sides.set(id, store.folderSynonymSide(id))
        return sides.get(id)!
    }
    let pairCount = 0
    for (const { a, b } of pairs) {
        if (pairCount++ >= PATROL_MAX_PAIRS) break
        const verdict = judgeFolderSynonym(a, b)
        const sa = sideOf(a.id)
        const sb = sideOf(b.id)
        if (!sa || !sb) continue
        // 域名重叠：确定性子信号（本地集合运算）
        const hostSet = new Set(sb.hosts)
        const shared = sa.hosts.filter(h => hostSet.has(h)).length
        const union = new Set([...sa.hosts, ...sb.hosts]).size
        const scored = scoreFolderSynonym(
            { name: a.name, sharedHosts: shared, hostUnion: union },
            { name: b.name, sharedHosts: shared, hostUnion: union },
        )
        if (!verdict.direct && scored.score < SYNONYM_SUGGEST_MIN_SCORE) continue
        store.upsertFolderMergeSuggestion({
            a: { id: a.id, name: a.name },
            b: { id: b.id, name: b.name },
            score: scored.score,
            method: verdict.direct ? 'name' : 'similar',
            evidence: {
                nameEqual: verdict.direct,
                nameSimilarity: scored.nameSim,
                hostOverlap: scored.hostOverlap,
                sharedHosts: shared,
                sampleA: sa.sampleTitles,
                sampleB: sb.sampleTitles,
                counts: { a: sa.bookmarkCount, b: sb.bookmarkCount },
            },
        })
        suggestions++
    }
    store.markSynonymChecked(batchIds)
    checked = batchIds.length
    return { checkedFolders: checked, suggestions }
}

/** 逐用户库调度入口（scheduler 调用） */
export function patrolAllUsers(store: Store, registry?: Registry): void {
    for (const uid of registry ? registry.listUserIds() : ['self']) {
        runAsUser(uid, () => {
            try {
                const r = runSynonymPatrol(store)
                if (r.suggestions > 0) console.log(`[folder-synonym] checked ${r.checkedFolders} folders, ${r.suggestions} suggestions`)
            } catch (err) {
                console.error('[folder-synonym] patrol failed:', String(err).slice(0, 160))
            }
        })
    }
}
