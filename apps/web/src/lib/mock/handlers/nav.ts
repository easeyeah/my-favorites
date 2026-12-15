import { db, nid, type MockCtx } from '../db'
import { hostOf, navScopeFolders, navScopeItems, navScopeStats } from '../helpers'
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

    // D171：发布前预览——按同口径范围求值渲染一份简版公开页（真实端是与公开页同一渲染器的完整 HTML；
    // 版式示意以「演示预览」标注，主题色 / 明暗 / 摘要开关 / 水印开关如实生效）
    if (method === 'POST' && path === '/nav/preview') {
        const body = (ctx.body ?? {}) as {
            title?: string
            config?: { themeColor?: string; themeMode?: string; showSummary?: boolean; watermark?: boolean }
            scopeMode?: string
            folderIds?: string[]
            excludeFolderIds?: string[]
        }
        const esc = (s: string) =>
            s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
        const accent = /^#[0-9a-fA-F]{6}$/.test(body.config?.themeColor ?? '') ? body.config!.themeColor! : '#4f6ef7'
        const items = navScopeItems(body)
        const paths = new Map<string, string>()
        const groups = navScopeFolders(body, items).map(g => {
            const path = g.parentId ? paths.get(g.parentId) + ' / ' + g.name : g.name
            paths.set(g.folderId, path)
            return [path, g.items] as const
        })
        const title = body.title?.trim() || '我的导航'
        const dark = body.config?.themeMode === 'dark'
        return `<!doctype html>
<html lang="zh-CN" data-theme="${dark ? 'dark' : 'system'}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>
  :root { --bg:#f7f7f8; --text:#222; --muted:#888; --card:#fff; --border:#e5e5e8; --accent:${accent}; }
  :root[data-theme="dark"] { --bg:#161618; --text:#eee; --muted:#999; --card:#222225; --border:#333; }
  @media (prefers-color-scheme: dark) { :root[data-theme="system"] { --bg:#161618; --text:#eee; --muted:#999; --card:#222225; --border:#333; } }
  body { margin:0 auto; max-width:860px; padding:32px 20px; background:var(--bg); color:var(--text); font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
  h1 { font-size:20px; } h2 { font-size:15px; color:var(--accent); margin-top:28px; }
  ul { list-style:none; padding:0; display:grid; grid-template-columns:repeat(auto-fill,minmax(200px,1fr)); gap:8px; }
  li { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:10px 14px; }
  a { color:inherit; text-decoration:none; font-weight:600; }
  .host { color:var(--muted); font-size:11px; font-weight:400; margin-left:6px; }
  .sum { color:var(--muted); font-size:12px; margin:2px 0 0; }
  footer { color:var(--muted); font-size:12px; margin-top:32px; }
</style></head><body>
<h1>${esc(title)}</h1>
${groups
            .map(
                ([name, arr]) =>
                    `<h2>${esc(name)}</h2><ul>${arr
                        .map(
                            b =>
                                `<li><a href="${esc(b.url_raw)}">${esc(b.title)}</a><span class="host">${esc(hostOf(b.url_raw))}</span>${
                                    body.config?.showSummary === false
                                        ? ''
                                        : `<p class="sum">演示预览：${esc(hostOf(b.url_raw))} 的卡片与摘要示意</p>`
                                }</li>`,
                        )
                        .join('')}</ul>`,
            )
            .join('')}
${items.length === 0 ? '<p class="sum">当前范围没有可公开的书签。</p>' : ''}
${body.config?.watermark === false ? '' : '<footer>⚡ 由 <a href="https://github.com/easeyeah/my-favorites">my-favorites</a> 生成（演示预览）</footer>'}
</body></html>`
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
