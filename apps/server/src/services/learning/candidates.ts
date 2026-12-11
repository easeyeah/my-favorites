import type { Store } from '../../db/store'

export const CANDIDATE_MIN_ITEMS = 8
export const CANDIDATE_COHESION = 0.78

function cosine(a: number[], b: number[]): number {
    if (!a.length || !b.length || a.length !== b.length) return 0
    let dot = 0,
        aa = 0,
        bb = 0
    for (let i = 0; i < a.length; i++) {
        dot += a[i]! * b[i]!
        aa += a[i]! * a[i]!
        bb += b[i]! * b[i]!
    }
    return aa && bb ? dot / Math.sqrt(aa * bb) : 0
}

export function discoverCandidates(store: Store): number {
    const rows = store.db
        .prepare(
            `SELECT b.id FROM bookmarks b
     WHERE b.is_private=0 AND b.archived_into IS NULL AND b.materialized_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM classification_signal s
                       WHERE s.bookmark_id=b.id AND s.reverted_at IS NULL AND s.weight>=1)
     ORDER BY b.id`,
        )
        .all() as Array<{ id: string }>
    // D135：批量取向量 + 组代表向量内存缓存（此前逐行查库 + 每组重复查代表 = O(n×g) 查询）
    const embeddings = store.getBookmarkEmbeddings(rows.map(r => r.id))
    const groups: Array<{ ids: string[]; repVec: number[] }> = []
    for (const row of rows) {
        const emb = embeddings.get(row.id)
        if (!emb?.vec?.length) continue
        let joined: { ids: string[]; repVec: number[] } | undefined
        for (const g of groups) {
            if (cosine(emb.vec, g.repVec) >= CANDIDATE_COHESION) {
                joined = g
                break
            }
        }
        if (joined) joined.ids.push(row.id)
        else groups.push({ ids: [row.id], repVec: emb.vec })
    }
    let created = 0
    // D135：pending 候选提到循环外一次取；本轮新建的追加进本地列表（保持原有「同轮去重」语义）。
    // 去重口径含 accepted（D135 连带修复：接受的候选不再重复提案——accept 不写学习信号，
    // 仅 pending 去重时同一组书签每次 discover 都会再建候选）；dismissed 可被重新提案。
    const old = store
        .listTaxonomyCandidates()
        .filter(c => c.status !== 'dismissed')
        .map(c => JSON.parse(c.sample_ids) as string[])
    for (const g of groups) {
        if (g.ids.length < CANDIDATE_MIN_ITEMS) continue
        if (
            old.some(ids => {
                const set = new Set(ids)
                const inter = g.ids.filter(id => set.has(id)).length
                const union = new Set([...ids, ...g.ids]).size
                return union ? inter / union >= 0.5 : false
            })
        )
            continue
        const first = store.getBookmark(g.ids[0]!)
        store.saveTaxonomyCandidate({
            label: first?.title?.slice(0, 24) || '新分类候选',
            sampleIds: g.ids,
            cohesion: CANDIDATE_COHESION,
        })
        old.push(g.ids)
        created++
    }
    return created
}
