import { describe, expect, it } from 'vitest'
import { alignUsageDays, usageCalendarDays, usageChartMax, usageMetricValue } from './ai-usage-charts'

describe('用量报表图表数据', () => {
    it('按区间补齐日历日，缺日补零', () => {
        const now = new Date(2026, 11, 23)
        expect(usageCalendarDays('today', now)).toEqual(['2026-12-23'])
        expect(usageCalendarDays('7d', now)).toHaveLength(7)
        expect(usageCalendarDays('7d', now)[0]).toBe('2026-12-17')
        expect(usageCalendarDays('30d', now)).toHaveLength(30)

        const aligned = alignUsageDays(
            '7d',
            [
                {
                    day: '2026-12-23',
                    calls: 3,
                    promptTokens: 10,
                    completionTokens: 2,
                    totalTokens: 12,
                    costUsd: 0.01,
                    costCny: 0.07,
                },
            ],
            now,
        )
        expect(aligned).toHaveLength(7)
        expect(aligned[0]?.calls).toBe(0)
        expect(aligned.at(-1)?.calls).toBe(3)
    })

    it('指标取值：调用、token、估费', () => {
        const row = { calls: 4, totalTokens: 1200, costUsd: 0.02 }
        expect(usageMetricValue(row, 'calls')).toBe(4)
        expect(usageMetricValue(row, 'tokens')).toBe(1200)
        expect(usageMetricValue(row, 'cost')).toBe(0.02)
        expect(usageMetricValue({ ...row, costUsd: null }, 'cost')).toBe(0)
    })

    it('费用最大值按实际金额，不被抬到 1', () => {
        expect(usageChartMax([0.002, 0.006, 0])).toBe(0.006)
        expect(usageChartMax([0, 0])).toBe(0)
    })
})
