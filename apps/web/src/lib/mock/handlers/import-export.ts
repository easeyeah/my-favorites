import { type MockCtx, db, now } from '../db'
import type { Bookmark } from '../../api'

export function handleImportExport(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'POST' && path === '/import/json') {
        // D136：与真实契约同形（restored/skipped/invalid_urls + extras 计数）；
        // 演示态落 folders/bookmarks/materials，缓存/收纳盒状态无独立表演示从简
        const body = ctx.body as {
            folders?: Array<{ id: string; parent_id: string | null; name: string; is_system_inbox?: number }>
            bookmarks?: Array<Record<string, unknown>>
            materials?: Array<Record<string, unknown>>
        } | null
        if (!Array.isArray(body?.bookmarks)) return { error: 'invalid_export_format' }
        let restored = 0
        let skipped = 0
        let invalidUrls = 0
        let inboxConflicts = 0
        for (const f of body.folders ?? []) {
            if (db.folders.some(x => x.id === f.id)) continue
            if (f.is_system_inbox === 1 && db.folders.some(x => x.is_system_inbox === 1)) {
                inboxConflicts++
                continue
            }
            db.folders.push({ id: f.id, name: f.name, parent_id: f.parent_id, is_system_inbox: f.is_system_inbox ?? 0 })
        }
        for (const b of body.bookmarks) {
            const url = String(b.url_raw ?? '')
            if (!/^https?:\/\//i.test(url)) {
                invalidUrls++
                continue
            }
            if (db.bookmarks.some(x => x.id === String(b.id))) {
                skipped++
                continue
            }
            db.bookmarks.push({
                id: String(b.id),
                folder_id: String(b.folder_id),
                url_raw: url,
                url_canonical: String(b.url_canonical ?? url),
                title: String(b.title ?? ''),
                description: (b.description as string | null) ?? null,
                status: (b.status as Bookmark['status']) ?? 'normal',
                favicon_url: (b.favicon_url as string | null) ?? null,
                cover_url: (b.cover_url as string | null) ?? null,
                added_at: String(b.added_at ?? now()),
                last_checked_at: (b.last_checked_at as string | null) ?? null,
                pinned: Number(b.pinned ?? 0),
                is_private: Number(b.is_private ?? 0),
                created_at: String(b.created_at ?? now()),
            } as Bookmark)
            restored++
        }
        let materialsRestored = 0
        for (const m of body.materials ?? []) {
            const bid = String(m.bookmark_id ?? '')
            if (!db.bookmarks.some(x => x.id === bid) || db.materials.some(x => x.id === String(m.id))) continue
            db.materials.push({
                id: String(m.id),
                bookmark_id: bid,
                type: (m.type as 'article' | 'video' | 'image') ?? 'article',
                category: (m.category as string | null) ?? null,
                created_at: String(m.created_at ?? now()),
                signals: [],
                textLen: 0,
                cover: false,
                status: (m.status as 'active' | 'dismissed') ?? 'active',
            })
            materialsRestored++
        }
        return {
            restored,
            skipped,
            invalid_urls: invalidUrls,
            ...(inboxConflicts > 0 ? { inbox_conflicts: inboxConflicts } : {}),
            caches_restored: 0,
            materials_restored: materialsRestored,
            inbox_restored: 0,
        }
    }
    return undefined
}
