/**
 * 导航站公开页（根级 /s/:slug）：唯一公开实现路径——只渲染该站显式发布集合（红线④：永不展示
 * 快照内容），密码站走 POST 凭证 + 短期 HttpOnly cookie（绑定 slug + revision）。
 * 注意：/s/search（已关闭，410）必须先于 /s/:slug 注册。
 * D164：+POST /s/:slug/click 匿名点击上报（只计数不落身份）；搜索 = 关键词 + 可选语义融合
 * （owner opt-in + 限速，降级如实）；搜索页带外搜引擎兜底链接。
 */
import type { Hono } from 'hono'
import { runAsUser, SELF_USER_ID } from '../db/tenancy'
import { verifyPasswordHash } from '../security/password'
import {
    loginRateLimited,
    recordLoginFailure,
    clearLoginFailures,
    rateLimitExceeded,
} from '../security/security'
import { NAV_ACCESS_COOKIE, navAccessCookieHeader, signNavAccess, verifyNavAccess } from '../security/nav-auth'
import {
    navData,
    renderNavHtml,
    renderPasswordPage,
    renderUnpublishedPage,
    NAV_SEARCH_ENGINES,
    NAV_SEARCH_RESULT_MAX,
    NAV_SEMANTIC_QUERY_MAX,
    type NavSiteConfig,
    type NavTemplate,
} from '../views/nav'
import { esc, clientKeyOf, type RouteContext } from './context'
import { trackAnonymousNavClick } from '../services/analytics'

/** D164 常数：公开点击配额（合法连点放行、脚本刷量可挡）/ 语义路径配额（含一次 embedding 出网，从严） */
const NAV_CLICK_RATE_MAX = 120
const NAV_SEMANTIC_RATE_MAX = 10

