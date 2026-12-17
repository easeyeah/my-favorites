/**
 * D213 扩展端分析队列：按实例 + 账号摘要隔离；仅在服务器确认本人已开启个人分析后入队。
 * 有界批量、单队列单并发、限次退避、过期清理；退出/切换/撤回时清理对应队列。
 * 业务与界面渲染不等待分析网络；失败只记原因计数（mfAnalyticsFailures）。
 */
import { browser } from 'wxt/browser'
import {
    ANALYTICS_CLIENT_MAX_AGE_MS,
    ANALYTICS_CLIENT_MAX_ATTEMPTS,
    ANALYTICS_CLIENT_QUEUE_MAX,
    ANALYTICS_MAX_BATCH,
    ANALYTICS_SCHEMA_VERSION,
    validateAnalyticsEvent,
    type AnalyticsEvent,
    type AnalyticsEventName,
    type AnalyticsSurface,
} from '@mf/shared'
import { tokenDigest } from './token-digest'

const QUEUE_KEY = 'mfAnalyticsQueue'
const CONSENT_KEY = 'mfAnalyticsConsent'
const FAILURES_KEY = 'mfAnalyticsFailures'
const APP_VERSION = '0.2.0'

export interface ExtensionAnalyticsConfig {
    serverUrl: string
    token?: string
    accountName?: string
    /** D214/D217：仅 cloud 采集；自建本地硬停，不入队、不请求 settings */
    deployment?: 'selfhosted' | 'cloud'
    serverMode?: 'self' | 'cloud'
}

type QueuedEvent = AnalyticsEvent & {
    attempts?: number
    queuedAt?: number
}

interface QueueState {
    scope: string
    items: QueuedEvent[]
}

let flushing = false
let scheduled: ReturnType<typeof setTimeout> | null = null
let backoffMs = 2_000
const consentCache = new Map<string, { enabled: boolean; at: number }>()

async function scopeOf(cfg: ExtensionAnalyticsConfig): Promise<string> {
    const engine = globalThis.crypto?.subtle
    if (!engine) return ''
    const digest = await tokenDigest(cfg.token ?? '')
    return `${cfg.serverUrl}|${digest.slice(0, 24)}`
}

async function readQueue(): Promise<QueueState> {
    try {
        const raw = (await browser.storage.local.get([QUEUE_KEY]))[QUEUE_KEY] as Partial<QueueState> | undefined
        if (!raw || !Array.isArray(raw.items)) return { scope: '', items: [] }
        return { scope: String(raw.scope ?? ''), items: raw.items as QueuedEvent[] }
    } catch {
        return { scope: '', items: [] }
    }
}

async function writeQueue(state: QueueState): Promise<void> {
    try {
        await browser.storage.local.set({ [QUEUE_KEY]: state })
    } catch {
        /* ignore */
    }
}

async function bumpFailure(kind: string): Promise<void> {
    try {
        const raw = (await browser.storage.local.get([FAILURES_KEY]))[FAILURES_KEY] as Record<string, number> | undefined
        const counts = { ...(raw ?? {}) }
        counts[kind] = (counts[kind] ?? 0) + 1
        await browser.storage.local.set({ [FAILURES_KEY]: counts })
    } catch {
        /* ignore */
    }
}

export async function clearExtensionAnalyticsQueue(scope?: string): Promise<void> {
    try {
        const state = await readQueue()
        if (!scope || state.scope === scope) {
            await writeQueue({ scope: '', items: [] })
        }
    } catch {
        /* ignore */
    }
}

export async function extensionAnalyticsQueueSummary(): Promise<{
    queued: number
    oldestMs: number | null
}> {
    const state = await readQueue()
    const now = Date.now()
    const fresh = state.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
    return {
        queued: fresh.length,
        oldestMs: fresh.length ? now - Math.min(...fresh.map(i => i.queuedAt ?? now)) : null,
    }
}

async function consentEnabled(cfg: ExtensionAnalyticsConfig, force = false): Promise<boolean> {
    if (!cfg.token) return false
    const scope = await scopeOf(cfg)
    if (!scope) return false
    const hit = consentCache.get(scope)
    if (!force && hit && Date.now() - hit.at < 30_000) return hit.enabled
    try {
        const res = await fetch(`${cfg.serverUrl.replace(/\/+$/, '')}/api/v1/analytics/settings`, {
            headers: { authorization: `Bearer ${cfg.token}` },
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'error',
            signal: AbortSignal.timeout(4000),
        })
        if (!res.ok) {
            consentCache.set(scope, { enabled: false, at: Date.now() })
            return false
        }
        const data = (await res.json()) as { enabled?: unknown }
        const enabled = data.enabled === true
        consentCache.set(scope, { enabled, at: Date.now() })
        try {
            await browser.storage.local.set({ [CONSENT_KEY]: { scope, enabled, at: Date.now() } })
        } catch {
            /* ignore */
        }
        if (!enabled) await clearExtensionAnalyticsQueue(scope)
        return enabled
    } catch {
        return hit?.enabled ?? false
    }
}

export function invalidateExtensionAnalyticsConsent(): void {
    consentCache.clear()
}

