/**
 * 统一检索编排（D175）：多来源候选 → 字段级命中 → 去重排序 → 分页。
 * 语义增强：关键词全来源保留，书签语义命中合并进去；无模型如实降级。
 */
import { snapshotScope, type SearchCandidateRow } from '../../db/store/search'
import type { Store } from '../../db/store'
import type { SemanticService } from '../embedding/semantic'
import {
    classifyTitleHit,
    mergeAndRank,
    snippetAround,
    type RawHit,
    type SearchHitField,
    type UnifiedSearchItem,
} from './rank'

export interface UnifiedSearchQuery {
    q: string
    page?: number
    pageSize?: number
    semantic?: boolean
    includePrivate?: boolean
}

export interface UnifiedSearchResponse {
    q: string
    page: number
    pageSize: number
    total: number
    mode: 'fulltext' | 'semantic' | 'hybrid'
    index: {
        pending: number
        ready: number
        failed: number
        skipped: number
        reasons: string[]
        status: 'idle' | 'indexing' | 'degraded'
    }
    results: UnifiedSearchItem[]
}

/** 默认每页 10（管理台 NumberedPagination 口径）；上限 50 防一次拉爆 */
export const UNIFIED_SEARCH_DEFAULT_PAGE_SIZE = 10
export const UNIFIED_SEARCH_MAX_PAGE_SIZE = 50

function folderPathMap(store: Store) {
    const folders = store.listFolders()
    const byId = new Map(folders.map(f => [f.id, f]))
    const cache = new Map<string, string>()
    const pathOf = (id: string): string => {
        const hit = cache.get(id)
        if (hit !== undefined) return hit
        const parts: string[] = []
        const seen = new Set<string>()
        let cur = byId.get(id)
        while (cur && !seen.has(cur.id)) {
            seen.add(cur.id)
            parts.unshift(cur.name)
            cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
        }
        const p = parts.join(' / ')
        cache.set(id, p)
        return p
    }
    for (const f of folders) pathOf(f.id)
    return { paths: cache, folders }
}

function pickFieldHit(
    q: string,
    fields: Array<{ field: SearchHitField; text: string | null | undefined }>,
): { field: SearchHitField; snippet: string } | null {
    const nq = q.trim().toLowerCase()
    if (!nq) return null
    for (const { field, text } of fields) {
        if (text?.toLowerCase().includes(nq)) return { field, snippet: snippetAround(text, q) }
    }
    return null
}

function candidateToHits(q: string, c: SearchCandidateRow, paths: Map<string, string>): RawHit[] {
    const hits: RawHit[] = []
    const pathText = paths.get(c.folder_id ?? '') ?? null
    const groupKey = 'bm:' + c.bookmark_id
    const base = {
        groupKey,
        bookmarkId: c.bookmark_id,
        materialId: c.material_id,
        folderId: paths.has(c.folder_id ?? '') ? c.folder_id : null,
        snapshotId: c.snapshot_id,
        title: c.title,
        url: c.url,
        path: pathText,
        isPrivate: c.is_private === 1,
        sortAt: c.sort_at || '',
        materialized: c.materialized === 1,
    }

    if (c.kind === 'snapshot') {
        if (c.body && c.body.toLowerCase().includes(q.trim().toLowerCase())) {
            hits.push({
                ...base,
                type: 'snapshot',
                sourceId: c.source_id,
                hitField: 'snapshot',
                snippet: snippetAround(c.body, q),
            })
        }
        return hits
    }

    const titleHit = classifyTitleHit(q, c.title)
    if (titleHit) {
        hits.push({
            ...base,
            type: 'bookmark',
            sourceId: c.source_id,
            hitField: titleHit,
            snippet: snippetAround(c.title, q),
        })
        return hits // 标题已是最高档，同候选不再降级字段（去重组仍会收到其他候选）
    }

    const other = pickFieldHit(q, [
        { field: 'path', text: pathText },
        { field: 'path', text: c.category },
        { field: 'url', text: c.url },
        { field: 'url', text: c.canonical },
        { field: 'description', text: c.description },
        { field: 'summary', text: c.summary },
        { field: 'body', text: c.body },
    ])
    if (other) {
        hits.push({
            ...base,
            type: 'bookmark',
            sourceId: c.source_id,
            hitField: other.field,
            snippet: other.snippet,
        })
    }
    return hits
}

export async function runUnifiedSearch(
    store: Store,
    semantic: SemanticService | null,
    query: UnifiedSearchQuery,
): Promise<UnifiedSearchResponse> {
    const q = query.q.trim()
    const pageSize = Math.min(
        Math.max(1, query.pageSize ?? UNIFIED_SEARCH_DEFAULT_PAGE_SIZE),
        UNIFIED_SEARCH_MAX_PAGE_SIZE,
    )
    const page = Math.max(1, query.page ?? 1)
    const includePrivate = !!query.includePrivate

    // 等待模型后再按当前库重取所有字段与权限，语义只贡献候选 ID。
    let semanticIds: string[] = []
    let enhanced = false
    if (q && query.semantic && semantic) {
        try {
            const result = await semantic.search(q, 20, { includePrivate })
            enhanced = result.mode === 'semantic'
            if (enhanced) semanticIds = result.items.map(b => b.id)
        } catch {
            console.warn('[search] semantic unavailable')
        }
    }
    const { ids: snapshotIds, stats, reasons } = snapshotScope(store)
    const indexStatus = stats.failed || stats.skipped ? 'degraded' : stats.pending ? 'indexing' : 'idle'
    const raw: RawHit[] = []
    const semanticHits: RawHit[] = []
    if (q) {
        const { paths, folders } = folderPathMap(store)
        const folderIds: string[] = []
        for (const f of folders) {
            const path = paths.get(f.id)!
            if (!path.toLowerCase().includes(q.toLowerCase())) continue
            folderIds.push(f.id)
            raw.push({
                groupKey: 'folder:' + f.id,
                type: 'folder',
                sourceId: f.id,
                folderId: f.id,
                title: path,
                path,
                hitField:
                    classifyTitleHit(q, f.name) ?? (path.toLowerCase() === q.toLowerCase() ? 'title_exact' : 'path'),
                snippet: snippetAround(path, q),
                isPrivate: false,
                sortAt: f.created_at,
            })
        }
        for (const c of store.searchUnifiedCandidates(q, { includePrivate, folderIds, semanticIds, snapshotIds })) {
            const hits = candidateToHits(q, c, paths)
            if (hits.length) raw.push(...hits)
            else if (c.kind === 'bookmark' && semanticIds.includes(c.source_id)) {
                semanticHits.push({
                    groupKey: 'bm:' + c.source_id,
                    type: 'bookmark',
                    sourceId: c.source_id,
                    bookmarkId: c.source_id,
                    materialId: c.material_id,
                    folderId: paths.has(c.folder_id ?? '') ? c.folder_id : null,
                    title: c.title,
                    url: c.url,
                    path: paths.get(c.folder_id ?? ''),
                    hitField: 'semantic',
                    snippet: (c.description || c.title).slice(0, 96),
                    isPrivate: c.is_private === 1,
                    sortAt: c.sort_at,
                    materialized: !!c.materialized,
                })
            }
        }
    }
    const mode = enhanced ? (raw.length ? 'hybrid' : 'semantic') : 'fulltext'
    raw.push(...semanticHits)
    const merged = mergeAndRank(raw)
    const total = merged.length
    const start = (page - 1) * pageSize
    const results = merged.slice(start, start + pageSize)

    return {
        q,
        page,
        pageSize,
        total,
        mode,
        index: { ...stats, reasons, status: indexStatus },
        results,
    }
}
