import type { Bookmark, MaterialDetail, MaterialRow } from '../../api'
import { type MockMaterial, type DemoBookmark, db, now, type MockCtx } from '../db'
import { privateVisibleIn, subtreeIds } from '../helpers'

    // ---------- D61 资料库 ----------
const materialRow = (m: MockMaterial, detail: boolean): MaterialRow | MaterialDetail | null => {
    const b = db.bookmarks.find(x => x.id === m.bookmark_id)
    if (!b) return null
    const cache = (b as Bookmark & { cache?: { l1_summary?: string | null; l1_tags?: string[] } }).cache
    const folder = db.folders.find(f => f.id === b.folder_id)
    const base: MaterialRow = {
        id: m.id,
        bookmark_id: b.id,
        type: m.type,
        category: m.category,
        title: b.title,
        url_canonical: b.url_canonical,
        url_raw: b.url_raw,
        favicon_url: b.favicon_url,
        folder_id: b.folder_id,
        folder_name: folder?.name ?? null,
        added_at: b.added_at,
        l1_summary: cache?.l1_summary ?? null,
        l1_tags: cache?.l1_tags ?? [],
        l2_len: m.textLen,
        snapshot_count: 0,
        cover_url: null,
        cover_mime: m.cover ? 'image/svg+xml' : null,
        has_cover: m.cover,
        signals: m.signals,
        meta: {},
        created_at: m.created_at,
        // 书签 mock 仍用 boolean；列表/详情 DTO 只暴露 numeric 0/1，兼容旧 HMR 材料字段。
        materialized: ((b as DemoBookmark).materialized ?? m.materialized) ? 1 : 0,
    }
    if (!detail) return base
    // 演示正文：文章给生成段；视频/图片仅元数据（与服务端语义一致）
    const body =
        m.type === 'article' && m.textLen > 0
            ? `${cache?.l1_summary ?? b.title}。\n\n这是一段演示正文：资料库条目引用内容缓存，不在条目内复制全文。真机上此处展示扩展就地捕获（或服务端补漏抓取）的正文文本，上限 2 万字。`.repeat(
                  3,
              )
            : null
    return { ...base, is_private: b.is_private, l2_text: body }
}

