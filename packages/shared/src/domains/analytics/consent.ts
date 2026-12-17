/**
 * D217 云端产品分析同意层级。
 * 总开关关闭则不采集；开启后按类型分流（聚合默认可采，成本容量须单独明示）。
 */
export const ANALYTICS_CONSENT_CATEGORIES = ['product_usage', 'reliability', 'cost_capacity'] as const
export type AnalyticsConsentCategory = (typeof ANALYTICS_CONSENT_CATEGORIES)[number]

/** 总同意开启后，各类型的默认值 */
export const ANALYTICS_CATEGORY_DEFAULT_ON: Record<AnalyticsConsentCategory, boolean> = {
    product_usage: true,
    reliability: true,
    cost_capacity: false,
}

/** 须在同意面单独明示（可关）的类型 */
export const ANALYTICS_CATEGORY_REQUIRES_EXPLICIT: ReadonlySet<AnalyticsConsentCategory> = new Set([
    'cost_capacity',
])

export const ANALYTICS_CATEGORY_LABELS: Record<AnalyticsConsentCategory, string> = {
    product_usage: '产品使用与整理质量（聚合计数）',
    reliability: '同步与操作可靠性（分桶）',
    cost_capacity: '成本与容量（AI/存储等）',
}

export type AnalyticsConsentState = {
    /** 总同意：未开则任何类型都不采集 */
    enabled: boolean
    updatedAt: string | null
    categories: Record<AnalyticsConsentCategory, boolean>
}

export function defaultAnalyticsConsentState(): AnalyticsConsentState {
    return {
        enabled: false,
        updatedAt: null,
        categories: { ...ANALYTICS_CATEGORY_DEFAULT_ON, cost_capacity: false },
    }
}

/** 总同意开启且该类型允许时才可采集/上报 */
export function analyticsCategoryAllowed(
    state: Pick<AnalyticsConsentState, 'enabled' | 'categories'>,
    category: AnalyticsConsentCategory,
): boolean {
    if (!state.enabled) return false
    return state.categories[category] === true
}
