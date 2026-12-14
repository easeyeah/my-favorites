/**
 * 导航站管理面（/api/v1/nav/*）：预览数据、站点化投影（D30/D31）、发布 / 下线 / 站点配置。
 * 默认私有：发布必须显式给出书签或目录集合（DEV-01）；公开渲染在 ./nav-site.ts。
 */
import type { Hono } from 'hono'
import { isHttpUrl } from '@mf/shared'
import { Store } from '../db/store'
import { currentUserId } from '../db/tenancy'
import { analyzeSiteProjection, type SiteProjection } from '../services/site-analysis'
import { hashPassword } from '../security/password'
import {
    NAV_TEMPLATES,
    NAV_SEARCH_ENGINES,
    NAV_THEME_COLOR_RE,
    type NavData,
    type NavTemplate,
} from '../views/nav'
import { clientKeyOf, type RouteContext } from './context'

/**
 * D164：config 写入校验（写侧收口，渲染侧 themeColor 白名单只是纵深防御）。
 * 已知键按枚举/布尔校验，未知键忽略（向前兼容 F4.9 模板 DSL）；customCards 同 here 校验。
 */
function validateNavConfig(config: Record<string, unknown>): string | null {
    // D169：非对象（字符串/数组/null）同样拒绝——否则整包原样落库，读侧拿到非对象 config
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return 'config 需为对象'
    const themeColor = config.themeColor
    if (
        themeColor !== undefined &&
        themeColor !== null &&
        (typeof themeColor !== 'string' || !NAV_THEME_COLOR_RE.test(themeColor))
    ) {
        return 'themeColor 需为 #RRGGBB 十六进制色值'
    }
    const enumChecks: Array<[string, readonly string[]]> = [
        ['themeMode', ['system', 'light', 'dark']],
        ['groupSort', ['natural', 'alpha', 'click']],
        ['itemSort', ['alpha', 'click', 'added']],
        ['searchEngine', Object.keys(NAV_SEARCH_ENGINES)],
    ]
    for (const [key, allowed] of enumChecks) {
        const v = config[key]
        if (v !== undefined && !allowed.includes(v as string)) {
            return `${key} 需为 ${allowed.join(' / ')} 之一`
        }
    }
    for (const key of ['showSummary', 'snapshotBadge', 'watermark', 'showTopCards', 'semanticSearch', 'showClock']) {
        const v = config[key]
        if (v !== undefined && typeof v !== 'boolean') return `${key} 需为布尔值`
    }
    // D134：自定义卡是公开页唯一允许任意 URL 的手动例外——必须 http(s)，
    // 否则属主可写入 javascript: href 渲染进公开页（对第三方访问者的存储型 XSS 向量）
    const cards = config.customCards
    if (cards !== undefined) {
        const valid =
            Array.isArray(cards) &&
            cards.every(card => {
                if (!card || typeof card !== 'object') return false
                const c = card as { title?: unknown; url?: unknown; favicon?: unknown }
                if (typeof c.title !== 'string' || !isHttpUrl(c.url)) return false
                if (c.favicon !== undefined && c.favicon !== null) {
                    if (typeof c.favicon !== 'string') return false
                    if (!isHttpUrl(c.favicon) && !c.favicon.startsWith('data:image/')) return false
                }
                return true
            })
        if (!valid) return '自定义卡需要标题与 http(s) 链接（favicon 仅限 http(s) 或 data:image）'
    }
    return null
}

