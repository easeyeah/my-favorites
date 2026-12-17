/**
 * D217：云端将实例级产品分析周期聚合推送到运营端（HMAC internal 契约）。
 * 自建 / 无 ops 客户端：直接跳过。仅纳入已总同意账号；无 cost_capacity 明示则不上报成本视图。
 */
import {
    ANALYTICS_METRICS_VERSION,
    ANALYTICS_VIEWS,
    OPS_PROTOCOL_VERSION,
    analyticsRollupId,
    type AnalyticsConsentCategory,
    type AnalyticsView,
    type OpsAnalyticsRollupAck,
    type OpsAnalyticsRollupPayload,
    type OpsAnalyticsViewSnapshot,
} from '@mf/shared'
import type { Registry } from '../db/registry'
import type { Store } from '../db/store'
import { runAsUser } from '../db/tenancy'
import { dateKeyInTz, reportTimezone, addDaysKey } from '../db/analytics-time'
import type { OpsTransport } from '../deployment/entitlements'
import { analyticsProductCollectionAllowed } from './analytics'
import { buildAnalyticsReport } from './analytics-report'

export interface PushAnalyticsRollupDeps {
    store: Store
    registry: Registry
    dataDir: string
    instanceId: string
    ops: OpsTransport
    /** 报表窗口结束日（缺省今天，UTC 报表时区） */
    toDay?: string
    /** 窗口天数（缺省 7） */
    windowDays?: number
    nowIso?: string
}

function categoriesIncludedAcross(registry: Registry, store: Store): {
    categories: AnalyticsConsentCategory[]
    authorizedAccounts: number
    costAllowed: boolean
} {
    let authorized = 0
    let costAllowed = false
    const cats = new Set<AnalyticsConsentCategory>()
    for (const uid of registry.listUserIds()) {
        runAsUser(uid, () => {
            const c = store.getAnalyticsConsent()
            if (!c.enabled) return
            authorized += 1
            if (c.categories.product_usage) cats.add('product_usage')
            if (c.categories.reliability) cats.add('reliability')
            if (c.categories.cost_capacity) {
                cats.add('cost_capacity')
                costAllowed = true
            }
        })
    }
    return { categories: [...cats], authorizedAccounts: authorized, costAllowed }
}

export async function buildOpsAnalyticsRollupPayload(
    deps: PushAnalyticsRollupDeps,
): Promise<OpsAnalyticsRollupPayload | null> {
    if (!analyticsProductCollectionAllowed()) return null
    const tz = reportTimezone(deps.store)
    const nowIso = deps.nowIso ?? new Date().toISOString()
    const toDay = deps.toDay ?? dateKeyInTz(nowIso, tz)
    const windowDays = deps.windowDays ?? 7
    const fromDay = addDaysKey(toDay, -(windowDays - 1))
    const { categories, authorizedAccounts, costAllowed } = categoriesIncludedAcross(deps.registry, deps.store)
    if (authorizedAccounts === 0) return null

    const views: Partial<Record<AnalyticsView, OpsAnalyticsViewSnapshot>> = {}
    for (const view of ANALYTICS_VIEWS) {
        if (view === 'cost' && !costAllowed) continue
        const report = await buildAnalyticsReport(
            { store: deps.store, registry: deps.registry, dataDir: deps.dataDir },
            {
                view,
                scope: 'instance',
                from: fromDay,
                to: toDay,
                compare: 'previous',
                nowIso,
            },
        )
        views[view] = {
            cards: report.cards,
            tables: report.tables,
            series: report.series,
            coverage: report.coverage,
            suppressed: report.suppressed,
            notes: report.notes,
        }
    }

    return {
        protocolVersion: OPS_PROTOCOL_VERSION,
        schemaVersion: 1,
        rollupId: analyticsRollupId(deps.instanceId, fromDay, toDay, ANALYTICS_METRICS_VERSION),
        instanceId: deps.instanceId,
        from: fromDay,
        to: toDay,
        generatedAt: nowIso,
        metricVersion: ANALYTICS_METRICS_VERSION,
        categoriesIncluded: categories,
        authorizedAccounts,
        views,
    }
}

export async function pushAnalyticsRollupToOps(deps: PushAnalyticsRollupDeps): Promise<{
    skipped: boolean
    reason?: string
    ack?: OpsAnalyticsRollupAck
    payload?: OpsAnalyticsRollupPayload
}> {
    if (!analyticsProductCollectionAllowed()) {
        return { skipped: true, reason: 'selfhosted_or_collection_off' }
    }
    if (!deps.ops.pushAnalyticsRollup) {
        return { skipped: true, reason: 'ops_transport_missing_push' }
    }
    const payload = await buildOpsAnalyticsRollupPayload(deps)
    if (!payload) return { skipped: true, reason: 'no_authorized_accounts' }
    const ack = await deps.ops.pushAnalyticsRollup(payload)
    return { skipped: false, ack, payload }
}
