/** 用量报表图表数据：补齐日历日、按指标取值。不引入图表库。 */

export type UsageRange = 'today' | '7d' | '30d'
export type UsageMetric = 'calls' | 'tokens' | 'cost'

export interface UsageDayPoint {
    day: string
    calls: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
    costUsd: number | null
    costCny: number | null
}

export function localDayKey(d = new Date()): string {
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
}

export function usageCalendarDays(range: UsageRange, now = new Date()): string[] {
    const n = range === 'today' ? 1 : range === '7d' ? 7 : 30
    const out: string[] = []
    for (let i = n - 1; i >= 0; i--) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)
        out.push(localDayKey(d))
    }
    return out
}

export function emptyUsageDay(day: string): UsageDayPoint {
    return {
        day,
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        costCny: 0,
    }
}

/** 把接口返回的按日数据对齐到所选区间的日历日；接口多出来的日期仍保留。 */
export function alignUsageDays(range: UsageRange, byDay: UsageDayPoint[], now = new Date()): UsageDayPoint[] {
    const map = new Map(byDay.map(row => [row.day, row]))
    const keys = new Set(usageCalendarDays(range, now))
    for (const row of byDay) keys.add(row.day)
    return [...keys].sort().map(day => map.get(day) ?? emptyUsageDay(day))
}

export function usageMetricValue(
    row: { calls: number; totalTokens: number; costUsd: number | null },
    metric: UsageMetric,
): number {
    if (metric === 'calls') return row.calls
    if (metric === 'tokens') return row.totalTokens
    return row.costUsd ?? 0
}

/** 柱高/条长按当前序列最大值缩放；全 0 时返回 0，避免费用小于 1 时被抬成一样高。 */
export function usageChartMax(values: number[]): number {
    return values.reduce((max, n) => (n > max ? n : max), 0)
}

export function shortDayLabel(day: string): string {
    return day.slice(5)
}