/** D217：自建本地硬停——不依赖往返 settings；缺省按自建处理。 */
function isCloudAnalyticsTarget(cfg: ExtensionAnalyticsConfig): boolean {
    if (cfg.deployment === 'cloud' || cfg.serverMode === 'cloud') return true
    if (cfg.deployment === 'selfhosted' || cfg.serverMode === 'self') return false
    return false
}

export async function trackExtensionEvent(
    cfg: ExtensionAnalyticsConfig,
    name: AnalyticsEventName,
    props: Record<string, unknown>,
    surface: AnalyticsSurface = 'extension',
): Promise<void> {
    try {
        if (!cfg.token || !cfg.serverUrl) return
        if (!isCloudAnalyticsTarget(cfg)) {
            await clearExtensionAnalyticsQueue()
            return
        }
        if (!(await consentEnabled(cfg))) return
        const scope = await scopeOf(cfg)
        if (!scope) return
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
        const state = await readQueue()
        if (state.scope && state.scope !== scope) await clearExtensionAnalyticsQueue()
        const next: QueueState = state.scope === scope ? state : { scope, items: [] }
        const now = Date.now()
        next.items = next.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
        if (next.items.length >= ANALYTICS_CLIENT_QUEUE_MAX) {
            next.items.shift()
            await bumpFailure('queue_overflow')
        }
        next.items.push({ ...(valid.event as AnalyticsEvent), queuedAt: now, attempts: 0 } as QueuedEvent)
        await writeQueue(next)
        scheduleFlush(cfg, 400)
    } catch {
        /* 分析永不影响业务 */
    }
}

function scheduleFlush(cfg: ExtensionAnalyticsConfig, delay = 300): void {
    if (scheduled) return
    scheduled = setTimeout(() => {
        scheduled = null
        void flushExtensionQueue(cfg)
    }, delay)
}

export async function flushExtensionQueue(cfg: ExtensionAnalyticsConfig): Promise<void> {
    if (flushing) return
    flushing = true
    try {
        if (!cfg.token || !cfg.serverUrl) return
        if (!isCloudAnalyticsTarget(cfg)) {
            await clearExtensionAnalyticsQueue()
            return
        }
        const scope = await scopeOf(cfg)
        if (!scope) return
        const state = await readQueue()
        if (state.scope !== scope || state.items.length === 0) return
        const now = Date.now()
        const fresh = state.items.filter(i => !i.queuedAt || now - i.queuedAt <= ANALYTICS_CLIENT_MAX_AGE_MS)
        if (fresh.length !== state.items.length) await bumpFailure('expired')
        state.items = fresh
        await writeQueue(state)
        if (state.items.length === 0) return
        const batch = state.items.slice(0, ANALYTICS_MAX_BATCH)
        const res = await fetch(`${cfg.serverUrl.replace(/\/+$/, '')}/api/v1/analytics/events`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
            body: JSON.stringify({
                events: batch.map(({ attempts: _a, queuedAt: _q, ...e }) => e),
            }),
            credentials: 'omit',
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
        })
        if (res.status === 401 || res.status === 403) {
            await bumpFailure(res.status === 403 ? 'consent_blocked' : 'unauthorized')
            await clearExtensionAnalyticsQueue(scope)
            consentCache.set(scope, { enabled: false, at: Date.now() })
            return
        }
        if (!res.ok) {
            const retryable = res.status >= 500 || res.status === 429 || res.status === 408
            await bumpFailure(retryable ? 'server_error' : 'rejected')
            for (const item of batch) item.attempts = (item.attempts ?? 0) + 1
            const live = state.items.filter(i => (i.attempts ?? 0) < ANALYTICS_CLIENT_MAX_ATTEMPTS)
            if (live.length < state.items.length) await bumpFailure('retry_exhausted')
            await writeQueue({ scope, items: live })
            if (retryable && live.length > 0) {
                backoffMs = Math.min(5 * 60_000, backoffMs * 2)
                scheduleFlush(cfg, backoffMs)
            }
            return
        }
        const body = (await res.json().catch(() => ({}))) as {
            rejected?: Array<{ code: string }>
        }
        backoffMs = 2_000
        const sentIds = new Set(batch.map(i => i.eventId))
        const remaining = await readQueue()
        if (remaining.scope === scope) {
            remaining.items = remaining.items.filter(i => !sentIds.has(i.eventId))
            if (body.rejected?.length) await bumpFailure('rejected')
            await writeQueue(remaining)
            if (remaining.items.length > 0) scheduleFlush(cfg, 300)
        }
    } catch {
        await bumpFailure('network')
        const state = await readQueue()
        for (const item of state.items.slice(0, ANALYTICS_MAX_BATCH)) item.attempts = (item.attempts ?? 0) + 1
        state.items = state.items.filter(i => (i.attempts ?? 0) < ANALYTICS_CLIENT_MAX_ATTEMPTS)
        await writeQueue(state)
        backoffMs = Math.min(5 * 60_000, backoffMs * 2)
        if (state.items.length > 0) scheduleFlush(cfg, backoffMs)
    } finally {
        flushing = false
    }
}
