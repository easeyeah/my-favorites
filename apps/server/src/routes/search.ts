/**
 * 统一检索路由（D175）。
 * GET /search/unified —— 已鉴权管理面；不扩大公开站 / MCP / 匿名权限。
 * 旧 GET /search 仍在 bookmarks 路由，契约不变。
 */
import type { Hono } from 'hono'
import { privateVisible, type RouteContext } from './context'
import {
    runUnifiedSearch,
    UNIFIED_SEARCH_DEFAULT_PAGE_SIZE,
    UNIFIED_SEARCH_MAX_PAGE_SIZE,
} from '../services/search/unified-search'

export function mountSearch(api: Hono, ctx: RouteContext): void {
    const { store, semantic } = ctx

    // 已转资料仍可访问原网址。点击时重新核对归属和可见性，不下发正文。
    api.get('/search/bookmarks/:id', c => {
        const b = store.getBookmark(c.req.param('id'))
        if (!b || b.archived_into || (b.is_private && !privateVisible(c))) return c.json({ error: 'not_found' }, 404)
        return c.json({ url: b.url_raw })
    })

    api.post('/search/snapshots/retry', c => {
        const queued = store.retrySnapshotIndex()
        if (queued) store.onSnapshotQueued?.()
        return c.json({ queued })
    })

    api.get('/search/unified', async c => {
        const q = c.req.query('q') ?? ''
        const requestedPage = Number(c.req.query('page'))
        const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1
        let pageSize =
            Number(c.req.query('pageSize') ?? UNIFIED_SEARCH_DEFAULT_PAGE_SIZE) || UNIFIED_SEARCH_DEFAULT_PAGE_SIZE
        pageSize = Math.min(Math.max(1, Math.floor(pageSize)), UNIFIED_SEARCH_MAX_PAGE_SIZE)
        const semanticOn = c.req.query('semantic') === '1'

        const body = await runUnifiedSearch(store, semantic, {
            q,
            page,
            pageSize,
            semantic: semanticOn,
            includePrivate: privateVisible(c),
        })
        return c.json(body)
    })
}