export function mountNavSite(root: Hono, ctx: RouteContext): void {
    const { store, registry, semantic } = ctx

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
            const cfg = store.getNavSiteConfig(site.slug) as NavSiteConfig
            return c.body(
                renderNavHtml(navData(store, site.slug, site.title, cfg), {
                    // 原型 13：水印自建端可关（D12 全功能开放）；D164 起主题三态/排序/搜索配置同走站点 config
                    watermark: cfg.watermark !== false,
                    template: (site.template as NavTemplate) ?? 'grid',
                    config: cfg,
                }),
            )
        }),
    )

    // D164 点击上报（C 切片）：匿名、只计数、零身份落库；越界 id 404 不泄露集合外存在性。
    // 热度与 D132 跨面计数同表累计——「常用」行从此吃全量真实热度。
    root.post('/s/:slug/click', c =>
        asSlugOwner(c.req.param('slug'), async () => {
            const slug = c.req.param('slug')
            const site = store.getNavSiteFull(slug)
            if (!site || site.published !== 1) return c.json({ error: 'not_found' }, 404)
            c.header('cache-control', 'no-store')
            if (!navAccessAllowed(c, site)) return c.json({ error: 'unauthorized' }, 401)
            if (rateLimitExceeded(`navclick:${slug}:${clientKeyOf(c)}`, NAV_CLICK_RATE_MAX)) {
                return c.json({ error: 'rate_limited' }, 429)
            }
            const body = (await c.req.text().then(t => JSON.parse(t) as unknown).catch(() => ({}))) as {
                bookmarkId?: unknown
            }
            const bookmarkId = typeof body.bookmarkId === 'string' ? body.bookmarkId : ''
            const scopeIds = new Set(store.navSiteItems(slug).map(i => i.id))
            if (!bookmarkId || !scopeIds.has(bookmarkId)) return c.json({ error: 'not_in_scope' }, 404)
            store.recordBookmarkClick(bookmarkId)
            // D213：匿名公开点击只计数，不归属站主账号（不计入任何账号活跃/书签打开事实）
            trackAnonymousNavClick(store)
            return c.json({ ok: true })
        }),
    )

    // 站内搜索（q 全量转义；仅该站显式发布集合；密码站需有效凭证）。
    // D164 B3：owner 显式开启 semanticSearch 且 embedding 可用时，关键词命中之上做语义融合
    // （第二梯队按余弦插入，去重；模式如实标注）。限速/未配 embedding/失败 → 纯关键词，不假报语义。
    root.get('/s/:slug/search', c =>
        asSlugOwner(c.req.param('slug'), async () => {
            const site = store.getNavSiteFull(c.req.param('slug'))
            if (!site || site.published !== 1) return c.json({ error: 'not_found' }, 404)
            c.header('cache-control', 'no-store')
            c.header('referrer-policy', 'no-referrer')
            c.header('content-type', 'text/html; charset=utf-8')
            if (!navAccessAllowed(c, site)) {
                return c.body(renderPasswordPage(site.title, site.slug))
            }
            const cfg = store.getNavSiteConfig(site.slug) as NavSiteConfig
            const q = (c.req.query('q') ?? '').trim()
            const ql = q.toLowerCase()
            const items = store.navSiteItems(site.slug)
            let results = items
                .filter(it => it.title.toLowerCase().includes(ql) || it.url_raw.toLowerCase().includes(ql))
                .slice(0, NAV_SEARCH_RESULT_MAX)
            let mode: 'keyword' | 'semantic' = 'keyword'
            if (
                cfg.semanticSearch === true &&
                q &&
                semantic.available() &&
                !rateLimitExceeded(`navsem:${site.slug}:${clientKeyOf(c)}`, NAV_SEMANTIC_RATE_MAX)
            ) {
                const qv = await semantic.embed(q.slice(0, NAV_SEMANTIC_QUERY_MAX))
                if (qv) {
                    const ranked = semantic.rankScoped(
                        items.map(i => i.id),
                        qv,
                        NAV_SEARCH_RESULT_MAX,
                    )
                    const kwIds = new Set(results.map(r => r.id))
                    const byId = new Map(items.map(i => [i.id, i]))
                    const semItems = ranked
                        .filter(r => !kwIds.has(r.id))
                        .map(r => byId.get(r.id))
                        .filter((it): it is (typeof items)[number] => it !== undefined)
                    results = [...results, ...semItems].slice(0, NAV_SEARCH_RESULT_MAX)
                    mode = 'semantic'
                }
            }
            const engine = NAV_SEARCH_ENGINES[cfg.searchEngine ?? 'bing']
            const extUrl = q ? `${engine.url}${encodeURIComponent(q)}` : null
            return c.body(
                `<!doctype html><html lang="zh-CN" data-theme="${cfg.themeMode ?? 'system'}"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(q)} - 搜索结果</title>
<style>
  :root { --bg:#f7f7f8; --text:#222; --muted:#888; --card:#fff; --border:#e5e5e8; --accent:#4f6ef7; }
  :root[data-theme="dark"] { --bg:#161618; --text:#eee; --muted:#999; --card:#222225; --border:#333; }
  @media (prefers-color-scheme: dark) { :root[data-theme="system"] { --bg:#161618; --text:#eee; --muted:#999; --card:#222225; --border:#333; } }
  body { margin:0 auto; max-width:720px; padding:40px 24px; background:var(--bg); color:var(--text);
         font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif; }
  ul { list-style:none; padding:0; }
  li { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:12px 16px; margin:8px 0; }
  a { color:inherit; text-decoration:none; } a:hover { text-decoration:underline; }
  .back { color:var(--muted); font-size:13px; }
  .mode { color:var(--muted); font-size:13px; }
  .ext { color:var(--accent); }
</style>
</head><body><h1>“${esc(q)}”的搜索结果</h1><p class="mode">${mode === 'semantic' ? '关键词 + 语义排序' : '关键词匹配'}</p><ul>${results
                    .map(r => `<li><a href="${esc(r.url_raw)}">${esc(r.title)}</a></li>`)
                    .join('')}</ul><p><a class="back" href="/s/${esc(site.slug)}">← 返回</a>${
                    extUrl
                        ? ` · 站内没有想要的？<a class="ext" href="${esc(extUrl)}" rel="noopener">在${engine.name}搜索“${esc(q)}” ↗</a>`
                        : ''
                }</p></body></html>`,
            )
        }),
    )
}
