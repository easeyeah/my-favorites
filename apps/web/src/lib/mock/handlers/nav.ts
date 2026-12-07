import { db, nid, type MockCtx } from '../db'

export function handleNav(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/nav/sites') return db.sites

    if (method === 'GET' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3)
        return db.siteDetail[seg[2] ?? '']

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
    if (method === 'POST' && path === '/nav/publish') {
        const body = (ctx.body ?? {}) as { title: string; template: string; password?: string; folderIds: string[] }
        const existing = db.sites[0]
        const slug = existing?.slug ?? nid('s').slice(-8)
        const count = db.bookmarks.filter(
            b => (body.folderIds ?? []).includes(b.folder_id) && b.is_private !== 1 && b.status !== 'archived',
        ).length
        db.sites = [
            { slug, title: body.title, template: body.template, published: 1, revision: (existing?.revision ?? 0) + 1 },
        ]
        db.siteDetail[slug] = {
            slug,
            title: body.title,
            template: body.template,
            published: 1,
            revision: (existing?.revision ?? 0) + 1,
            hasPassword: Boolean(body.password),
            scope: { folderIds: body.folderIds },
            itemCount: count,
        }
        return { slug, url: `/s/${slug}`, itemCount: count, published: true }
    }

    if (method === 'PATCH' && seg[0] === 'nav' && seg[1] === 'sites' && seg.length === 3) {
        const slug = seg[2] ?? ''
        const body = (ctx.body ?? {}) as { template?: string }
        const s = db.sites.find(x => x.slug === slug)
        if (s && body.template) s.template = body.template
        if (db.siteDetail[slug] && body.template) db.siteDetail[slug].template = body.template
        return { ok: true }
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
