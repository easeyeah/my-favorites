import { describe, expect, it } from 'vitest'
import {
    ANALYTICS_EVENT_NAMES,
    countBucket,
    durationBucket,
    sizeBucket,
    validateAnalyticsEvent,
} from '../domains/analytics'

const base = {
    schemaVersion: 1,
    eventId: 'evt_12345678',
    occurredAt: '2026-12-16T12:00:00.000Z',
    surface: 'web',
    appVersion: '0.2.0',
}

describe('D213 共享分析事件契约', () => {
    it('严格拒绝自由字段与禁传字段（URL/标题/搜索词/模型名/错误原文）', () => {
        expect(validateAnalyticsEvent({ ...base, name: 'install', props: {} }).ok).toBe(true)
        for (const [key, value] of [
            ['url', 'https://example.com'],
            ['title', '私密标题'],
            ['query', '搜索词'],
            ['model', 'custom-model'],
            ['error', 'stack trace'],
        ] as const) {
            const res = validateAnalyticsEvent({ ...base, name: 'install', props: { [key]: value } })
            expect(res.ok).toBe(false)
            if (!res.ok) expect(res.code).toBe('forbidden_field')
        }
        const extra = validateAnalyticsEvent({ ...base, name: 'install', props: { anything: 'free text' } })
        expect(extra.ok).toBe(false)
    })

    it('逐事件校验枚举、范围与必填字段；只允许已知事件名', () => {
        expect(ANALYTICS_EVENT_NAMES).toContain('search_completed')
        const badName = validateAnalyticsEvent({ ...base, name: 'made_up_event', props: {} })
        expect(badName.ok).toBe(false)
        if (!badName.ok) expect(badName.code).toBe('invalid_event_name')
        const badEnum = validateAnalyticsEvent({ ...base, name: 'connection_result', props: { ok: true, method: 'carrier_pigeon' } })
        expect(badEnum.ok).toBe(false)
        const outOfRange = validateAnalyticsEvent({
            ...base,
            name: 'search_completed',
            props: { sessionId: 'sess_123456', entry: 'newtab', mode: 'keyword', resultCount: '0', queryChanges: 0, elapsedMs: 1e9, outcome: 'ok' },
        })
        expect(outOfRange.ok).toBe(false)
    })

    it('旧客户端事件仅接受已知旧事件名与受限标量，并携带 legacy 标记', () => {
        const legacy = validateAnalyticsEvent({ name: 'install', props: { via: 'welcome' } })
        expect(legacy.ok).toBe(true)
        if (legacy.ok) expect('legacy' in legacy).toBe(true)
        const unknownLegacy = validateAnalyticsEvent({ name: 'arbitrary_legacy', props: {} })
        expect(unknownLegacy.ok).toBe(false)
        const forbidden = validateAnalyticsEvent({ name: 'install', props: { url: 'https://x' } })
        expect(forbidden.ok).toBe(false)
    })

    it('分桶边界稳定', () => {
        expect(countBucket(0)).toBe('0')
        expect(countBucket(9)).toBe('1_9')
        expect(countBucket(10)).toBe('10_99')
        expect(durationBucket(1000)).toBe('0_1s')
        expect(durationBucket(1001)).toBe('1_10s')
        expect(sizeBucket(1048576)).toBe('1_5mb')
        expect(sizeBucket(5 * 1048576 + 1)).toBe('5_plus')
    })
})
