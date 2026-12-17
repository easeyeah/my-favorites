/**
 * D217：云核心 → 运营端周期聚合上报契约（仅分子/分母/分桶/版本维度，无内容标识）。
 */
import { OPS_PROTOCOL_VERSION } from '../deployment'
import type {
    AnalyticsMetricCard,
    AnalyticsReportCoverage,
    AnalyticsSeries,
    AnalyticsSuppression,
    AnalyticsTable,
    AnalyticsView,
} from './report'
import { ANALYTICS_METRICS_VERSION } from './events'
import type { AnalyticsConsentCategory } from './consent'

export const OPS_ANALYTICS_ROLLUP_SCHEMA = 1 as const

/** 单个视图的可公开运营快照（无个人轨迹） */
export interface OpsAnalyticsViewSnapshot {
    cards: AnalyticsMetricCard[]
    tables: AnalyticsTable[]
    series: AnalyticsSeries[]
    coverage: AnalyticsReportCoverage
    suppressed: AnalyticsSuppression | null
    notes: string[]
}

export interface OpsAnalyticsRollupPayload {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    schemaVersion: typeof OPS_ANALYTICS_ROLLUP_SCHEMA
    /** 幂等键：同实例同窗口同指标版本重推覆盖 */
    rollupId: string
    instanceId: string
    from: string
    to: string
    generatedAt: string
    metricVersion: string
    /** 本快照实际纳入的类型（未明示的 cost 不上报） */
    categoriesIncluded: AnalyticsConsentCategory[]
    authorizedAccounts: number
    views: Partial<Record<AnalyticsView, OpsAnalyticsViewSnapshot>>
}

export interface OpsAnalyticsRollupAck {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    ok: true
    rollupId: string
    stored: boolean
    duplicate?: boolean
}

export function analyticsRollupId(instanceId: string, from: string, to: string, metricVersion = ANALYTICS_METRICS_VERSION): string {
    return `${instanceId}:${from}:${to}:${metricVersion}`
}
