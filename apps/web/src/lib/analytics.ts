/**
 * D213 Web 端分析队列（有界、单并发、限次退避、过期清理）。
 *
 * - 仅当服务器确认本人已主动开启个人分析后才入队/发送；未开启不入队。
 * - 事件严格走共享版本化字典校验，禁止自由文本字段。
 * - 队列按实例 + 账号摘要隔离；退出/切换账号/撤回授权时清理对应队列。
 * - 业务与界面渲染不等待分析网络；失败只记原因计数。
 */
import {
    ANALYTICS_CLIENT_MAX_AGE_MS,
    ANALYTICS_CLIENT_MAX_ATTEMPTS,
    ANALYTICS_CLIENT_QUEUE_MAX,
    ANALYTICS_MAX_BATCH,
    ANALYTICS_SCHEMA_VERSION,
    ANALYTICS_SEARCH_IDLE_MS,
    validateAnalyticsEvent,
    type AnalyticsEvent,
    type AnalyticsEventName,
    type AnalyticsSurface,
} from '@mf/shared'
import { apiUrl, type AdminConfig } from './api'

const QUEUE_KEY = 'mf-analytics-queue-v1'
const CONSENT_KEY = 'mf-analytics-consent-v1'
const APP_VERSION = '0.2.0'

type QueuedEvent = AnalyticsEvent & {
    /** 端内单调耗时（仅当事件需要时作为 elapsedMs 使用） */
    attempts?: number
    queuedAt?: number
}

interface QueueState {
    scope: string
    items: QueuedEvent[]
    failures: Record<string, number>
}

let flushing = false
let flushTimer: ReturnType<typeof setTimeout> | null = null
let backoffMs = 2_000
let consentCache: { scope: string; enabled: boolean; at: number } | null = null

function scopeOf(cfg: AdminConfig): string {
    // 仅用于本地队列隔离，不存令牌原文
    const token = cfg.token ?? ''
    let h = 5381
    for (let i = 0; i < token.length; i++) h = ((h << 5) + h + token.charCodeAt(i)) >>> 0
    return `${cfg.serverUrl}|${h.toString(36)}`
}

function readQueue(): QueueState {
    try {
        const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? 'null') as Partial<QueueState> | null
        if (!raw || !Array.isArray(raw.items)) return { scope: '', items: [], failures: {} }
        return { scope: String(raw.scope ?? ''), items: raw.items as QueuedEvent[], failures: raw.failures ?? {} }
    } catch {
        return { scope: '', items: [], failures: {} }
    }
}

function writeQueue(state: QueueState): void {
    try {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(state))
    } catch {
        // 本地存储不可用：放弃队列，不影响业务
    }
}

function bumpFailure(state: QueueState, kind: string): void {
    state.failures[kind] = (state.failures[kind] ?? 0) + 1
}

export function clearAnalyticsQueue(scope?: string): void {
    const state = readQueue()
    if (!scope || state.scope === scope) {
        writeQueue({ scope: '', items: [], failures: {} })
    }
}

export function clearAnalyticsClientState(): void {
    consentCache = null
    try {
        localStorage.removeItem(QUEUE_KEY)
        localStorage.removeItem(CONSENT_KEY)
    } catch {
        /* ignore */
    }
}

export function getAnalyticsQueueSummary(): { queued: number; oldestMs: number | null; failures: Record<string, number> } {
    const state = readQueue()
    const now = Date.now()
    const fresh = state.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
    return {
        queued: fresh.length,
        oldestMs: fresh.length ? now - Math.min(...fresh.map(i => i.queuedAt ?? now)) : null,
        failures: { ...state.failures },
    }
}

async function fetchConsent(cfg: AdminConfig, force = false): Promise<boolean> {
    const scope = scopeOf(cfg)
    if (!force && consentCache && consentCache.scope === scope && Date.now() - consentCache.at < 30_000) {
        return consentCache.enabled
    }
    try {
        const res = await fetch(apiUrl(cfg, '/api/v1/analytics/settings'), {
            headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
            cache: 'no-store',
        })
        if (!res.ok) {
            consentCache = { scope, enabled: false, at: Date.now() }
            return false
        }
        const data = (await res.json()) as { enabled?: boolean }
        const enabled = data.enabled === true
        consentCache = { scope, enabled, at: Date.now() }
        try {
            localStorage.setItem(CONSENT_KEY, JSON.stringify({ scope, enabled, at: Date.now() }))
        } catch {
            /* ignore */
        }
        if (!enabled) {
            const state = readQueue()
            if (state.scope === scope) writeQueue({ ...state, items: [] })
        }
        return enabled
    } catch {
        return consentCache?.scope === scope ? consentCache.enabled : false
    }
}

export function invalidateAnalyticsConsent(): void {
    consentCache = null
}

