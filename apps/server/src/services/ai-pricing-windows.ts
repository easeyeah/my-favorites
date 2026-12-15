/**
 * D193：国产模型时段价（高峰 / 空闲）。
 * 规则为命名常量、按模型匹配；时区固定 Asia/Shanghai。
 * 智谱按量 API 无时段价（仅 Coding Plan 积分有峰谷）——不编造规则。
 */

export type PriceBand = 'peak' | 'offpeak' | 'standard'

export interface TimeWindowRule {
    id: string
    /** 模型 id 子串匹配（小写） */
    modelIncludes: string[]
    /** 人类可读说明（报表脚注） */
    label: string
    /** 命中空闲时，对基准单价的乘数（高峰=1） */
    offpeakMultiplier: number
    /** 如何判定「高峰」；非高峰即空闲 */
    isPeak: (local: LocalClock) => boolean
}

export interface LocalClock {
    /** 0=周日 … 6=周六（与 Date.getDay 一致） */
    weekday: number
    /** 分钟自 0 点起：9:00 → 540 */
    minutes: number
    /** YYYY-MM-DD */
    ymd: string
}

/** 中国法定节假日（全天空闲）；只覆盖近两年，过期需追加 */
const CN_HOLIDAYS = new Set([
    // 2025
    '2025-01-01',
    '2025-01-28',
    '2025-01-29',
    '2025-01-30',
    '2025-01-31',
    '2025-02-01',
    '2025-02-02',
    '2025-02-03',
    '2025-02-04',
    '2025-04-04',
    '2025-04-05',
    '2025-04-06',
    '2025-05-01',
    '2025-05-02',
    '2025-05-03',
    '2025-05-04',
    '2025-05-05',
    '2025-05-31',
    '2025-06-01',
    '2025-06-02',
    '2025-10-01',
    '2025-10-02',
    '2025-10-03',
    '2025-10-04',
    '2025-10-05',
    '2025-10-06',
    '2025-10-07',
    '2025-10-08',
    // 2026
    '2026-01-01',
    '2026-01-02',
    '2026-01-03',
    '2026-02-15',
    '2026-02-16',
    '2026-02-17',
    '2026-02-18',
    '2026-02-19',
    '2026-02-20',
    '2026-02-21',
    '2026-02-22',
    '2026-02-23',
    '2026-04-04',
    '2026-04-05',
    '2026-04-06',
    '2026-05-01',
    '2026-05-02',
    '2026-05-03',
    '2026-05-04',
    '2026-05-05',
    '2026-06-19',
    '2026-06-20',
    '2026-06-21',
    '2026-09-25',
    '2026-09-26',
    '2026-09-27',
    '2026-10-01',
    '2026-10-02',
    '2026-10-03',
    '2026-10-04',
    '2026-10-05',
    '2026-10-06',
    '2026-10-07',
])

/**
 * DeepSeek 官方：周一至周五（不含法定节假日）9:00–12:00、14:00–18:00 为高峰；
 * 其余（含周末与节假日）为空闲，空闲价 = 高峰价一半。
 * @see https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
 */
function deepseekIsPeak(local: LocalClock): boolean {
    if (CN_HOLIDAYS.has(local.ymd)) return false
    if (local.weekday === 0 || local.weekday === 6) return false
    const m = local.minutes
    return (m >= 9 * 60 && m < 12 * 60) || (m >= 14 * 60 && m < 18 * 60)
}

/**
 * 阿里云百炼部分千问：东八区 22:00–次日 08:00 错峰（常见限时 4 折），其余按时段忙时。
 * 此处空闲乘数 0.4；忙时按原价（乘数 1）。实际活动以百炼账单为准。
 */
function bailianQwenIsPeak(local: LocalClock): boolean {
    const m = local.minutes
    // 空闲 22:00–08:00 → 非高峰；其余为忙时（按「高峰」处理，乘数 1）
    return !(m >= 22 * 60 || m < 8 * 60)
}

export const TIME_WINDOW_RULES: TimeWindowRule[] = [
    {
        id: 'deepseek-peak-offpeak',
        modelIncludes: ['deepseek'],
        label: 'DeepSeek：工作日 9–12 / 14–18 高峰，其余空闲（半价；节假日全天空闲）',
        offpeakMultiplier: 0.5,
        isPeak: deepseekIsPeak,
    },
    {
        id: 'bailian-qwen-night',
        modelIncludes: ['qwen'],
        label: '百炼千问：22:00–08:00 错峰约 4 折（限时活动口径，以账单为准）',
        offpeakMultiplier: 0.4,
        isPeak: bailianQwenIsPeak,
    },
]

/** 将瞬时转为上海本地钟面（Intl，无额外依赖） */
export function toShanghaiClock(at: Date = new Date()): LocalClock {
    const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    })
    const parts = Object.fromEntries(fmt.formatToParts(at).map(p => [p.type, p.value]))
    const ymd = `${parts.year}-${parts.month}-${parts.day}`
    const hour = Number(parts.hour)
    const minute = Number(parts.minute)
    const wdMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
    const weekday = wdMap[parts.weekday ?? ''] ?? new Date(`${ymd}T12:00:00+08:00`).getDay()
    return { weekday, minutes: hour * 60 + minute, ymd }
}

export function findWindowRule(model: string): TimeWindowRule | null {
    const lower = model.toLowerCase()
    for (const rule of TIME_WINDOW_RULES) {
        if (rule.modelIncludes.some(s => lower.includes(s))) return rule
    }
    return null
}

export interface BandResolution {
    band: PriceBand
    multiplier: number
    ruleId: string | null
    ruleLabel: string | null
}

/** 无时段规则 → standard ×1；有规则 → peak×1 或 offpeak×乘数 */
export function resolvePriceBand(model: string, at: Date = new Date()): BandResolution {
    const rule = findWindowRule(model)
    if (!rule) {
        return { band: 'standard', multiplier: 1, ruleId: null, ruleLabel: null }
    }
    const local = toShanghaiClock(at)
    const peak = rule.isPeak(local)
    return {
        band: peak ? 'peak' : 'offpeak',
        multiplier: peak ? 1 : rule.offpeakMultiplier,
        ruleId: rule.id,
        ruleLabel: rule.label,
    }
}

/** 报表脚注用：当前生效的时段规则摘要 */
export function listActiveWindowRuleLabels(): string[] {
    return TIME_WINDOW_RULES.map(r => r.label)
}
