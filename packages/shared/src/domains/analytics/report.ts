/** D213 产品分析报表契约（服务端输出，管理台/个人设置共用同一口径） */

export const ANALYTICS_VIEWS = [
    'overview',
    'first_use',
    'quality',
    'search',
    'features',
    'reliability',
    'cost',
] as const
export type AnalyticsView = (typeof ANALYTICS_VIEWS)[number]

export const ANALYTICS_VIEW_LABELS: Record<AnalyticsView, string> = {
    overview: '概览',
    first_use: '首次使用',
    quality: '整理质量',
    search: '搜索与找回',
    features: '功能与留存',
    reliability: '稳定性',
    cost: '成本与容量',
}

export type MetricStatus = 'ok' | 'no_sample' | 'observing' | 'insufficient'

export interface AnalyticsMetricCard {
    id: string
    title: string
    /** 分子 / 分母；不可用为 null */
    numerator: number | null
    denominator: number | null
    /** 比率（0..1），分母 0 时为 null */
    rate: number | null
    sample: number
    status: MetricStatus
    unit?: string
    /** 对照目标线（如 0.4） */
    target?: number
    /** 上一比较期同指标 */
    previousRate?: number | null
    previousNumerator?: number | null
    previousDenominator?: number | null
    /** 缺失说明（如 bandwidth 无来源） */
    missing?: string[]
    /** 观察截止 / 观察中说明 */
    note?: string
}

export interface AnalyticsTableRow {
    key: string
    label: string
    numerator: number | null
    denominator: number | null
    rate: number | null
    sample: number
    note?: string
}

export interface AnalyticsTable {
    id: string
    title: string
    columns: string[]
    rows: AnalyticsTableRow[]
}

export interface AnalyticsSeriesPoint {
    day: string
    numerator: number
    denominator: number
    value: number | null
}

export interface AnalyticsSeries {
    id: string
    title: string
    label: string
    points: AnalyticsSeriesPoint[]
}

export interface AnalyticsReportFilters {
    from: string
    to: string
    compare: 'previous' | 'none'
    source: string | null
    version: string | null
    scale: string | null
    deployment: string | null
}

export interface AnalyticsReportCoverage {
    authorizedAccounts: number
    totalAccounts: number
    rawRetentionDays: number
    dailyRetentionMonths: number
    reportTimezone: string
    minGroupAccounts: number
    eventsLast: number
    eventsOldest: string | null
    eventsNewest: string | null
    missingSources: string[]
    demo?: boolean
}

export interface AnalyticsSuppression {
    reason: 'small_sample' | 'differential_risk'
    minGroupAccounts: number
    message: string
}

export interface AnalyticsReport {
    metricVersion: string
    view: AnalyticsView
    generatedAt: string
    updatedAt: string
    reportTimezone: string
    range: { from: string; to: string; compareFrom: string | null; compareTo: string | null }
    filters: AnalyticsReportFilters
    coverage: AnalyticsReportCoverage
    suppressed: AnalyticsSuppression | null
    cards: AnalyticsMetricCard[]
    tables: AnalyticsTable[]
    series: AnalyticsSeries[]
    notes: string[]
}

export interface AnalyticsPersonalSettings {
    enabled: boolean
    updatedAt: string | null
    /** D217：总同意后的类型开关；自建恒为空产品面 */
    categories?: {
        product_usage: boolean
        reliability: boolean
        cost_capacity: boolean
    }
    officialSharing: false
    officialSharingNote: string
    reportTimezone: string
    rawRetentionDays: number
    dailyRetentionMonths: number
    minGroupAccounts: number
    searchIdleMs: number
    dataSummary: AnalyticsDataSummary
    failures: Record<string, number>
    pending: { queued: number; note: string }
}

export interface AnalyticsDataSummary {
    events: number
    placements: number
    searchSessions: number
    bookmarkOpens: number
    anonymousClicks: number
    dailyRollups: number
    oldest: string | null
    newest: string | null
    note: string
}