/** 测试隔离：清空模块内队列定时器/并发状态/授权缓存（生产代码不调用） */
export function __resetAnalyticsClientForTest(): void {
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = null
    flushing = false
    backoffMs = 2_000
    consentCache = null
}

/** 记录一条界面/操作事件（不阻塞调用方；未授权时直接返回） */
export function trackWebEvent(
    cfg: AdminConfig,
    name: AnalyticsEventName,
    props: Record<string, unknown>,
    surface: AnalyticsSurface = 'web',
): void {
    void (async () => {
        try {
            const enabled = await fetchConsent(cfg)
            if (!enabled) return
            const scope = scopeOf(cfg)
            const envelope = {
                schemaVersion: ANALYTICS_SCHEMA_VERSION,
                eventId: crypto.randomUUID(),
                name,
                occurredAt: new Date().toISOString(),
                surface,
                appVersion: APP_VERSION,
                props,
            }
            const valid = validateAnalyticsEvent(envelope)
            if (!valid.ok || 'legacy' in valid) return
            const state = readQueue()
            if (state.scope && state.scope !== scope) {
                // 账号/实例切换：旧队列不得归给新账号
                clearAnalyticsQueue()
            }
            const next: QueueState = state.scope === scope ? state : { scope, items: [], failures: {} }
            const now = Date.now()
            next.items = next.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
            if (next.items.length >= ANALYTICS_CLIENT_QUEUE_MAX) {
                next.items.shift()
                bumpFailure(next, 'queue_overflow')
            }
            next.items.push({ ...(valid.event as AnalyticsEvent), queuedAt: now, attempts: 0 } as QueuedEvent)
            writeQueue(next)
            scheduleFlush(cfg)
        } catch {
            /* 分析永不影响业务 */
        }
    })()
}

function scheduleFlush(cfg: AdminConfig, delay = 300): void {
    if (flushTimer) return
    flushTimer = setTimeout(() => {
        flushTimer = null
        void flushQueue(cfg)
    }, delay)
}

export async function flushQueue(cfg: AdminConfig): Promise<void> {
    if (flushing) return
    flushing = true
    try {
        const state = readQueue()
        const scope = scopeOf(cfg)
        if (!cfg.token || state.scope !== scope || state.items.length === 0) return
        const now = Date.now()
        const fresh = state.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
        if (fresh.length !== state.items.length) {
            const expired = state.items.length - fresh.length
            if (expired > 0) bumpFailure(state, 'expired')
            state.items = fresh
            writeQueue(state)
        }
        if (state.items.length === 0) return
        const batch = state.items.slice(0, ANALYTICS_MAX_BATCH)
        const res = await fetch(apiUrl(cfg, '/api/v1/analytics/events'), {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
            },
            body: JSON.stringify({
                events: batch.map(({ attempts: _a, queuedAt: _q, ...e }) => e),
            }),
            signal: AbortSignal.timeout(10_000),
        })
        if (res.status === 401 || res.status === 403) {
            // 撤回授权/退出/令牌失效：停止发送并清理对应队列
            bumpFailure(state, res.status === 403 ? 'consent_blocked' : 'unauthorized')
            writeQueue({ ...state, items: [] })
            consentCache = { scope, enabled: false, at: Date.now() }
            return
        }
        if (!res.ok) {
            const retryable = res.status >= 500 || res.status === 429 || res.status === 408
            bumpFailure(state, retryable ? 'server_error' : 'rejected')
            for (const item of batch) item.attempts = (item.attempts ?? 0) + 1
            const live = state.items.filter(i => (i.attempts ?? 0) < ANALYTICS_CLIENT_MAX_ATTEMPTS)
            if (live.length < state.items.length) bumpFailure(state, 'retry_exhausted')
            state.items = live
            writeQueue(state)
            if (retryable && state.items.length > 0) {
                backoffMs = Math.min(5 * 60_000, backoffMs * 2)
                scheduleFlush(cfg, backoffMs)
            }
            return
        }
        const body = (await res.json().catch(() => ({}))) as {
            recorded?: number
            duplicates?: number
            rejected?: Array<{ index: number; code: string }>
        }
        backoffMs = 2_000
        // 已发送批次移除；服务端拒收的单项也不再阻塞后续队列
        const sentIds = new Set(batch.map(i => i.eventId))
        const remaining = readQueue()
        if (remaining.scope === scope) {
            remaining.items = remaining.items.filter(i => !sentIds.has(i.eventId))
            if (body.rejected?.length) bumpFailure(remaining, 'rejected')
            writeQueue(remaining)
            if (remaining.items.length > 0) scheduleFlush(cfg, 300)
        }
    } catch {
        const state = readQueue()
        bumpFailure(state, 'network')
        for (const item of state.items.slice(0, ANALYTICS_MAX_BATCH)) item.attempts = (item.attempts ?? 0) + 1
        state.items = state.items.filter(i => (i.attempts ?? 0) < ANALYTICS_CLIENT_MAX_ATTEMPTS)
        writeQueue(state)
        backoffMs = Math.min(5 * 60_000, backoffMs * 2)
        if (state.items.length > 0) scheduleFlush(cfg, backoffMs)
    } finally {
        flushing = false
    }
}

