import { filterItemsByRootScope, parseNetscapeBookmarks } from '@mf/shared'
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
        const invalidScope = status === 'invalid' || status === 'suspect'
        const suspectRow = (b: Bookmark) =>
            b.status === 'suspect' || (b.status === 'normal' && Boolean(cacheFail(b)?.startsWith('403')))
        // G：普通列表 folderId = 直属书签。D246：失效 / 疑似与检测同为子树。
        if (folderId) {
            if (invalidScope) {
                const ids = subtreeIds(folderId)
                list = list.filter(b => ids.has(b.folder_id))
            } else {
                list = list.filter(b => b.folder_id === folderId)
            }
        }
        if (status === 'invalid') {
            // D108：「失效」页合并视图——确认失效在前、疑似在后（与服务端 status=invalid 同序，可翻页）
            list = [...list.filter(b => b.status === 'dead'), ...list.filter(suspectRow)]
        } else if (status === 'suspect') {
            list = list.filter(suspectRow)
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

    if (method === 'GET' && path === '/bookmarks/top') {
        const items = db.bookmarks.filter(b => !b.is_private && !b.archived_into).slice(0, 8).map(b => ({
            id: b.id,
            title: b.title,
            url_canonical: b.url_canonical,
            favicon_url: b.favicon_url,
            clicks: 3,
        }))
        return { items, basis: 'clicks' }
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

    // D176 统一检索演示，示例快照使用 mockBlob 净化页
    if (method === 'POST' && path === '/search/snapshots/retry') return { queued: 0 }
    if (method === 'GET' && path.startsWith('/search/bookmarks/')) {
        const row = db.bookmarks.find(
            b => b.id === seg[2] && !b.archived_into && (!b.is_private || privateVisibleIn(ctx)),
        )
        return row ? { url: row.url_raw } : undefined
    }
    if (method === 'GET' && path === '/search/unified') {
        const qRaw = (ctx.query.get('q') ?? '').trim()
        const q = qRaw.toLowerCase()
        const page = Math.max(1, Number(ctx.query.get('page') ?? 1) || 1)
        const pageSize = Math.min(50, Math.max(1, Number(ctx.query.get('pageSize') ?? 10) || 10))
        if (!q) {
            return {
                q: qRaw,
                page,
                pageSize,
                total: 0,
                mode: 'fulltext',
                index: { pending: 0, ready: 0, failed: 0, skipped: 0, status: 'idle' },
                results: [],
            }
        }
        type UItem = {
            id: string
            type: 'bookmark' | 'material' | 'folder' | 'snapshot'
            title: string
            hitField: string
            snippet: string
            primary: { type: 'bookmark' | 'material' | 'folder' | 'snapshot'; id: string }
            targets: Array<{ type: 'bookmark' | 'material' | 'folder' | 'snapshot'; id: string }>
            url?: string
            path?: string
            isPrivate: boolean
            sortAt: string
        }
        const items: UItem[] = []
        const paths = new Map<string, string>()
        for (const folder of db.folders) {
            const names: string[] = []
            let f: typeof folder | undefined = folder
            const seen = new Set<string>()
            while (f && !seen.has(f.id)) {
                seen.add(f.id)
                names.unshift(f.name)
                const parent: string | null = f.parent_id
                f = db.folders.find(x => x.id === parent)
            }
            paths.set(folder.id, names.join(' / '))
        }
        const titleField = (title: string) =>
            title.toLowerCase() === q
                ? 'title_exact'
                : title.toLowerCase().startsWith(q)
                  ? 'title_prefix'
                  : 'title_partial'
        const demoSnapshot = '这是一份演示快照'
        const sample = db.bookmarks.find(b => !b.is_private && !b.archived_into && b.status !== 'archived')
        for (const b of db.bookmarks) {
            if (b.archived_into || b.status === 'archived' || (b.is_private && !privateVisibleIn(ctx))) continue
            const m = db.materials.find(x => x.bookmark_id === b.id && x.status !== 'dismissed')
            const folder = paths.get(b.folder_id)
            const summary = (b as BookmarkDetailLike).cache?.l1_summary
            const fields = [
                [titleField(b.title), b.title],
                ['path', folder],
                ['path', m?.category],
                ['url', b.url_canonical],
                ['description', b.description],
                ['summary', summary],
                ['body', m?.textLen ? '这是一段演示正文' : null],
                ['snapshot', b === sample ? demoSnapshot : null],
            ] as const
            const match = fields.find(([, text]) => text?.toLowerCase().includes(q))
            if (!match) continue
            const bookmark = { type: 'bookmark', id: b.id } as const
            const targets: UItem['targets'] = [bookmark]
            if (folder) targets.push({ type: 'folder', id: b.folder_id })
            if (m) targets.push({ type: 'material', id: m.id })
            const snap = { type: 'snapshot', id: 'demo-01' } as const
            if (b === sample && demoSnapshot.includes(q)) targets.push(snap)
            const primary: UItem['primary'] =
                match[0] === 'snapshot'
                    ? snap
                    : m && ((b as DemoBookmark).materialized ?? m.materialized)
                      ? { type: 'material', id: m.id }
                      : bookmark
            items.push({
                id: 'bm:' + b.id,
                type: primary.type,
                title: b.title,
                hitField: match[0],
                snippet: match[1] ?? '',
                primary,
                targets,
                url: b.url_raw,
                path: folder,
                isPrivate: !!b.is_private,
                sortAt: b.added_at,
            })
        }
        for (const f of db.folders) {
            const path = paths.get(f.id)!
            if (!path.toLowerCase().includes(q)) continue
            const primary = { type: 'folder', id: f.id } as const
            items.push({
                id: 'folder:' + f.id,
                type: 'folder',
                title: path,
                hitField: f.name.toLowerCase().includes(q) ? titleField(f.name) : path.toLowerCase()===q?'title_exact':'path',
                snippet: path,
                primary,
                targets: [primary],
                path,
                isPrivate: false,
                sortAt: '',
            })
        }
        const order = [
            'title_exact',
            'title_prefix',
            'title_partial',
            'path',
            'url',
            'description',
            'summary',
            'body',
            'snapshot',
        ]
        items.sort(
            (a, b) =>
                order.indexOf(a.hitField) - order.indexOf(b.hitField) ||
                b.sortAt.localeCompare(a.sortAt) ||
                a.id.localeCompare(b.id),
        )
        const total = items.length
        const start = (page - 1) * pageSize
        return {
            q: qRaw,
            page,
            pageSize,
            total,
            mode: 'fulltext',
            index: { pending: 0, ready: 0, failed: 0, skipped: 0, status: 'idle' },
            results: items.slice(start, start + pageSize),
        }
    }

    // ---------- 书签写操作 ----------
    if (method === 'POST' && path === '/bookmarks/batch-move') {
        const body = (ctx.body ?? {}) as { ids?: string[]; folderId?: string }
        if (!Array.isArray(body.ids) || body.ids.length === 0 || !body.folderId) {
            return { error: 'invalid_request', hint: '需要 ids 与 folderId' }
        }
        if (!db.folders.some(f => f.id === body.folderId)) {
            return { error: 'invalid_target_folder', hint: '目标目录不存在或不可作为移动目标' }
        }
        const moves: Array<{ id: string; from: string; to?: string }> = []
        for (const id of body.ids) {
            const b = db.bookmarks.find(x => x.id === id)
            if (!b || b.folder_id === body.folderId) continue
            moves.push({ id, from: b.folder_id, to: body.folderId })
            b.folder_id = body.folderId
        }
        if (moves.length === 0) return { moved: 0, versionId: null, movedIds: [], requested: body.ids.length }
        const versionId = nid('ver')
        db.versions.unshift({
            id: versionId,
            session_id: null,
            kind: `批量移动 ${moves.length} 条`,
            reverted: 0,
            created_at: now(),
            actionCount: moves.length,
            moves,
        })
        return { moved: moves.length, versionId, movedIds: moves.map(m => m.id), requested: body.ids.length }
    }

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
        const existing = db.bookmarks.find(
            b => b.url_canonical.replace(/\/$/, '') === canon.replace(/\/$/, ''),
        )
        if (existing) {
            const materialized = Boolean((existing as DemoBookmark).materialized)
            // 与服务端返工 E1 同口径：隐藏私密不回传真实标题/ID
            if (existing.is_private === 1 && !privateVisibleIn(ctx)) {
                return {
                    duplicate: true,
                    private: true,
                    materialized,
                    title: materialized ? '已在资料库' : '已收藏（私密）',
                    id: '',
                }
            }
            return { ...existing, duplicate: true, materialized }
        }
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

    if (method === 'POST' && /^\/bookmarks\/[\w-]+\/click$/.test(path)) return { ok: true }

    // D108 / D246：一键归档范围内全部确认失效书签——folderId = 目录子树，与检测同口径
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
        // D145 parity：真实服务端按第一层容器名过滤范围；mock 同用 shared 解析，不另写口径
        if (ctx.html) {
            const param = ctx.query.get('scope')
            const scope = param === 'bar' || param === 'other' ? param : 'all'
            const total = filterItemsByRootScope(parseNetscapeBookmarks(ctx.html), scope).length
            if (total > 0) return { imported: total, skipped_duplicate: 0, skipped_invalid: 0, total }
        }
        const n = (ctx.html?.match(/<a\s/g) ?? []).length || 18
        return { imported: n, skipped_duplicate: 2, skipped_invalid: 0, total: n + 2 }
    }

    if (method === 'POST' && path === '/bookmarks/reset-library') {
        // D148 parity：真实端点有 confirm 闸；mock 同样拒绝无确认的清空
        const body = (ctx.body ?? {}) as { confirm?: boolean }
        if (body.confirm !== true) return { error: 'confirm_required' }
        const bookmarks = db.bookmarks.length
        const folders = db.folders.filter(f => f.is_system_inbox !== 1).length
        db.bookmarks = []
        db.folders = db.folders.filter(f => f.is_system_inbox === 1)
        return { bookmarks, folders, materials: 0, identities: 0, backup: 'mock-pre-reset.json' }
    }
    return undefined
}
