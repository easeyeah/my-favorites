/**
 * 内容与隐私：隐私规则下发 / 自定义 / 存量清理（A1-1、A1-5）、正文捕获上行与读取、
 * 站点图标回填（/favicon）。服务端补漏抓取端点已下线（§10⑮ 死端点清理：无任何调用方；
 * 正文补抓由资料扫描与显式转资料承担，漏抓找回由 D63 摘要兜底补扫承担）。
 * 红线②：任何读取 / 抓取前先过隐私判定（pipeline.serverDecide），不是可选步骤。
 */
import type { Hono } from 'hono'
import { captureRequest, isPrivacyDomain } from '@mf/shared'
import { resolveFavicon } from '../services/favicon'
import { ipCoveredByAllowlist } from '../security/fetch-guard'
import { privateVisible, type RouteContext } from './context'
import { trackOperationFinished } from '../services/analytics'

export function mountContent(api: Hono, ctx: RouteContext): void {
    const { store, pipeline, semantic, guardConfig } = ctx

    // ---------- A1-1 隐私规则下发（扩展端同步本地） ----------
    api.get('/privacy/rules', c => c.json(store.privacyRules()))

    api.post('/privacy/rules', async c => {
        // 用户自定义隐私规则（追加/删除自定义项；内置项不可删）
        const body = (await c.req.json().catch(() => ({}))) as {
            add?: string[]
            remove?: string[]
            /** 规则变化后是否清理存量内容（默认清理；界面需先展示清理范围） */
            purgeExisting?: boolean
        }
        for (const p of body.add ?? []) {
            if (typeof p === 'string' && p.length > 0 && p.length <= 253)
                store.addPrivacyPattern(p.trim().toLowerCase())
        }
        for (const p of body.remove ?? []) {
            if (typeof p === 'string') store.removePrivacyPattern(p.trim().toLowerCase())
        }
        // A1-5：规则变化后清理存量（正文/摘要/关键词/向量/快照）；
        // 已发送给第三方的数据无法追回（界面需说明）
        let purged: { bookmarks: number; snapshots: number } | null = null
        if (body.purgeExisting !== false) {
            purged = store.purgeContentForPrivacyRules(url =>
                isPrivacyDomain(url, { patterns: store.privacyPatterns() }),
            )
        }
        return c.json({ ...store.privacyRules(), purged })
    })

    // ---------- F2.1 内容捕获上行 ----------
    api.post('/content/capture', async c => {
        const parsed = captureRequest.safeParse(await c.req.json().catch(() => null))
        if (!parsed.success) {
            return c.json({ error: 'invalid_request', detail: parsed.error.issues }, 400)
        }
        const bm = store.getBookmark(parsed.data.bookmarkId)
        if (!bm) return c.json({ error: 'not_found' }, 404)
        const result = await pipeline.capture({
            bookmarkId: bm.id,
            l2Text: parsed.data.l2Text,
            description: parsed.data.description,
            faviconDataUrl: parsed.data.faviconDataUrl,
            ogImage: parsed.data.ogImage,
            urlForPrivacyCheck: bm.url_canonical,
        })
        void semantic.embedBookmark(bm.id) // 语义索引（fire-and-forget）
        return c.json(result)
    })

    // DEV-02：内容读取先从书签对象授权（存在性 + 私密可见性），再读缓存；
    // 不存在与不允许读取返回同一 404（避免泄露"对象存在"这一元数据）
    api.get('/content/:bookmarkId', c => {
        const bm = store.getBookmark(c.req.param('bookmarkId'))
        if (!bm || bm.archived_into) return c.json({ error: 'not_found' }, 404)
        if (bm.is_private && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        const cache = store.getCache(c.req.param('bookmarkId'))
        if (!cache) return c.json({ error: 'not_found' }, 404)
        return c.json(cache)
    })

    // ---------- 站点原始图标（favicon）回填 ----------
    // 前端 SiteIcon 对缺图书签异步调用；成功后以 data URL 持久化到 bookmarks.favicon_url，
    // 与扩展快照捕获通道同字段同语义——一次获取，列表/导航站/新标签页全部复用
    api.get('/favicon', async c => {
        const started = Date.now()
        const url = c.req.query('url') ?? ''
        let parsed: URL | null = null
        try {
            parsed = new URL(url)
        } catch {
            parsed = null
        }
        if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            return c.json({ error: 'invalid_url' }, 400)
        }
        const bm = store.findByCanonical(parsed.toString()) ?? store.findByCanonical(url)
        if (bm?.favicon_url) return c.json({ favicon_url: bm.favicon_url })
        // 红线②：隐私域名/私密书签不向站点发起取图请求（探测即泄露"该域名在册"）。
        // 与死链探测同规则的唯一例外：部署显式 allowlist 且目标为字面内网 IP（NAS 自有服务需要图标）
        const decision = pipeline.serverDecide('server_fetch', url, {
            isPrivateBookmark: bm?.is_private === 1,
        })
        if (!decision.allowed && !ipCoveredByAllowlist(parsed.hostname.replace(/^\[|\]$/g, ''), guardConfig)) {
            trackOperationFinished(store, 'favicon', Date.now() - started, false, { errorCode: 'privacy_blocked' })
            return c.json({ favicon_url: null, reason: `privacy_${decision.reason}` })
        }
        const icon = await resolveFavicon(url, guardConfig)
        if (icon && bm) store.updateBookmark(bm.id, { favicon_url: icon })
        trackOperationFinished(store, 'favicon', Date.now() - started, Boolean(icon), icon ? undefined : { errorCode: 'not_found' })
        return c.json({ favicon_url: icon })
    })
}