export function mountNav(api: Hono, ctx: RouteContext): void {
    const { store, registry } = ctx

    // ---------- F4 导航站（DEV-01：显式发布集合 + 确认计数 + 撤销发布） ----------
    api.get('/nav/data', c => {
        // 管理面预览：过滤私密/软归档（与公开渲染同一边界；不提供全库公开渲染）
        const folders = store.listFolders().filter(f => !f.is_system_inbox)
        const data: NavData = {
            title: '我的导航',
            groups: folders
                .map(f => ({
                    name: f.name,
                    items: store
                        .listBookmarks({ folderId: f.id, limit: 200 })
                        .filter(b => b.status !== 'archived' && b.is_private === 0)
                        .map(b => ({
                            title: b.title,
                            url: b.url_raw,
                            favicon: b.favicon_url,
                            dead: b.status === 'dead',
                            summary: (store.getCache(b.id)?.l1_summary as string | null) ?? null,
                            siteType: b.site_type ?? null,
                            hasSnapshot: store.hasSnapshot(b.id),
                        })),
                }))
                .filter(g => g.items.length > 0),
        }
        return c.json(data)
    })

    // ---------- D30/D31 站点化分析（切片 B：投影可随时重建） ----------
    api.post('/nav/projection/rebuild', c => {
        const projection = analyzeSiteProjection(store)
        store.saveProjection(projection)
        return c.json({ ok: true, counts: projection.counts, built_at: store.getProjection()?.built_at ?? null })
    })

    api.get('/nav/projection', c => {
        return c.json({ projection: store.getProjection() ?? null })
    })

    // 看名单 / 看明细（原型 13：站点化分析卡逐行钻取）
    api.get('/nav/projection/list', c => {
        const kind = c.req.query('kind') ?? 'sites'
        const projection = store.getProjection() as SiteProjection | undefined
        if (!projection) return c.json({ error: 'projection_not_built' }, 404)
        if (kind === 'sites' || kind === 'upgraded') {
            const rows = (projection.sites ?? [])
                .filter(s => (kind === 'upgraded' ? s.upgraded : true))
                .map(s => ({
                    domain: s.domain,
                    title: s.title,
                    url: s.url,
                    upgraded: s.upgraded,
                    count: s.bookmarkIds.length,
                }))
            return c.json({ rows })
        }
        if (kind === 'refs') return c.json({ rows: projection.refs ?? [] })
        if (kind === 'merged') return c.json({ rows: projection.merged ?? [] })
        if (kind === 'content') {
            return c.json({ rows: store.listBySiteType('content', 500) })
        }
        return c.json({ error: 'invalid_kind' }, 400)
    })

    api.get('/nav/sites', c => c.json(store.navSites()))

    /**
     * 发布（新建或更新）。默认私有：必须显式提供 folderIds/bookmarkIds 至少一项。
     * 返回 itemCount（“将公开 N 项”确认页数据源）；仅元数据/摘要进入公开响应。
     * D169：可带 config（管理台单一保存——发布范围与外观一次落库，不再分两次请求）；
     * 校验前置在建站壳之前，非法 config 不留任何痕迹。
     */
    api.post('/nav/publish', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            slug?: string
            title?: string
            template?: string
            password?: string | null
            folderIds?: string[]
            bookmarkIds?: string[]
            config?: Record<string, unknown>
        }
        if (body.config !== undefined) {
            const cfgErr = validateNavConfig(body.config)
            if (cfgErr) return c.json({ error: 'invalid_nav_config', hint: cfgErr }, 400)
        }
        const template = NAV_TEMPLATES.includes(body.template as NavTemplate) ? (body.template as NavTemplate) : 'grid'
        const passwordHash =
            body.password === null ? null : body.password ? (await hashPassword(body.password)).hash : undefined // undefined = 保持原密码（仅更新范围/模板）
        let slug = body.slug ?? ''
        if (slug) {
            const site = store.getNavSiteFull(slug)
            if (!site) return c.json({ error: 'site_not_found' }, 404)
        } else {
            // 加密随机 slug + 唯一冲突重试
            do {
                slug = Store.newNavSlug()
            } while (store.getNavSiteFull(slug) !== undefined)
            store.saveNavSite(slug, body.title ?? '我的导航')
        }
        try {
            const { itemCount } = store.publishNavSite(
                slug,
                { folderIds: body.folderIds ?? [], bookmarkIds: body.bookmarkIds ?? [] },
                {
                    title: body.title,
                    template,
                    passwordHash,
                },
            )
            if (body.config !== undefined) store.setNavSiteConfig(slug, body.config)
            const site = store.getNavSiteFull(slug)!
            store.audit('nav.published', `发布导航站 /s/${slug}（公开 ${itemCount} 项）`, clientKeyOf(c))
            // D67：登记 slug → 数据属主（云端 /s/:slug 借此路由到用户库；自建恒 self）
            registry.setSlugOwner(slug, currentUserId())
            return c.json(
                {
                    slug,
                    url: `/s/${slug}`,
                    template,
                    itemCount,
                    revision: site.revision,
                    published: site.published === 1,
                },
                body.slug ? 200 : 201,
            )
        } catch (err) {
            if (String(err).includes('empty_publication_scope')) {
                // 未选择任何内容：拒绝发布并回滚新建的空站点（默认私有红线）
                if (!body.slug) {
                    store.deleteNavSiteRow(slug)
                }
                return c.json({ error: 'empty_publication_scope', hint: '发布前必须显式选择书签或目录' }, 400)
            }
            if (String(err).includes('inbox_not_publishable')) {
                // D134：收纳盒永不公开（服务端强制，不再只靠 web 过滤）
                if (!body.slug) {
                    store.deleteNavSiteRow(slug)
                }
                return c.json({ error: 'inbox_not_publishable', hint: '收纳盒内容不能发布到公开导航站' }, 400)
            }
            throw err
        }
    })

    api.post('/nav/sites/:slug/unpublish', c => {
        const slug = c.req.param('slug')
        const ok = store.unpublishNavSite(slug)
        if (!ok) return c.json({ error: 'not_found' }, 404)
        registry.deleteSlug(slug)
        store.audit('nav.unpublished', `下线导航站 /s/${slug}`, clientKeyOf(c))
        return c.json({ unpublished: true })
    })

    // D164（A6）：删除站点——站点行 + 发布集合行清除 + slug 索引删除（公开链接立即失效）。
    // 已发布站点允许直接删（删除即下线）；与撤销发布（保留行）是两个动作。
    api.delete('/nav/sites/:slug', c => {
        const slug = c.req.param('slug')
        const ok = store.deleteNavSiteFull(slug)
        if (!ok) return c.json({ error: 'not_found' }, 404)
        registry.deleteSlug(slug)
        store.audit('nav.deleted', `删除导航站 /s/${slug}`, clientKeyOf(c))
        return c.json({ deleted: true })
    })

    // 站点配置回显（管理面；password_hash 不回传，只回传是否有密码）。
    // D164（C3）：clicks = 该站条目的公开+应用内点击求和（发布效果可见）。
    api.get('/nav/sites/:slug', c => {
        const site = store.getNavSiteFull(c.req.param('slug'))
        if (!site) return c.json({ error: 'not_found' }, 404)
        const scope = store.navSiteScope(site.slug)
        const items = store.navSiteItems(site.slug)
        const clicks = [...store.bookmarkClickCounts(items.map(i => i.id)).values()].reduce((s, n) => s + n, 0)
        return c.json({
            slug: site.slug,
            title: site.title,
            template: site.template,
            hasPassword: site.password_hash !== null,
            published: site.published === 1,
            revision: site.revision,
            scope,
            config: store.getNavSiteConfig(site.slug),
            itemCount: items.length,
            clicks,
        })
    })

    /**
     * PATCH 以完整当前配置为基线：缺字段保持原值；password 显式 null 才移除；
     * 只改 title 不再丢失密码/模板（修复 E02）。
     */
    api.patch('/nav/sites/:slug', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            title?: string
            template?: string
            password?: string | null
            /** 原型 13：主题色/搜索引擎/显示选项/水印/自定义卡/包含资料站（整体替换语义） */
            config?: Record<string, unknown>
        }
        const site = store.getNavSiteFull(c.req.param('slug'))
        if (!site) return c.json({ error: 'not_found' }, 404)
        const passwordHash =
            body.password === null ? null : body.password ? (await hashPassword(body.password)).hash : undefined
        store.updateNavSite(c.req.param('slug'), {
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.template && NAV_TEMPLATES.includes(body.template as NavTemplate)
                ? { template: body.template }
                : {}),
            ...(passwordHash !== undefined ? { passwordHash } : {}),
        })
        if (body.config !== undefined) {
            // D164：已知键枚举/布尔/themeColor/customCards 统一写侧校验（失败可解释 D102⑤）
            const cfgErr = validateNavConfig(body.config)
            if (cfgErr) {
                return c.json({ error: 'invalid_nav_config', hint: cfgErr }, 400)
            }
            store.setNavSiteConfig(c.req.param('slug'), body.config)
        }
        const updated = store.getNavSiteFull(c.req.param('slug'))!
        return c.json({
            slug: updated.slug,
            title: updated.title,
            template: updated.template,
            hasPassword: updated.password_hash !== null,
            published: updated.published === 1,
            revision: updated.revision,
            config: store.getNavSiteConfig(c.req.param('slug')),
        })
    })

    // DEV-01：匿名全库搜索已关闭。公开搜索一律 /s/:slug/search（限定站点发布集合，
    // 且受该站密码凭证约束）；私有搜索走已鉴权 /api/v1/search。
}
