import type { Store } from '../../db/store'

export const MEMORY_K = 8
export const MEMORY_SIM_FLOOR = 0.72
export const DIRECT_CONFIDENCE = 0.85
export const DIRECT_MARGIN = 0.1

export interface LearningPrediction {
    topFolderId: string | null
    path: string | null
    confidence: number
    margin: number
    evidence: Array<{ bookmarkId: string; title: string; sim: number }>
}

function cosine(a: number[], b: number[]): number {
    if (!a.length || !b.length || a.length !== b.length) return 0
    let dot = 0
    let normA = 0
    let normB = 0
    for (let i = 0; i < a.length; i++) {
        dot += a[i]! * b[i]!
        normA += a[i]! * a[i]!
        normB += b[i]! * b[i]!
    }
    return normA && normB ? dot / Math.sqrt(normA * normB) : 0
}

export function predictForBookmark(store: Store, bookmarkId: string): LearningPrediction | null {
    const bm = store.getBookmark(bookmarkId)
    const emb = store.getBookmarkEmbedding(bookmarkId)
    if (!bm || bm.is_private || bm.archived_into || bm.materialized_at || !emb?.vec?.length) return null
    const signals = store.db
        .prepare(
            `SELECT s.*, b.title AS title FROM classification_signal s
       JOIN bookmarks b ON b.id=s.bookmark_id
       WHERE s.reverted_at IS NULL AND s.weight>0 AND s.to_folder_id IS NOT NULL
       ORDER BY s.created_at DESC`,
        )
        .all() as Array<{ bookmark_id: string; to_folder_id: string; title: string }>
    // D135：批量取信号向量（此前每条信号单独查库 = N+1）
    const embeddings = store.getBookmarkEmbeddings(signals.map(s => s.bookmark_id))
    const scores = new Map<
        string,
        { score: number; evidence: Array<{ bookmarkId: string; title: string; sim: number }> }
    >()
    for (const s of signals) {
        const other = embeddings.get(s.bookmark_id)
        if (!other?.vec?.length) continue
        const sim = cosine(emb.vec, other.vec)
        if (sim < MEMORY_SIM_FLOOR) continue
        const cur = scores.get(s.to_folder_id) ?? { score: 0, evidence: [] }
        cur.score += sim
        cur.evidence.push({ bookmarkId: s.bookmark_id, title: s.title, sim })
        cur.evidence.sort((a, b) => b.sim - a.sim)
        cur.evidence = cur.evidence.slice(0, MEMORY_K)
        scores.set(s.to_folder_id, cur)
    }
    if (!scores.size) return null
    const ranked = [...scores.entries()].sort((a, b) => b[1].score - a[1].score)
    const winner = ranked[0]!
    const denominator = ranked.reduce((n, [, v]) => n + v.score, 0)
    const confidence = denominator ? winner[1].score / denominator : 0
    const second = ranked[1]?.[1].score ?? 0
    const secondConfidence = denominator ? second / denominator : 0
    if (!confidence) return null
    const folder = store.getFolder(winner[0])
    return {
        topFolderId: folder?.id ?? null,
        path: folder ? store.folderPath(folder.id).join('/') : null,
        confidence,
        margin: confidence - secondConfidence,
        evidence: winner[1].evidence,
    }
}
