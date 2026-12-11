import type { Bookmark } from '../../api'
import { type DemoBookmark, cacheFail, g, db, nid, now, type MockCtx } from '../db'
import { buildLinkReport, suggestFolder, privateVisibleIn, subtreeIds } from '../helpers'

export function handleBookmarks(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
interface BookmarkDetailLike {
    cache?: { l1_summary?: string | null; l1_tags?: string[]; fail_reason?: string | null } | null
}

    if (method === 'GET' && (path === '/bookmarks' || path === '/bookmarks/page')) {
        const paged = path === '/bookmarks/page'
        const folderId = ctx.query.get('folderId') ?? undefined
        const status = ctx.query.get('status') ?? undefined
        const limit = Number(ctx.query.get('limit') ?? 100)
        const offset = Number(ctx.query.get('offset') ?? 0)
        let list = db.bookmarks
        // D91：转资料条目从书签面排除（资料页可恢复）
        list = list.filter(b => !(b as DemoBookmark).materialized)
        // D43 边界与服务端一致：默认过滤私密，X-MF-Private 为已鉴权管理面的显式显示开关
        if (!privateVisibleIn(ctx)) list = list.filter(b => b.is_private !== 1)
        if (folderId) {
            const ids = subtreeIds(folderId)
            list = list.filter(b => ids.has(b.folder_id))
        }
        if (status === 'invalid') {
            // D108：「失效」页合并视图——确认失效在前、疑似在后（与服务端 status=invalid 同序，可翻页）
            list = [
                ...list.filter(b => b.status === 'dead'),
                ...list.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403')),
            ]
        } else if (status === 'suspect') {
            // 疑似失效：未被确认失效、抓取被 403 反爬拦截（保守规则仅标注）
            list = list.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403'))
        } else if (status) {
            list = list.filter(b => b.status === status)
        }
        // D139 parity：列表/分页与真实 BookmarkRow 同形——cache 只在详情出口（真实列表无 cache）
        const stripCache = (b: Bookmark): Bookmark => {
            const { cache: _cache, ...rest } = b as Bookmark & { cache?: unknown }
            return rest as Bookmark
        }
        return paged
            ? { items: list.slice(offset, offset + limit).map(stripCache), total: list.length }
            : list.slice(offset, offset + limit).map(stripCache)
    }

    if (method === 'GET' && seg[0] === 'bookmarks' && seg.length === 2) {
        const b = db.bookmarks.find(x => x.id === seg[1])
        return b ? { ...b, cache: (b as BookmarkDetailLike).cache ?? null } : undefined
    }

    if (method === 'GET' && path === '/search') {
        const q = (ctx.query.get('q') ?? '').toLowerCase()
        return {
            results: db.bookmarks
                .filter(
                    b =>
                        !(b as DemoBookmark).materialized &&
                        (privateVisibleIn(ctx) || b.is_private !== 1) &&
                        (b.title.toLowerCase().includes(q) || b.url_canonical.toLowerCase().includes(q)),
                )
                .map(b => {
                    const { cache: _cache, ...rest } = b as Bookmark & { cache?: unknown }
                    return rest
                }),
        }
    }

    // ---------- 书签写操作 ----------
    if (method === 'PATCH' && seg[0] === 'bookmarks' && seg.length === 2) {
        const b = db.bookmarks.find(x => x.id === seg[1])
        if (!b) return undefined
        const body = (ctx.body ?? {}) as Record<string, unknown>
        if (typeof body.folderId === 'string') b.folder_id = body.folderId
        if (typeof body.status === 'string') b.status = body.status
        if (body.isPrivate !== undefined) b.is_private = body.isPrivate ? 1 : 0
        if (typeof body.title === 'string') b.title = body.title
        if (typeof body.pinned === 'boolean') b.pinned = body.pinned ? 1 : 0
        // D52 编辑：mock 简化处理 url/description（不做查重冲突模拟）
        if (typeof body.url === 'string' && body.url.trim()) {
            const next = body.url.trim().replace(/\/$/, '')
            if (db.bookmarks.some(x => x.id !== b.id && x.url_canonical.replace(/\/$/, '') === next))
                return { error: 'duplicate_url' }
            b.url_raw = body.url.trim()
            b.url_canonical = next
        }
        if (typeof body.description === 'string') b.description = body.description || null
        return b
    }

    if (method === 'DELETE' && seg[0] === 'bookmarks' && seg.length === 2) {
        db.bookmarks = db.bookmarks.filter(x => x.id !== seg[1])
        db.lastLink = { ...buildLinkReport(), created_at: db.lastLink.created_at }
        return { ok: true }
    }

    if (method === 'POST' && path === '/bookmarks') {
        const body = (ctx.body ?? {}) as { url: string; title?: string; folderId?: string }
        const canon = body.url.trim()
        if (db.bookmarks.some(b => b.url_canonical.replace(/\/$/, '') === canon.replace(/\/$/, '')))
            return { ...db.bookmarks[0], duplicate: true }
        const b: Bookmark = {
            id: nid('b'),
            folder_id: body.folderId ?? 'f-inbox',
            url_raw: canon,
            url_canonical: canon,
            title: body.title || canon,
            description: null,
            status: 'normal',
            favicon_url: null,
            added_at: now(),
            last_checked_at: null,
            pinned: 0,
            is_private: 0,
        }
        db.bookmarks.unshift(b)
        const sug = suggestFolder(b)
        const nameOf = (id: string) => db.folders.find(f => f.id === id)?.name ?? id
        return { ...b, suggest: sug !== b.folder_id ? { folderPath: [nameOf(sug)] } : undefined }
    }

    if (method === 'GET' && path === '/bookmarks/top') {
        const items = db.bookmarks.slice(0, 8).map(b => ({
            id: b.id,
            title: b.title,
            url_canonical: b.url_canonical,
            favicon_url: b.favicon_url,
            clicks: 3,
        }))
        return { items, basis: 'clicks' }
    }

    if (method === 'POST' && /^\/bookmarks\/[\w-]+\/click$/.test(path)) return { ok: true }

    // D108：一键归档范围内全部确认失效书签（演示态）
    if (method === 'POST' && path === '/bookmarks/archive-dead') {
        const fid = (ctx.body as { folderId?: string | null } | undefined)?.folderId ?? null
        const ids = fid ? subtreeIds(fid) : null
        let archived = 0
        for (const b of db.bookmarks) {
            if (b.status === 'dead' && (ids === null || ids.has(b.folder_id))) {
                b.status = 'archived'
                archived++
            }
        }
        return { archived }
    }

    // D108 追加：清空全部已归档（演示态）——与服务端一样要求显式 confirm；真删 db 里 archived 行
    if (method === 'POST' && path === '/bookmarks/purge-archived') {
        if ((ctx.body as { confirm?: boolean } | undefined)?.confirm !== true) return undefined
        let deleted = 0
        for (let i = db.bookmarks.length - 1; i >= 0; i--) {
            if (db.bookmarks[i]!.status === 'archived') {
                db.bookmarks.splice(i, 1)
                deleted++
            }
        }
        return { deleted, freedSnapshots: 0 }
    }

    if (method === 'POST' && path === '/bookmarks/ingest/html') {
        const n = (ctx.html?.match(/<a\s/g) ?? []).length || 18
        return { imported: n, skipped_duplicate: 2 }
    }
    return undefined
}
