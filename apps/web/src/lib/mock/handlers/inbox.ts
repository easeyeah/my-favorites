import { type DemoBookmark, db, type MockCtx } from '../db'
import { suggestFolder, fname, applyMoves } from '../helpers'

export function handleInbox(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // ---------- 收纳盒 / 整理 / 回滚 ----------
    // ---------- 原型补齐端点（mock 演示态） ----------
    if (method === 'GET' && path === '/inbox/count') {
        const n = db.bookmarks.filter(b => b.folder_id === 'f-inbox').length
        return { count: n, ambiguous: Math.min(1, n) }
    }

    if (method === 'GET' && path === '/inbox/items') {
        const items = db.bookmarks
            .filter(b => b.folder_id === 'f-inbox')
            .map((b, i) => ({
                id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                added_at: b.added_at,
                is_private: b.url_canonical.includes('bank') ? 1 : 0,
                state: b.url_canonical.includes('bank') ? 'privacy_hold' : i % 4 === 0 ? 'ambiguous' : 'pending',
                confidence: i % 4 === 0 ? 0.41 : null,
                reason: null,
                attempts: i % 4 === 1 ? 2 : 0,
                suggestCategory: i % 4 === 0 ? '生活' : null,
                domainRuleFolderId: null,
            }))
        // D54：mock 收纳盒视图也要能演示「最近自动归位」区（去向目录名 + 理由 + 版本可撤销）
        const folderNameOf = (fid: string) => db.folders.find(x => x.id === fid)?.name ?? '未整理'
        // D91：转资料条目排首位，去向显示「资料库」
        const converted = db.bookmarks
            .filter(b => (b as DemoBookmark).materialized)
            .map(b => ({
                bookmark_id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                reason: null,
                updated_at: b.added_at,
                version_id: null,
                folder_name: null,
                materialized: 1,
                convert_version_id: 'ver-d91-convert',
            }))
        const normal = db.bookmarks
            .filter(b => b.folder_id !== 'f-inbox' && !b.archived_into && !(b as DemoBookmark).materialized)
            .map((b, i) => ({
                bookmark_id: b.id,
                title: b.title,
                url_canonical: b.url_canonical,
                reason: ['域名映射', '标题关键词', '域名映射', null, 'LLM 分类'][i] ?? null,
                updated_at: b.added_at,
                version_id: `v-demo-${i}`,
                folder_name: folderNameOf(b.folder_id),
            }))
        const placed = [...converted, ...normal]
        const placedLimit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('placedLimit')) || 10)))
        const placedOffset = Math.max(0, Math.trunc(Number(ctx.query.get('placedOffset')) || 0))
        return {
            items,
            placed: placed.slice(placedOffset, placedOffset + placedLimit),
            placedTotal: placed.length,
            ambiguousCount: items.filter(x => x.state === 'ambiguous').length,
        }
    }

    if (method === 'POST' && path === '/inbox/assign') {
        const { bookmarkId, folderId } = (ctx.body ?? {}) as { bookmarkId?: string; folderId?: string }
        const b = db.bookmarks.find(x => x.id === bookmarkId)
        if (b && folderId) b.folder_id = folderId
        return { ok: true }
    }

    if (method === 'POST' && path === '/inbox/retry') return { moved: 0, left: [] }

    if (method === 'POST' && path === '/inbox/process') {
        const inb = db.bookmarks.filter(b => b.folder_id === 'f-inbox')
        if (inb.length === 0) return { moved: 0, items: [] }
        const targets = inb.map(b => ({ b, to: suggestFolder(b) }))
        applyMoves(
            targets.map(({ b, to }) => ({ id: b.id, to })),
            '收纳盒自动归位',
        )
        const items = targets.map(({ b, to }) => ({ title: b.title, to: fname(to) }))
        return { moved: items.length, items }
    }
    return undefined
}
