/**
 * G（管理台信息一致性）：相对时间工具固定时钟回归——
 * 「0 天前」是用户实测报出的缺陷（资料页本地副本把毫秒/分钟换算写错，1–24 小时全落天数分支）。
 * 这里用固定时钟锁同日、跨午夜、月末、跨年、未来与无效值六类边界。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { calendarDayDiff, timeAgo } from './shared'

// 东八区下午三点作固定"现在"，月末日与跨年用真实日历构造
const NOW = new Date(2026, 11, 14, 15, 0, 0) // 2026-12-14 15:00 本地时间
const iso = (d: Date) => {
    // 与本地时区无关的 ISO 串（Date.parse 按本地解析带时区的串）
    const pad = (n: number) => String(n).padStart(2, '0')
    return (
        `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
        `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    )
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
})
afterEach(() => {
    vi.useRealTimers()
})

describe('timeAgo 固定时钟边界', () => {
    it('同日：分钟与小时精度保留（首页既有口径）', () => {
        expect(timeAgo(iso(new Date(2026, 11, 14, 14, 59, 0)))).toBe('1 分钟前')
        expect(timeAgo(iso(new Date(2026, 11, 14, 15, 0, 0)))).toBe('刚刚')
        expect(timeAgo(iso(new Date(2026, 11, 14, 3, 0, 0)))).toBe('12 小时前')
        // 同一自然日的凌晨条目（00:10 → 15:00 = 14 小时 50 分），到下午仍是小时精度（未跨日）
        expect(timeAgo(iso(new Date(2026, 11, 14, 0, 10, 0)))).toBe('14 小时前')
    })

    it('跨自然日：显示「昨天」，即使经过时长只有 20 分钟（R6 口径）', () => {
        // 昨天 23:50 → 今天 00:10：只过了 20 分钟，但跨了自然日 → 昨天
        expect(timeAgo(iso(new Date(2026, 11, 13, 23, 50, 0)))).toBe('昨天')
        // 昨天 23:00 → 今天 15:00：16 小时，跨自然日 → 昨天（不再是小时精度）
        expect(timeAgo(iso(new Date(2026, 11, 13, 23, 0, 0)))).toBe('昨天')
        // 昨天 00:00 → 39 小时 → 昨天
        expect(timeAgo(iso(new Date(2026, 11, 13, 0, 0, 0)))).toBe('昨天')
        // 30 小时前 = 前天以内 → 昨天（回归锁：绝不出现「0 天前 / 1 天前」错档）
        expect(timeAgo(iso(new Date(2026, 11, 13, 9, 0, 0)))).toBe('昨天')
    })

    it('月末与跨年：按日历差计，不受月份天数影响', () => {
        // 11 月 30 日 → 12 月 14 日：14 天（11 月只有 30 天）
        expect(timeAgo(iso(new Date(2026, 10, 30, 12, 0, 0)))).toBe('14 天前')
        // 去年 12 月 31 日 → 今年：日历差落在 30 天内按天，超出落绝对日期
        expect(timeAgo(iso(new Date(2025, 11, 31, 12, 0, 0)))).toBe('2025-12-31')
        expect(timeAgo(iso(new Date(2026, 10, 15, 12, 0, 0)))).toBe('29 天前')
        // 恰满 30 天与更早：绝对日期（沿用旧口径 days < 30 为相对、其余落日期）
        expect(timeAgo(iso(new Date(2026, 10, 14, 12, 0, 0)))).toBe('2026-11-14')
        expect(timeAgo(iso(new Date(2026, 10, 13, 12, 0, 0)))).toBe('2026-11-13')
    })

    it('未来时间与无效值安全降级', () => {
        expect(timeAgo(iso(new Date(2026, 11, 14, 18, 0, 0)))).toBe('刚刚')
        expect(timeAgo(iso(new Date(2027, 0, 1, 0, 0, 0)))).toBe('刚刚')
        expect(timeAgo('not-a-date')).toBe('not-a-date')
        expect(timeAgo(null)).toBe('—')
        expect(timeAgo(undefined)).toBe('—')
    })

    it('calendarDayDiff：跨午夜/月末/跨年都是日历差', () => {
        expect(calendarDayDiff(new Date(2026, 11, 13, 23, 50), new Date(2026, 11, 14, 0, 10))).toBe(1)
        expect(calendarDayDiff(new Date(2026, 10, 30, 12, 0), new Date(2026, 11, 1, 12, 0))).toBe(1)
        expect(calendarDayDiff(new Date(2025, 11, 31, 12, 0), new Date(2026, 0, 1, 12, 0))).toBe(1)
        expect(calendarDayDiff(new Date(2026, 11, 14, 10, 0), NOW)).toBe(0)
    })
})
