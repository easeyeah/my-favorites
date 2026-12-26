/**
 * 站点图标回填汇聚点：按 host 复用、隐私前置、成功后回填同站书签。
 * GET /favicon 与后台补扫共用，避免每个入口各写一套。
 */
import type { Store } from '../db/store'
import { ipCoveredByAllowlist, type FetchGuardConfig } from '../security/fetch-guard'
import type { Pipeline } from './pipeline'
import { faviconHostOf, isDataFavicon, resolveFavicon } from './favicon'

export const FAVICON_SWEEP_BATCH = 4
export const FAVICON_RETRY_MS = 24 * 60 * 60 * 1000

export interface FaviconFillDeps {
    store: Store
    pipeline: Pipeline
    guardConfig: FetchGuardConfig
}

export interface FaviconFillResult {
    favicon_url: string | null
    reason?: string
}

function retryAt(now = Date.now()): string {
    return new Date(now + FAVICON_RETRY_MS).toISOString()
}

function applyHostFavicon(store: Store, host: string, icon: string): void {
    for (const bm of store.listFaviconBookmarks()) {
        if (faviconHostOf(bm.url_canonical) !== host && faviconHostOf(bm.url_raw) !== host) continue
        if (isDataFavicon(bm.favicon_url)) continue
        store.setBookmarkFavicon(bm.id, icon)
    }
}

function hostFetchTarget(
    store: Store,
    host: string,
    fallbackUrl: string,
): { url: string; isPrivate: boolean } | null {
    const rows = store.listFaviconBookmarks().filter(
        bm => faviconHostOf(bm.url_canonical) === host || faviconHostOf(bm.url_raw) === host,
    )
    const publicRow = rows.find(bm => bm.is_private !== 1)
    if (publicRow) return { url: publicRow.url_canonical || publicRow.url_raw, isPrivate: false }
    if (rows.length > 0) return null
    return { url: fallbackUrl, isPrivate: false }
}

export async function ensureFaviconForUrl(deps: FaviconFillDeps, url: string): Promise<FaviconFillResult> {
    let parsed: URL
    try {
        parsed = new URL(url)
    } catch {
        return { favicon_url: null, reason: 'invalid_url' }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { favicon_url: null, reason: 'invalid_url' }
    }
    const host = faviconHostOf(url)
    if (!host) return { favicon_url: null, reason: 'invalid_url' }

    const bm = deps.store.findByCanonical(parsed.toString()) ?? deps.store.findByCanonical(url)
    if (isDataFavicon(bm?.favicon_url)) return { favicon_url: bm.favicon_url }

    const cached = deps.store.getSiteFavicon(host)
    if (isDataFavicon(cached?.favicon_url)) {
        applyHostFavicon(deps.store, host, cached.favicon_url)
        return { favicon_url: cached.favicon_url }
    }
    if (cached?.next_attempt_at && Date.parse(cached.next_attempt_at) > Date.now()) {
        return { favicon_url: null, reason: cached.fail_reason ?? 'not_found' }
    }

    const target = hostFetchTarget(deps.store, host, url)
    if (!target) {
        return { favicon_url: null, reason: 'privacy_private_bookmark' }
    }
    const decision = deps.pipeline.serverDecide('server_fetch', target.url, {
        isPrivateBookmark: target.isPrivate || bm?.is_private === 1,
    })
    if (
        !decision.allowed &&
        !ipCoveredByAllowlist(parsed.hostname.replace(/^\[|\]$/g, ''), deps.guardConfig)
    ) {
        return { favicon_url: null, reason: `privacy_${decision.reason}` }
    }

    const icon = await resolveFavicon(target.url, deps.guardConfig)
    if (icon) {
        deps.store.upsertSiteFavicon({ host, faviconUrl: icon })
        applyHostFavicon(deps.store, host, icon)
        if (bm && !isDataFavicon(bm.favicon_url)) deps.store.setBookmarkFavicon(bm.id, icon)
        return { favicon_url: icon }
    }
    deps.store.upsertSiteFavicon({
        host,
        faviconUrl: null,
        failReason: 'not_found',
        nextAttemptAt: retryAt(),
    })
    return { favicon_url: null, reason: 'not_found' }
}

export async function sweepFavicons(deps: FaviconFillDeps, limit = FAVICON_SWEEP_BATCH): Promise<number> {
    const bookmarks = deps.store.listFaviconBookmarks()
    for (const bm of bookmarks) {
        const host = faviconHostOf(bm.url_canonical) ?? faviconHostOf(bm.url_raw)
        if (!host || !isDataFavicon(bm.favicon_url)) continue
        if (!isDataFavicon(deps.store.getSiteFavicon(host)?.favicon_url)) {
            deps.store.upsertSiteFavicon({ host, faviconUrl: bm.favicon_url })
        }
    }
    const missingHosts = new Map<string, string>()
    for (const bm of bookmarks) {
        const host = faviconHostOf(bm.url_canonical) ?? faviconHostOf(bm.url_raw)
        if (!host) continue
        const cached = deps.store.getSiteFavicon(host)
        if (isDataFavicon(cached?.favicon_url)) {
            if (!isDataFavicon(bm.favicon_url)) deps.store.setBookmarkFavicon(bm.id, cached.favicon_url)
            continue
        }
        if (cached?.next_attempt_at && Date.parse(cached.next_attempt_at) > Date.now()) continue
        if (bm.is_private === 1) continue
        if (!missingHosts.has(host)) missingHosts.set(host, bm.url_canonical || bm.url_raw)
    }

    let filled = 0
    for (const url of [...missingHosts.values()].slice(0, limit)) {
        const result = await ensureFaviconForUrl(deps, url)
        if (isDataFavicon(result.favicon_url)) filled += 1
    }
    return filled
}
