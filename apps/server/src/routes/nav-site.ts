/**
 * 导航站公开页（根级 /s/:slug）：唯一公开实现路径——只渲染该站显式发布集合（红线④：永不展示
 * 快照内容），密码站走 POST 凭证 + 短期 HttpOnly cookie（绑定 slug + revision）。
 * 注意：/s/search（已关闭，410）必须先于 /s/:slug 注册。
 */
import type { Hono } from 'hono'
import { runAsUser, SELF_USER_ID } from '../db/tenancy'
import { verifyPasswordHash } from '../security/password'
import { loginRateLimited, recordLoginFailure, clearLoginFailures } from '../security/security'
import { NAV_ACCESS_COOKIE, navAccessCookieHeader, signNavAccess, verifyNavAccess } from '../security/nav-auth'
import { navData, renderNavHtml, renderPasswordPage, renderUnpublishedPage, type NavTemplate } from '../views/nav'
import { esc, clientKeyOf, type RouteContext } from './context'

export function mountNavSite(root: Hono, ctx: RouteContext): void {
    const { store, registry } = ctx

    // D134：公开页专属 CSP（全局基线刻意跳过 /s/，此前公开页完全无 CSP）。
    // 模板含内联搜索脚本/样式 → script/style 保留 unsafe-inline；外部脚本/插件/基址劫持仍被禁。
    // favicon 来自任意站点 → img-src 放开；javascript: 链接由渲染侧 isHttpUrl 白名单拦（CSP 不拦导航）。
    root.use('/s/*', async (c, next) => {
        await next()
        if (!c.res.headers.get('content-security-policy')) {
            c.header(
                'content-security-policy',
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src * data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
            )
        }
    })

    /** D134：Secure cookie 判定——反代终止 TLS 时服务端看到的是 http，
     * MF_TRUST_PROXY=1 时采信 X-Forwarded-Proto（与 clientKeyOf 采信 XFF 同一口径） */
    const requestIsHttps = (c: { req: { url: string; header: (n: string) => string | undefined } }): boolean => {
        if (process.env.MF_TRUST_PROXY === '1') {
            const proto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim()
            if (proto) return proto === 'https'
        }
        return new URL(c.req.url).protocol === 'https:'
    }

    // DEV-01：全局 /s/search 已关闭（曾可匿名搜全库，包括私密书签）。
    // 公开搜索必须携带站点标识：/s/:slug/search 且仅覆盖该站显式发布集合。
    root.get('/s/search', c => {
        return c.json(
            {
                error: 'endpoint_removed',
                hint: '公开搜索请访问具体站点：/s/<slug>/search；全库搜索需要登录 /api/v1/search',
            },
            410,
        )
    })

    // ---------- 导航站公开页（DEV-01：唯一实现路径；显式发布集合 + POST 密码凭证） ----------

    /** D67：公开站点路由到数据属主（云端 public_slugs 索引；自建恒 self 直查主库，行为不变） */
    const asSlugOwner = <T>(slug: string, fn: () => T): T => {
        const owner = registry.slugOwner(slug)
        return owner && owner !== SELF_USER_ID ? runAsUser(owner, fn) : fn()
    }

    /** 访问判定：站点已发布 且（无密码 或 持有效访问凭证——绑定 slug+revision） */
    const navAccessAllowed = (
        c: { req: { header: (n: string) => string | undefined } },
        site: NonNullable<ReturnType<typeof store.getNavSiteFull>>,
    ): boolean => {
        if (site.published !== 1) return false
        if (!site.password_hash) return true
        const cookie = c.req.header('cookie') ?? ''
        const match = new RegExp(`(?:^|;\\s*)${NAV_ACCESS_COOKIE(site.slug)}=([^;]+)`).exec(cookie)
        return verifyNavAccess(
            store,
            registry,
            site.slug,
            site.revision,
            match?.[1] ? decodeURIComponent(match[1]) : undefined,
        )
    }

    // 密码验证（POST）：独立于管理员登录的限速（key: nav:<slug>:<client>），
    // 成功签发短期 HttpOnly cookie；旧 ?p= 查询参数通道移除。
    root.post('/s/:slug/auth', async c => {
        const slug = c.req.param('slug')
        const site = asSlugOwner(slug, () => store.getNavSiteFull(slug))
        if (!site || site.published !== 1 || !site.password_hash) {
            return c.json({ error: 'not_found' }, 404)
        }
        const bodyForm = (await c.req.parseBody().catch(() => ({}))) as Record<string, unknown>
        const password = typeof bodyForm.password === 'string' ? bodyForm.password : ''
        const key = `nav:${site.slug}:${clientKeyOf(c)}`
        if (!password || loginRateLimited(key) || !(await verifyPasswordHash(password, site.password_hash))) {
            if (password) recordLoginFailure(key)
            c.header('content-type', 'text/html; charset=utf-8')
            c.header('cache-control', 'no-store')
            c.header('referrer-policy', 'no-referrer')
            return c.body(renderPasswordPage(site.title, site.slug, true), 401)
        }
        clearLoginFailures(key)
        const token = signNavAccess(store, registry, site.slug, site.revision)
        c.header('set-cookie', navAccessCookieHeader(site.slug, token, requestIsHttps(c)))
        c.header('cache-control', 'no-store')
        return c.redirect(`/s/${site.slug}`, 303)
    })

    // 公开站首页（模板 + 密码凭证；未发布站点显示占位说明，不回退全库数据）
    root.get('/s/:slug', c =>
        asSlugOwner(c.req.param('slug'), () => {
            const site = store.getNavSiteFull(c.req.param('slug'))
            if (!site) return c.json({ error: 'not_found' }, 404)
            c.header('cache-control', 'no-store') // 站点内容随发布范围变化，禁止中间缓存
            c.header('referrer-policy', 'no-referrer')
            c.header('content-type', 'text/html; charset=utf-8')
            if (site.published !== 1) {
                // DEV-01：存量站点缺少显式发布集合 → 待确认/不可公开（升级说明见 docs）
                return c.body(renderUnpublishedPage(site.title))
            }
            if (!navAccessAllowed(c, site)) {
                return c.body(renderPasswordPage(site.title, site.slug))
            }
            return c.body(
                renderNavHtml(navData(store, site.slug, site.title), {
                    // 原型 13：水印自建端可关（D12 全功能开放）；主题色/显示选项/自定义卡走站点 config
                    watermark: store.getNavSiteConfig(site.slug).watermark !== false,
                    template: (site.template as NavTemplate) ?? 'grid',
                    config: store.getNavSiteConfig(site.slug) as {
                        themeColor?: string
                        showSummary?: boolean
                        snapshotBadge?: boolean
                        customCards?: Array<{ title: string; url: string; desc?: string; favicon?: string }>
                    },
                }),
            )
        }),
    )

    // 站内搜索（q 全量转义；仅该站显式发布集合；密码站需有效凭证）
    root.get('/s/:slug/search', c =>
        asSlugOwner(c.req.param('slug'), () => {
            const site = store.getNavSiteFull(c.req.param('slug'))
            if (!site || site.published !== 1) return c.json({ error: 'not_found' }, 404)
            c.header('cache-control', 'no-store')
            c.header('referrer-policy', 'no-referrer')
            c.header('content-type', 'text/html; charset=utf-8')
            if (!navAccessAllowed(c, site)) {
                return c.body(renderPasswordPage(site.title, site.slug))
            }
            const q = c.req.query('q') ?? ''
            const items = store
                .navSiteItems(site.slug)
                .filter(
                    it =>
                        it.title.toLowerCase().includes(q.toLowerCase()) ||
                        it.url_raw.toLowerCase().includes(q.toLowerCase()),
                )
                .slice(0, 50)
            return c.body(
                `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(q)} - 搜索结果</title>
<style>
  :root { --bg:#f7f7f8; --text:#222; --muted:#888; --card:#fff; --border:#e5e5e8; }
  @media (prefers-color-scheme: dark) { :root { --bg:#161618; --text:#eee; --muted:#999; --card:#222225; --border:#333; } }
  body { margin:0 auto; max-width:720px; padding:40px 24px; background:var(--bg); color:var(--text);
         font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
  ul { list-style:none; padding:0; }
  li { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:12px 16px; margin:8px 0; }
  a { color:inherit; text-decoration:none; } a:hover { text-decoration:underline; }
  .back { color:var(--muted); font-size:13px; }
</style>
</head><body><h1>“${esc(q)}”的搜索结果</h1><ul>${items
                    .map(r => `<li><a href="${esc(r.url_raw)}">${esc(r.title)}</a></li>`)
                    .join('')}</ul><p><a class="back" href="/s/${esc(site.slug)}">← 返回</a></p></body></html>`,
            )
        }),
    )
}