// ==================== 搜索会话追踪（同一界面首次有效查询起算，空闲 5 分钟/打开/退出结束） ====================

export type SearchEntry = 'newtab' | 'palette' | 'library' | 'popup' | 'nav' | 'web' | 'other'

export interface SearchTracker {
    onCompleted(input: {
        query: string
        mode: 'keyword' | 'semantic' | 'hybrid'
        resultCount: number
        elapsedMs: number
        error?: boolean
    }): void
    onOpened(input: { rank: number; targetKind: 'bookmark' | 'material' | 'folder' | 'snapshot' | 'other' }): void
    onAborted(): void
    end(reason?: 'idle' | 'exit' | 'aborted'): void
}

function countBucketCount(n: number): '0' | '1_9' | '10_99' | '100_499' | '500_1999' | '2000_plus' {
    if (n <= 0) return '0'
    if (n <= 9) return '1_9'
    if (n <= 99) return '10_99'
    if (n <= 499) return '100_499'
    if (n <= 1999) return '500_1999'
    return '2000_plus'
}

function rankBucket(rank: number): '1' | '2_3' | '4_10' | '11_plus' {
    if (rank <= 1) return '1'
    if (rank <= 3) return '2_3'
    if (rank <= 10) return '4_10'
    return '11_plus'
}

export function createSearchTracker(cfg: AdminConfig, entry: SearchEntry): SearchTracker {
    let sessionId = crypto.randomUUID()
    let startedAtMs: number | null = null
    let firstQueryAtMs: number | null = null
    let lastQuery = ''
    let changes = 0
    let lastCount = 0
    let opened = false
    let ended = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const clearIdle = (): void => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = null
    }
    const armIdle = (): void => {
        clearIdle()
        idleTimer = setTimeout(() => end('idle'), ANALYTICS_SEARCH_IDLE_MS)
    }
    const end = (reason: 'idle' | 'exit' | 'aborted' = 'idle'): void => {
        if (ended || startedAtMs === null) return
        ended = true
        window.removeEventListener('beforeunload', exit)
        clearIdle()
        const outcome = opened ? 'opened' : reason === 'aborted' ? 'aborted' : lastCount === 0 ? 'zero_result' : 'no_open'
        trackWebEvent(cfg, 'search_ended', { sessionId, outcome, idleTimeout: reason === 'idle' }, 'web')
    }
    function exit() {
        end('exit')
    }
    return {
        onCompleted(input) {
            const now = performance.now()
            if (ended) {
                sessionId = crypto.randomUUID()
                startedAtMs = firstQueryAtMs = null
                lastQuery = ''
                changes = 0
                opened = ended = false
            }
            if (startedAtMs === null) {
                startedAtMs = firstQueryAtMs = now - Math.max(0, input.elapsedMs)
                window.addEventListener('beforeunload', exit)
            }
            if (input.query && input.query !== lastQuery) {
                if (lastQuery !== '') changes = Math.min(3, changes + 1)
                lastQuery = input.query
            }
            lastCount = input.resultCount
            trackWebEvent(
                cfg,
                'search_completed',
                {
                    sessionId,
                    entry,
                    mode: input.mode,
                    resultCount: countBucketCount(input.resultCount),
                    queryChanges: changes as 0 | 1 | 2 | 3,
                    elapsedMs: Math.min(600_000, Math.round(now - (firstQueryAtMs ?? now))),
                    outcome: input.error ? 'error' : 'ok',
                },
                entry === 'newtab' ? 'newtab' : 'web',
            )
            if (input.error) {
                end('idle')
            } else {
                armIdle()
            }
        },
        onOpened(input) {
            if (ended || opened || startedAtMs === null || firstQueryAtMs === null) return
            opened = true
            const now = performance.now()
            const elapsed = Math.min(600_000, Math.round(now - (firstQueryAtMs ?? now)))
            trackWebEvent(
                cfg,
                'search_opened',
                {
                    sessionId,
                    rank: Math.max(1, Math.min(6, input.rank)) as 1 | 2 | 3 | 4 | 5 | 6,
                    rankBucket: rankBucket(input.rank),
                    elapsedMs: elapsed,
                    targetKind: input.targetKind,
                },
                entry === 'newtab' ? 'newtab' : 'web',
            )
            end('exit')
        },
        onAborted() {
            end('aborted')
        },
        end,
    }
}

export async function refreshAnalyticsConsent(cfg: AdminConfig): Promise<boolean> {
    return fetchConsent(cfg, true)
}
