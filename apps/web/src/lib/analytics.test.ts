import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    clearAnalyticsClientState,
    clearAnalyticsQueue,
    flushQueue,
    getAnalyticsQueueSummary,
    refreshAnalyticsConsent,
    trackWebEvent,
    __resetAnalyticsClientForTest,
} from './analytics'
import type { AdminConfig } from '@/lib/api'

const cfg: AdminConfig = { serverUrl: 'http://127.0.0.1:3000', token: 'token-A' }
const cfgB: AdminConfig = { serverUrl: 'http://127.0.0.1:3000', token: 'token-B' }

function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
}

async function until(fn: () => boolean, timeoutMs = 500): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        if (fn()) return
        await new Promise(r => setTimeout(r, 5))
    }
    if (!fn()) throw new Error('condition not met')
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    __resetAnalyticsClientForTest()
    clearAnalyticsClientState()
})

describe('D213 Web 分析队列：授权、离线重试、撤回清理、隐私载荷（A7/A10/A12）', () => {
    it('未开启个人分析时不入队、不发事件', async () => {
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const url = String(input)
            if (url.includes('/analytics/settings')) return jsonResponse({ enabled: false })
            return jsonResponse({ recorded: 0 })
        })
        vi.stubGlobal('fetch', fetchMock)
        expect(await refreshAnalyticsConsent(cfg)).toBe(false)
        trackWebEvent(cfg, 'operation_finished', { kind: 'library_load', ok: true, durationMs: 10 })
        await new Promise(r => setTimeout(r, 30))
        expect(getAnalyticsQueueSummary().queued).toBe(0)
        expect(fetchMock.mock.calls.filter(c => String(c[0]).includes('/analytics/events')).length).toBe(0)
    })

    it('断网/服务不可用：事件留队列并累计重试，恢复后按原 eventId 发送并清空', async () => {
        let postAttempt = 0
        const posted: Array<{ events: Array<Record<string, unknown>> }> = []
        const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input)
            if (url.includes('/analytics/settings')) return jsonResponse({ enabled: true })
            if (url.includes('/analytics/events')) {
                postAttempt++
                if (postAttempt === 1) throw new TypeError('offline')
                posted.push(JSON.parse(String(init?.body ?? '{}')) as { events: Array<Record<string, unknown>> })
                return jsonResponse({ recorded: 1, duplicates: 0, rejected: [] })
            }
            return jsonResponse({})
        })
        vi.stubGlobal('fetch', fetchMock)
        expect(await refreshAnalyticsConsent(cfg)).toBe(true)
        trackWebEvent(cfg, 'operation_finished', { kind: 'library_load', ok: true, durationMs: 25 })
        await until(() => getAnalyticsQueueSummary().queued === 1)
        // 离线首轮：事件失败后仍留在队列，等待重试
        await flushQueue(cfg)
        expect(getAnalyticsQueueSummary().queued).toBe(1)
        expect(getAnalyticsQueueSummary().failures.network).toBe(1)
        // 恢复后用同一批事件重发成功 → 队列清空
        await flushQueue(cfg)
        expect(getAnalyticsQueueSummary().queued).toBe(0)
        expect(posted).toHaveLength(1)
        const sent = posted[0]!.events[0]!
        expect(sent.name).toBe('operation_finished')
        expect(sent.schemaVersion).toBe(1)
        expect((sent.props as Record<string, unknown>).kind).toBe('library_load')
        expect(JSON.stringify(sent)).not.toMatch(/url|title|query|prompt|api_key/i)
    })

    it('撤回授权/403：停止发送并清理对应队列；后续不再入队', async () => {
        const fetchMock = vi.fn(async (input: string | URL | Request) => {
            const url = String(input)
            if (url.includes('/analytics/settings')) return jsonResponse({ enabled: true })
            if (url.includes('/analytics/events')) return jsonResponse({ error: 'analytics_consent_required' }, 403)
            return jsonResponse({})
        })
        vi.stubGlobal('fetch', fetchMock)
        await refreshAnalyticsConsent(cfg)
        trackWebEvent(cfg, 'operation_finished', { kind: 'home_load', ok: true, durationMs: 15 })
        await until(() => getAnalyticsQueueSummary().queued === 1)
        await flushQueue(cfg)
        expect(getAnalyticsQueueSummary().queued).toBe(0)
        expect(getAnalyticsQueueSummary().failures.consent_blocked).toBe(1)
        trackWebEvent(cfg, 'operation_finished', { kind: 'home_load', ok: true, durationMs: 15 })
        await new Promise(r => setTimeout(r, 30))
        expect(getAnalyticsQueueSummary().queued).toBe(0)
    })

    it('队列隔离：切换账号清理旧队列，不得归给新账号；自由字段本地拒收', async () => {
        const bodies: Array<{ events: Array<{ eventId: string; props: Record<string, unknown> }> }> = []
        vi.stubGlobal(
            'fetch',
            vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
                const url = String(input)
                if (url.includes('/analytics/settings')) return jsonResponse({ enabled: true })
                if (url.includes('/analytics/events')) {
                    bodies.push(JSON.parse(String(init?.body ?? '{}')))
                    return jsonResponse({ recorded: 1 })
                }
                return jsonResponse({})
            }),
        )
        await refreshAnalyticsConsent(cfg)
        trackWebEvent(cfg, 'bookmark_saved', {
            surface: 'web',
            persisted: true,
            duplicate: false,
            url: 'https://secret.test/leak',
        } as unknown as Record<string, unknown>)
        await new Promise(r => setTimeout(r, 20))
        expect(getAnalyticsQueueSummary().queued).toBe(0) // 禁传字段本地拒收
        trackWebEvent(cfg, 'operation_finished', { kind: 'home_load', ok: true, durationMs: 11 })
        await until(() => getAnalyticsQueueSummary().queued === 1)
        // 切换到另一账号：旧队列被清除，新事件只属于新 scope
        await refreshAnalyticsConsent(cfgB)
        trackWebEvent(cfgB, 'operation_finished', { kind: 'library_load', ok: true, durationMs: 12 })
        await until(() => getAnalyticsQueueSummary().queued === 1)
        const raw = JSON.parse(localStorage.getItem('mf-analytics-queue-v1') ?? '{}') as {
            items: Array<{ props: Record<string, unknown> }>
        }
        expect(raw.items).toHaveLength(1)
        expect(raw.items[0]!.props.kind).toBe('library_load')
        await flushQueue(cfgB)
        expect(bodies).toHaveLength(1)
        expect(bodies[0]!.events[0]!.props.kind).toBe('library_load')
        clearAnalyticsQueue()
        expect(getAnalyticsQueueSummary().queued).toBe(0)
    })
})

it('搜索计入首个请求耗时，空闲后同一界面建立新会话', async () => {
    const { createSearchTracker } = await import('./analytics')
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({ enabled: true })),
    )
    await refreshAnalyticsConsent(cfg)
    vi.useFakeTimers()
    try {
        const tracker = createSearchTracker(cfg, 'palette')
        const input = { query: 'a', mode: 'keyword' as const, resultCount: 2, elapsedMs: 1200 }
        tracker.onCompleted(input)
        await vi.advanceTimersByTimeAsync(0)
        const queued = () => JSON.parse(localStorage.getItem('mf-analytics-queue-v1')!).items
        const id = queued()[0].props.sessionId
        await vi.advanceTimersByTimeAsync(300001)
        tracker.onCompleted(input)
        await vi.advanceTimersByTimeAsync(50)
        tracker.onOpened({ rank: 1, targetKind: 'bookmark' })
        await vi.advanceTimersByTimeAsync(0)
        const opened = queued().find((e: { name: string }) => e.name === 'search_opened')
        expect(opened.props.sessionId).not.toBe(id)
        expect(opened.props.elapsedMs).toBe(1250)
    } finally {
        vi.useRealTimers()
    }
})
