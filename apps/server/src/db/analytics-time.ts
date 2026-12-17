import { ANALYTICS_DEFAULT_TIMEZONE } from '@mf/shared'
import type { Store } from './store'
// ==================== 时间 / 报表时区 ====================

export function isValidTimeZone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz })
        return true
    } catch {
        return false
    }
}

export function reportTimezone(store: Store): string {
    const pref = store.getPref('analytics_timezone')
    return typeof pref === 'string' && isValidTimeZone(pref) ? pref : ANALYTICS_DEFAULT_TIMEZONE
}

// 报表按账号成批处理，复用当前时区，避免为每条记录构造 Intl 对象。
let cached: { tz: string; formatter: Intl.DateTimeFormat } | undefined
export function dateKeyInTz(iso: string, tz: string): string {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
    try {
        if (tz === 'UTC') return d.toISOString().slice(0, 10)
        if (cached?.tz !== tz)
            cached = {
                tz,
                formatter: new Intl.DateTimeFormat('en-CA', {
                    timeZone: tz,
                    year: 'numeric',
                    month: '2-digit',
                    day: '2-digit',
                }),
            }
        const parts = cached.formatter.formatToParts(d)
        const get = (t: string) => parts.find(p => p.type === t)?.value ?? ''
        return `${get('year')}-${get('month')}-${get('day')}`
    } catch {
        return d.toISOString().slice(0, 10)
    }
}

export function addDaysKey(day: string, n: number): string {
    const [y, m, d] = day.split('-').map(Number)
    const dt = new Date(Date.UTC(y!, (m ?? 1) - 1, d ?? 1) + n * 86_400_000)
    return dt.toISOString().slice(0, 10)
}

export function dayDiff(from: string, to: string): number {
    const a = Date.parse(`${from}T00:00:00Z`)
    const b = Date.parse(`${to}T00:00:00Z`)
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
    return Math.round((b - a) / 86_400_000)
}

/** 周一起始的自然周 key（返回该周周一日期） */
export function weekStartKey(day: string): string {
    const dt = new Date(`${day}T00:00:00Z`)
    const dow = dt.getUTCDay() // 0=Sun..6=Sat
    const offset = dow === 0 ? -6 : 1 - dow
    return addDaysKey(day, offset)
}

export function monthKeyOfDay(day: string): string {
    return day.slice(0, 7)
}

export function dayRangeKeys(from: string, to: string): string[] {
    const out: string[] = []
    let cur = from
    let guard = 0
    while (cur <= to && guard++ < 4000) {
        out.push(cur)
        cur = addDaysKey(cur, 1)
    }
    return out
}

/** 自然日 [dateKey] 在报表时区内的 UTC 起止 ISO（用于按日查询事件等） */
export function dayBoundsIso(day: string, tz: string): { start: string; end: string } {
    // 找出该时区当天 00:00 对应的 UTC 时刻：先按 UTC 猜测，再用偏移修正
    const baseUtc = Date.parse(`${day}T00:00:00Z`)
    const offsetAt = (ms: number): number => {
        const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            timeZoneName: 'shortOffset',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
        }).formatToParts(new Date(ms))
        const tzName = parts.find(p => p.type === 'timeZoneName')?.value ?? 'GMT'
        const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(tzName)
        if (!m) return 0
        const sign = m[1] === '-' ? -1 : 1
        return sign * (Number(m[2]) * 60 + Number(m[3] ?? 0)) * 60_000
    }
    // 检测当地午夜：对 UTC 日界做两次迭代足以覆盖所有时区（含夏令时）
    let localMidnightUtc = baseUtc - offsetAt(baseUtc)
    if (offsetAt(localMidnightUtc) !== offsetAt(baseUtc)) {
        localMidnightUtc = baseUtc - offsetAt(localMidnightUtc)
    }
    const nextDayUtc = Date.parse(`${addDaysKey(day, 1)}T00:00:00Z`)
    let nextLocalMidnightUtc = nextDayUtc - offsetAt(nextDayUtc)
    if (offsetAt(nextLocalMidnightUtc) !== offsetAt(nextDayUtc)) {
        nextLocalMidnightUtc = nextDayUtc - offsetAt(nextLocalMidnightUtc)
    }
    return {
        start: new Date(localMidnightUtc).toISOString(),
        end: new Date(nextLocalMidnightUtc - 1).toISOString(),
    }
}
