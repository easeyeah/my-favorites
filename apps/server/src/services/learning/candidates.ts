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
    const groups: string[][] = []
    for (const row of rows) {
        const emb = store.getBookmarkEmbedding(row.id)
        if (!emb?.vec?.length) continue
        let joined: string[] | undefined
        for (const g of groups) {
            const sample = store.getBookmarkEmbedding(g[0]!)
            if (sample?.vec?.length && cosine(emb.vec, sample.vec) >= CANDIDATE_COHESION) {
                joined = g
                break
            }
        }
        if (joined) joined.push(row.id)
        else groups.push([row.id])
    }
    let created = 0
    for (const g of groups) {
        if (g.length < CANDIDATE_MIN_ITEMS) continue
        const old = store.listTaxonomyCandidates('pending')
        if (
            old.some(c => {
                const ids = JSON.parse(c.sample_ids) as string[]
                const set = new Set(ids)
                const inter = g.filter(id => set.has(id)).length
                const union = new Set([...ids, ...g]).size
                return union ? inter / union >= 0.5 : false
            })
        )
            continue
        const first = store.getBookmark(g[0]!)
        store.saveTaxonomyCandidate({
            label: first?.title?.slice(0, 24) || '新分类候选',
            sampleIds: g,
            cohesion: CANDIDATE_COHESION,
        })
        created++
    }
    return created
}