export function handleMaterials(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/materials') {
        const type = ctx.query.get('type') ?? ''
        const q = (ctx.query.get('q') ?? '').trim().toLowerCase()
        const all = db.materials
            .filter(m => m.status !== 'dismissed')
            .map(m => materialRow(m, false))
            .filter((r): r is MaterialRow => r !== null)
            .filter(r => {
                const b = db.bookmarks.find(x => x.id === r.bookmark_id)
                return privateVisibleIn(ctx) || b?.is_private !== 1
            })
        const counts = {
            total: all.length,
            article: all.filter(r => r.type === 'article').length,
            video: all.filter(r => r.type === 'video').length,
            image: all.filter(r => r.type === 'image').length,
        }
        const filtered = all
            .filter(r => (type ? r.type === type : true))
            .filter(r => {
                if (ctx.query.get('uncategorized') === '1') return r.category === null
                const category = ctx.query.get('category') ?? ''
                if (!category) return true
                return r.category === category || (r.category ?? '').startsWith(`${category}/`)
            })
            .filter(r => (q ? `${r.title} ${r.url_canonical} ${r.l1_summary ?? ''}`.toLowerCase().includes(q) || r.l1_tags.some(tag => tag.toLowerCase().includes(q)) : true))
            .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        const limit = Math.min(200, Math.max(1, Math.trunc(Number(ctx.query.get('limit')) || 10)))
        const offset = Math.max(0, Math.trunc(Number(ctx.query.get('offset')) || 0))
        return { items: filtered.slice(offset, offset + limit), counts, total: filtered.length }
    }

    if (method === 'GET' && path === '/materials/facets') {
        // 分面统计（演示态）：AI 分类树计数 + AI 标签频次榜，从 mock 材料实时聚合。
        // G parity：与服务端 materialFacets(includePrivate) 同口径——私密隐藏时计数不含私密条目，
        // 否则「未分类 = 全部 − Σ分类」推导会与列表对不上
        const hidePrivate = !privateVisibleIn(ctx)
        const catMap = new Map<string, number>()
        const tagMap = new Map<string, number>()
        for (const m of db.materials) {
            if (m.status === 'dismissed') continue
            const b = db.bookmarks.find(x => x.id === m.bookmark_id)
            if (!b || (hidePrivate && b.is_private === 1)) continue
            if (m.category) catMap.set(m.category, (catMap.get(m.category) ?? 0) + 1)
            const tags = (b as Bookmark & { cache?: { l1_tags?: string[] } })?.cache?.l1_tags ?? []
            for (const t of tags) tagMap.set(t, (tagMap.get(t) ?? 0) + 1)
        }
        return {
            categories: [...catMap.entries()]
                .map(([category, count]) => ({ category, count }))
                .sort((a, b) => b.count - a.count),
            tags: [...tagMap.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count),
        }
    }

    // D136：已移出清单与恢复（与真实服务端同口径；静态段先于 /materials/:id）
    if (method === 'GET' && path === '/materials/dismissed') {
        const items = db.materials
            .filter(m => m.status === 'dismissed')
            .map(m => {
                const b = db.bookmarks.find(x => x.id === m.bookmark_id)
                return {
                    id: m.id,
                    bookmark_id: m.bookmark_id,
                    type: m.type,
                    category: m.category,
                    title: b?.title ?? '(书签已删除)',
                    url_raw: b?.url_raw ?? '',
                    updated_at: m.dismissed_at ?? m.created_at,
                }
            })
            .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
        return { items }
    }
    if (method === 'POST' && seg[0] === 'materials' && seg.length === 3 && seg[2] === 'reinstate') {
        const m = db.materials.find(x => x.id === seg[1])
        if (!m || m.status !== 'dismissed') return { error: 'not_found' }
        m.status = 'active'
        delete m.dismissed_at
        // remove 策略：书签重新隐藏（与真实 anchorConvertedBookmark 同语义）
        if (db.materialBookmarkPolicy === 'remove') {
            const b = db.bookmarks.find(x => x.id === m.bookmark_id) as DemoBookmark | undefined
            if (b) b.materialized = true
            m.materialized = 1
        }
        return { ok: true }
    }

    if (method === 'GET' && seg[0] === 'materials' && seg.length === 2) {
        const m = db.materials.find(x => x.id === seg[1])
        const row = m ? materialRow(m, true) : null
        return row ?? undefined
    }

    // D167 查看凭证签发（演示态）：稳定文档 URL 无查询参数（8 小时口径与真实 Cookie 凭证一致）
    if (method === 'GET' && seg[0] === 'materials' && seg.length === 3 && seg[2] === 'view-link') {
        const m = db.materials.find(x => x.id === seg[1]) ?? db.materials[0]
        if (!m) return { error: 'not_found' }
        return {
            url: `/materials/${m.id}/view`,
            expiresAt: Date.now() + 8 * 3600_000,
        }
    }

    if (method === 'DELETE' && seg[0] === 'materials' && seg.length === 2) {
        const m = db.materials.find(x => x.id === seg[1])
        if (!m || m.status === 'dismissed') return { error: 'not_found' }
        // D136 对齐真实 D100 一步移出：软删资料 + 隐藏态书签同动作回原目录（此前 mock 硬删且要求先恢复，比真实更严格）
        const b = db.bookmarks.find(x => x.id === m.bookmark_id) as DemoBookmark | undefined
        const wasMaterialized = Boolean(b?.materialized)
        if (wasMaterialized && b) {
            b.materialized = false
            m.materialized = 0
        }
        m.status = 'dismissed'
        m.dismissed_at = now()
        return { ok: true, restoredBookmark: wasMaterialized }
    }

    // D91：恢复只改变书签可见性，资料保留；用户直接操作不改批次版本的撤销状态。
    if (method === 'POST' && seg[0] === 'materials' && seg.length === 3 && seg[2] === 'restore') {
        const m = db.materials.find(x => x.id === seg[1])
        if (!m) return { error: 'not_found' }
        const b = db.bookmarks.find(x => x.id === m.bookmark_id) as DemoBookmark | undefined
        if (!b || (b.is_private === 1 && !privateVisibleIn(ctx))) return { error: 'not_found' }
        if (materialRow(m, false)?.materialized !== 1) return { error: 'already_bookmark' }
        b.materialized = false
        m.materialized = 0
        return { ok: true }
    }

    if (method === 'POST' && seg[0] === 'materials' && seg[2] === 'reformat') {
        return db.materials.some(m => m.id === seg[1]) ? { state: 'clean' } : { error: 'not_found' }
    }

    // D240：MCP 待确认删除（演示态与真实端同契约）
    if (method === 'GET' && path === '/mcp/pending-deletes') {
        return { items: db.mcpPendingDeletes, total: db.mcpPendingDeletes.length }
    }
    if (method === 'POST' && seg[0] === 'mcp' && seg[1] === 'pending-deletes' && seg.length === 4) {
        const item = db.mcpPendingDeletes.find(x => x.id === seg[2])
        if (!item) return { error: 'not_found', hint: '待确认删除不存在或已处理。' }
        if (seg[3] === 'dismiss') {
            db.mcpPendingDeletes = db.mcpPendingDeletes.filter(x => x.id !== item.id)
            return { ok: true }
        }
        if (seg[3] === 'confirm') {
            if (item.kind === 'bookmark') {
                const bm = db.bookmarks.find(b => b.id === item.target_id)
                if (bm?.is_private === 1) return { error: 'private_bookmark', hint: '私密书签不能通过 MCP 删除。' }
                db.bookmarks = db.bookmarks.filter(b => b.id !== item.target_id)
            } else {
                const ids = subtreeIds(item.target_id)
                if (db.bookmarks.some(b => ids.has(b.folder_id) && b.is_private === 1)) {
                    return { error: 'private_bookmark', hint: '目录内含私密书签，不能通过 MCP 删除。' }
                }
                db.folders = db.folders.filter(f => !ids.has(f.id))
                db.bookmarks = db.bookmarks.filter(b => !ids.has(b.folder_id))
            }
            db.mcpPendingDeletes = db.mcpPendingDeletes.filter(x => x.id !== item.id)
            return { ok: true, deleted: item }
        }
    }

    if (method === 'POST' && seg[0] === 'materials' && seg.length === 3 && seg[2] === 'recapture') {
        const m = db.materials.find(x => x.id === seg[1])
        if (!m) return { error: 'not_found' }
        if (m.type === 'article') {
            m.textLen = Math.max(m.textLen, 2400) + 37 // 模拟新提取（演示：篇幅略增）
        }
        return { ok: true, textLength: m.type === 'article' ? m.textLen : 0 }
    }
    return undefined
}
