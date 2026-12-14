import { db, nid, type MockCtx } from '../db'
import { navScopeStats } from '../helpers'
import type { NavSiteConfig } from '../../api'

export function handleNav(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/nav/sites') return db.sites

    if (method === 'GET' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3)
        return { clicks: 0, ...db.siteDetail[seg[2] ?? ''] }

    if (method === 'GET' && path === '/nav/projection') {
        return {
            projection: {
                built_at: new Date().toISOString(),
                counts: { sites: 12, refs: 3, merged: 8, upgraded: 2, content: 17 },
                sites: [
                    { domain: 'github.com', title: 'GitHub', url: 'https://github.com', upgraded: false, count: 4 },
                    { domain: 'figma.com', title: 'Figma', url: 'https://figma.com', upgraded: false, count: 1 },
                ],
                refs: [
                    { domain: 'developer.mozilla.org', title: 'MDN Web Docs', url: 'https://developer.mozilla.org' },
                ],
                merged: [{ domain: 'zhihu.com', siteTitle: '知乎', contentCount: 3 }],
                contentCount: 17,
            },
        }
    }

    if (method === 'POST' && path === '/nav/projection/rebuild') {
        return {
            ok: true,
            counts: { sites: 12, refs: 3, merged: 8, upgraded: 2, content: 17 },
            built_at: new Date().toISOString(),
        }
    }

    if (method === 'GET' && path === '/nav/projection/list') {
        const kind = ctx.query.get('kind') ?? 'sites'
        if (kind === 'content') {
            const rows = db.bookmarks
                .slice(0, 6)
                .map(b => ({ id: b.id, title: b.title, url_canonical: b.url_canonical, folder_id: b.folder_id }))
            return { rows }
        }
        return {
            rows: [{ domain: 'github.com', title: 'GitHub', url: 'https://github.com', upgraded: false, count: 4 }],
        }
    }

    // ---------- 导航站 ----------
    // D170：公开范围预览——与发布同一口径（navScopeStats），对应真实服务端 POST /nav/scope/preview
    if (method === 'POST' && path === '/nav/scope/preview') {
        return navScopeStats((ctx.body ?? {}) as { scopeMode?: string; folderIds?: string[]; excludeFolderIds?: string[] })
    }

    if (method === 'POST' && path === '/nav/publish') {
        const body = (ctx.body ?? {}) as {
            title: string
            template: string
            password?: string
            folderIds?: string[]
            scopeMode?: string
            excludeFolderIds?: string[]
            config?: NavSiteConfig
        }
        const existing = db.sites[0]
        const slug = existing?.slug ?? nid('s').slice(-8)
        const revision = (existing?.revision ?? 0) + 1
        // D169 parity：公开计数递归子目录；D170 parity：两种范围模式与服务端 navItemsInScope 同口径
        const stats = navScopeStats(body)
        const all = body.scopeMode === 'all'
        db.sites = [{ slug, title: body.title, template: body.template, published: 1, revision }]
        db.siteDetail[slug] = {
            slug,
            title: body.title,
            template: body.template,
            published: 1,
            revision,
            // D169：与真实服务端同口径——密码留空保持原值；config 随发布一并落库（此前直接丢弃）
            hasPassword: Boolean(body.password) || db.siteDetail[slug]?.hasPassword === true,
            scope: all
                ? { mode: 'all', excludeFolderIds: body.excludeFolderIds ?? [] }
                : { mode: 'custom', folderIds: body.folderIds ?? [] },
            itemCount: stats.itemCount,
            ...(body.config ? { config: body.config } : {}),
        }
        return { slug, url: `/s/${slug}`, template: body.template, itemCount: stats.itemCount, revision, published: true }
    }

    if (method === 'PATCH' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3) {
        const slug = seg[2] ?? ''
        const body = (ctx.body ?? {}) as {
            title?: string
            template?: string
            password?: string
            config?: Record<string, unknown>
        }
        const s = db.sites.find(x => x.slug === slug)
        const d = db.siteDetail[slug]
        // D169 parity：标题 / 模板 / 密码 / config 与真实服务端 PATCH 同口径（缺字段保持原值）
        for (const row of [s, d]) {
            if (!row) continue
            if (body.title !== undefined) row.title = body.title
            if (body.template) row.template = body.template
        }
        if (d) {
            if (body.password) d.hasPassword = true
            // D164：config 整体替换语义与服务端一致（演示桩同口径）
            if (body.config) d.config = body.config
        }
        return { ok: true }
    }

    // D164 A6：删除站点（列表与详情一并清除）
    if (method === 'DELETE' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3) {
        const slug = seg[2] ?? ''
        db.sites = db.sites.filter(x => x.slug !== slug)
        delete db.siteDetail[slug]
        return { deleted: true }
    }

    if (method === 'POST' && seg[0] === 'nav' && seg[1] === 'sites' && seg[3] === 'unpublish') {
        const slug = seg[2] ?? ''
        const s = db.sites.find(x => x.slug === slug)
        if (s) s.published = 0
        if (db.siteDetail[slug]) db.siteDetail[slug].published = 0
        return { ok: true }
    }
    return undefined
}
