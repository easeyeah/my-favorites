/**
 * D214 权益守卫（路由/服务实际消耗点共用）：结构化错误响应 + 配额校验。
 * 只有云端权益服务会拒绝；自建实现恒放行。
 */
import type { Context } from 'hono'
import { canonicalizeUrl, ENTITLEMENT_ERROR_CODES } from '@mf/shared'
import type { Store } from '../db/store'
import type { EntitlementFailure, EntitlementService } from './entitlements'

export function entitlementHttpStatus(code: string): 402 | 403 | 503 {
    if (code === ENTITLEMENT_ERROR_CODES.unavailable) return 503
    if (code === ENTITLEMENT_ERROR_CODES.quotaExceeded) return 402
    return 403
}

export function entitlementJson(c: Context, failure: EntitlementFailure): Response {
    return c.json(
        {
            error: failure.code,
            hint: failure.hint,
            ...(failure.resource ? { resource: failure.resource } : {}),
            ...(failure.used !== undefined ? { used: failure.used } : {}),
            ...(failure.limit !== undefined ? { limit: failure.limit } : {}),
        },
        entitlementHttpStatus(failure.code),
    )
}

export function snapshotCapacityFailure(
    store: Store,
    entitlements: EntitlementService,
    userId: string,
    bytes: number,
): EntitlementFailure | null {
    if (entitlements.kind !== 'cloud') return null
    const decision = entitlements.checkQuota(
        userId,
        'snapshots',
        store.snapshotUsageBytes(),
        Math.max(0, bytes),
        'snapshot_add',
    )
    return decision.allowed ? null : (decision.failure ?? null)
}

export function navSiteCapacityFailure(
    store: Store,
    entitlements: EntitlementService,
    userId: string,
    delta: number,
): EntitlementFailure | null {
    if (entitlements.kind !== 'cloud' || delta <= 0) return null
    const decision = entitlements.checkQuota(
        userId,
        'navSites',
        store.navSites().length,
        delta,
        'nav_site_add',
    )
    return decision.allowed ? null : (decision.failure ?? null)
}

/** 同批重复 URL、已收藏及无效链接均不增加书签用量。 */
export function newBookmarkCount(store: Store, urls: Iterable<unknown>): number {
    const added = new Set<string>()
    for (const url of urls) {
        const key = typeof url === 'string' && canonicalizeUrl(url)?.canonical
        if (key && !added.has(key) && !store.findByCanonical(key)) added.add(key)
    }
    return added.size
}
