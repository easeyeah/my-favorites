/**
 * 统一检索排序与去重（D175）。
 * 字段优先级：精确标题 > 前缀 > 部分标题 > 路径 > URL > 备注 > 摘要 > 正文/快照正文。
 * 同分：较新优先，再按稳定 ID。先合并再分页。
 */

export type SearchHitField =
    | 'title_exact'
    | 'title_prefix'
    | 'title_partial'
    | 'path'
    | 'url'
    | 'description'
    | 'summary'
    | 'body'
    | 'snapshot'
    | 'semantic'

export type SearchResultType = 'bookmark' | 'material' | 'folder' | 'snapshot'

export const HIT_FIELD_RANK: Record<SearchHitField, number> = {
    title_exact: 100,
    title_prefix: 90,
    title_partial: 80,
    path: 70,
    url: 60,
    description: 50,
    summary: 40,
    body: 30,
    snapshot: 30,
    semantic: 20,
}

export interface RawHit {
    /** 去重组：书签关联用 bm:<id>；目录用 folder:<id> */
    groupKey: string
    type: SearchResultType
    sourceId: string
    bookmarkId?: string | null
    materialId?: string | null
    folderId?: string | null
    snapshotId?: string | null
    title: string
    url?: string | null
    path?: string | null
    hitField: SearchHitField
    snippet: string
    isPrivate: boolean
    /** ISO 时间或可比较字符串；缺失当 epoch */
    sortAt: string
    /** 已转资料：组内主目标优先资料 */
    materialized?: boolean
}

export interface UnifiedSearchItem {
    id: string
    type: SearchResultType
    title: string
    hitField: SearchHitField
    snippet: string
    primary: { type: SearchResultType; id: string }
    targets: Array<{ type: SearchResultType; id: string; createdAt?: string }>
    url?: string
    path?: string
    isPrivate: boolean
    sortAt: string
}

export function classifyTitleHit(q: string, title: string): SearchHitField | null {
    const nq = q.trim().toLowerCase()
    const nt = title.trim().toLowerCase()
    if (!nq || !nt) return null
    if (nt === nq) return 'title_exact'
    if (nt.startsWith(nq)) return 'title_prefix'
    if (nt.includes(nq)) return 'title_partial'
    return null
}

export function snippetAround(haystack: string, q: string, radius = 48): string {
    const h = haystack.trim()
    if (!h) return ''
    const nq = q.trim().toLowerCase()
    const idx = h.toLowerCase().indexOf(nq)
    if (idx < 0) return h.slice(0, radius * 2)
    const start = Math.max(0, idx - radius)
    const end = Math.min(h.length, idx + nq.length + radius)
    const slice = h.slice(start, end)
    return `${start > 0 ? '…' : ''}${slice}${end < h.length ? '…' : ''}`
}

function hitScore(h: RawHit): number {
    return HIT_FIELD_RANK[h.hitField] ?? 0
}

function cmpHits(a: RawHit, b: RawHit): number {
    const ds = hitScore(b) - hitScore(a)
    if (ds !== 0) return ds
    const ta = a.sortAt || ''
    const tb = b.sortAt || ''
    if (ta !== tb) return tb < ta ? -1 : 1
    return a.groupKey < b.groupKey ? -1 : a.groupKey > b.groupKey ? 1 : a.sourceId.localeCompare(b.sourceId)
}

/** 同组保留最佳命中字段，并汇总全部可用目标；已转资料主目标=资料 */
export function mergeAndRank(hits: RawHit[]): UnifiedSearchItem[] {
    const groups = new Map<string, RawHit[]>()
    for (const h of hits) {
        const list = groups.get(h.groupKey) ?? []
        list.push(h)
        groups.set(h.groupKey, list)
    }

    const items: Array<UnifiedSearchItem & { _best: RawHit }> = []
    for (const [groupKey, list] of groups) {
        list.sort(cmpHits)
        const best = list[0]!
        const targets = new Map<string, { type: SearchResultType; id: string; createdAt?: string }>()
        let materialId: string | null = null
        let bookmarkId: string | null = null
        let folderId: string | null = null

        let materialized = false
        for (const h of list) {
            if (h.materialId) {
                materialId = h.materialId
                targets.set(`material:${h.materialId}`, { type: 'material', id: h.materialId })
            }
            if (h.bookmarkId) {
                bookmarkId = h.bookmarkId
                targets.set(`bookmark:${h.bookmarkId}`, { type: 'bookmark', id: h.bookmarkId })
            }
            if (h.folderId) {
                folderId = h.folderId
                targets.set(`folder:${h.folderId}`, { type: 'folder', id: h.folderId })
            }
            if (h.snapshotId) {
                targets.set(`snapshot:${h.snapshotId}`, { type: 'snapshot', id: h.snapshotId, createdAt: h.sortAt })
            }
            if (h.materialized) materialized = true
        }

        // 主目标：快照字段命中 → 该次快照；已转资料 → 资料；目录 → 目录；否则书签。
        let primary: { type: SearchResultType; id: string }
        if (best.hitField === 'snapshot' && best.snapshotId) {
            primary = { type: 'snapshot', id: best.snapshotId }
        } else if (materialId && materialized) {
            primary = { type: 'material', id: materialId }
        } else if (folderId && (best.type === 'folder' || groupKey.startsWith('folder:'))) {
            primary = { type: 'folder', id: folderId }
        } else if (bookmarkId) {
            primary = { type: 'bookmark', id: bookmarkId }
        } else if (materialId) {
            primary = { type: 'material', id: materialId }
        } else if (best.snapshotId) {
            primary = { type: 'snapshot', id: best.snapshotId }
        } else if (folderId) {
            primary = { type: 'folder', id: folderId }
        } else {
            primary = { type: best.type, id: best.sourceId }
        }

        items.push({
            id: groupKey,
            type: primary.type,
            title: best.title,
            hitField: best.hitField,
            snippet: best.snippet,
            primary,
            targets: [...targets.values()],
            url: best.url ?? undefined,
            path: best.path ?? undefined,
            isPrivate: list.some(h => h.isPrivate),
            sortAt: best.sortAt,
            _best: best,
        })
    }

    items.sort((a, b) => cmpHits(a._best, b._best))
    return items.map(({ _best: _, ...rest }) => rest)
}
