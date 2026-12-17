/**
 * D213 产品分析采集引擎（单点汇聚）· D217 自建拆除 / 云端同意分层。
 *
 * 原则：
 *  - 自建部署永不采集（configureAnalyticsRuntime）；云端须总同意后方可写入。
 *  - 载荷严格走共享版本化事件字典（禁止自由文本/标识字段）；账号来自鉴权上下文。
 *  - 隐私前置：私密、隐私域名命中、策略未知的内容操作不产生分析记录；混合批次逐条判定。
 *  - 业务落库与界面渲染不等待分析网络；所有分析写入失败只吞异常并记失败计数，不影响主流程。
 *  - 自动落位/搜索会话等短期关联键只留本用户库；版本化事件按 event_id 幂等，业务事实按逻辑操作幂等。
 */

/** D217：仅官方云允许产品分析采集；自建整段关闭。由 createRouteContext / 测试显式配置。 */
let analyticsCloudRuntime = false

export function configureAnalyticsRuntime(opts: { cloud: boolean }): void {
    analyticsCloudRuntime = opts.cloud === true
}

export function analyticsProductCollectionAllowed(): boolean {
    return analyticsCloudRuntime
}

import { createHash, randomUUID } from 'node:crypto'
import {
    ANALYTICS_DEFAULT_TIMEZONE,
    ANALYTICS_MAX_BATCH,
    ANALYTICS_MAX_FUTURE_MS,
    ANALYTICS_RAW_RETENTION_DAYS,
    ANALYTICS_SCHEMA_VERSION,
    countBucket,
    isPrivacyDomain,
    validateAnalyticsEvent,
    type AnalyticsEvent,
    type AnalyticsEventName,
    type AnalyticsSource,
    type AnalyticsSurface,
    type LegacyEventName,
} from '@mf/shared'
import { SERVER_VERSION } from '../version'
import type { Store } from '../db/store'

import { dateKeyInTz, reportTimezone, addDaysKey } from '../db/analytics-time'
export * from '../db/analytics-time'

// ==================== 基础授权 / 隐私 / 事件记录 ====================

export function analyticsEnabled(store: Store): boolean {
    if (!analyticsProductCollectionAllowed()) return false
    return store.getAnalyticsConsent().enabled
}

/** 内容相关操作隐私资格：私密 / 隐私域命中 / 策略异常一律排除（D213 §3） */
export function contentEligible(store: Store, bookmarkIdOrRow: string | { id: string; is_private?: number; url_raw?: string }): boolean {
    try {
        const bm = typeof bookmarkIdOrRow === 'string' ? store.getBookmark(bookmarkIdOrRow) : bookmarkIdOrRow
        if (!bm) return false
        if ((bm as { is_private?: number }).is_private === 1) return false
        const url = (bm as { url_raw?: string; url_canonical?: string }).url_raw ?? (bm as { url_canonical?: string }).url_canonical
        if (!url) return false
        const patterns = store.privacyPatterns()
        if (!Array.isArray(patterns)) return false
        return !isPrivacyDomain(url, { patterns })
    } catch {
        return false
    }
}

function checkPolicyLoaded(store: Store): boolean {
    try {
        const patterns = store.privacyPatterns()
        return Array.isArray(patterns)
    } catch {
        return false
    }
}

function stableEventId(prefix: string, logicalKey: string): string {
    const hash = createHash('sha256').update(logicalKey).digest('hex').slice(0, 28)
    return `${prefix}_${hash}`.slice(0, 64)
}

/** 业务逻辑键 → 稳定 eventId（同一次逻辑操作重试不重复计数；只留本实例） */
export function analyticsEventIdFor(prefix: string, logicalKey: string): string {
    return stableEventId(prefix, logicalKey)
}

function newEventId(): string {
    return randomUUID()
}

/**
 * 服务端记录一条版本化事件（业务提交成功后调用；失败静默 + 失败计数，绝不影响主流程）。
 * 任何字段不合法时丢弃并记 rejected，不落半条数据。
 */
export function recordServerEvent(
    store: Store,
    name: AnalyticsEventName,
    props: Record<string, unknown>,
    opts: {
        surface?: AnalyticsSurface
        at?: string
        eventId?: string
        requireContentPolicy?: boolean
        /** 同一逻辑条目改评：重复 eventId 时覆盖 props（最终评价去重） */
        replaceExisting?: boolean
    } = {},
): boolean {
    try {
        if (!analyticsEnabled(store)) return false
        if (opts.requireContentPolicy && !checkPolicyLoaded(store)) {
            store.recordAnalyticsFailure('unknown_source')
            return false
        }
        const at = opts.at ?? new Date().toISOString()
        const raw = {
            schemaVersion: ANALYTICS_SCHEMA_VERSION,
            eventId: opts.eventId ?? newEventId(),
            name,
            occurredAt: at,
            surface: opts.surface ?? 'server',
            appVersion: SERVER_VERSION,
            props,
        }
        const parsed = validateAnalyticsEvent(raw)
        if (!parsed.ok || !('event' in parsed)) {
            store.recordAnalyticsFailure('rejected')
            console.warn('[analytics] server event rejected:', name, parsed.ok ? '' : parsed.code)
            return false
        }
        const result = store.insertAnalyticsEvent({
            eventId: parsed.event.eventId,
            schemaVersion: parsed.event.schemaVersion,
            name: parsed.event.name,
            occurredAt: parsed.event.occurredAt,
            surface: parsed.event.surface,
            appVersion: parsed.event.appVersion,
            source: 'server',
            props: parsed.event.props as unknown as Record<string, unknown>,
        })
        if (result === 'duplicate') {
            if (opts.replaceExisting && opts.eventId) {
                return store.updateAnalyticsEventProps(opts.eventId, parsed.event.props as unknown as Record<string, unknown>, at)
            }
            store.recordAnalyticsFailure('dedup')
            return false
        }
        return true
    } catch (err) {
        try {
            store.recordAnalyticsFailure('write_failed')
        } catch {
            /* 不影响业务 */
        }
        console.warn('[analytics] server event failed:', name, String(err).slice(0, 120))
        return false
    }
}

export interface IngestResult {
    recorded: number
    duplicates: number
    legacyRecorded: number
    rejected: Array<{ index: number; code: string; fields?: string[] }>
}

/**
 * 客户端批量事件入库（POST /analytics/events）。
 * 授权关闭时返回 consent_required（旧客户端不得绕过）；批大小超限拒绝；逐条校验允许部分失败。
 */
export function ingestAnalyticsEvents(
    store: Store,
    rawEvents: unknown[],
): { ok: true; result: IngestResult } | { ok: false; error: 'consent_required' | 'batch_too_large' | 'invalid_request' } {
    if (!Array.isArray(rawEvents)) return { ok: false, error: 'invalid_request' }
    if (rawEvents.length > ANALYTICS_MAX_BATCH) {
        store.recordAnalyticsFailure('queue_overflow')
        return { ok: false, error: 'batch_too_large' }
    }
    if (!analyticsEnabled(store)) {
        store.recordAnalyticsFailure('consent_blocked')
        return { ok: false, error: 'consent_required' }
    }
    const result: IngestResult = { recorded: 0, duplicates: 0, legacyRecorded: 0, rejected: [] }
    const nowMs = Date.now()
    const zone=reportTimezone(store)
    const today = dateKeyInTz(new Date(nowMs).toISOString(), zone)
    const earliest = addDaysKey(today,1-ANALYTICS_RAW_RETENTION_DAYS)
    for (let i = 0; i < rawEvents.length; i++) {
        const raw = rawEvents[i]
        let parsed: ReturnType<typeof validateAnalyticsEvent>
        try {
            parsed = validateAnalyticsEvent(raw)
        } catch {
            result.rejected.push({ index: i, code: 'invalid_envelope' })
            store.recordAnalyticsFailure('rejected')
            continue
        }
        if (!parsed.ok) {
            result.rejected.push({ index: i, code: parsed.code, ...(parsed.fields ? { fields: parsed.fields } : {}) })
            store.recordAnalyticsFailure('rejected')
            continue
        }
        if ('legacy' in parsed) {
            // 旧客户端事件进入旧 events 表，与新指标严格隔离；仍受授权与字段过滤约束
            store.recordEvents([{ name: parsed.legacy.name as LegacyEventName, props: parsed.legacy.props }])
            result.legacyRecorded++
            continue
        }
        const event = parsed.event
        const occurredMs = Date.parse(event.occurredAt)
        if (!Number.isFinite(occurredMs)) {
            result.rejected.push({ index: i, code: 'invalid_timestamp' })
            store.recordAnalyticsFailure('rejected')
            continue
        }
        if (occurredMs - nowMs > ANALYTICS_MAX_FUTURE_MS) {
            result.rejected.push({ index: i, code: 'clock_skew' })
            store.recordAnalyticsFailure('clock_skew')
            continue
        }
        if (dateKeyInTz(event.occurredAt,zone)<earliest) {
            result.rejected.push({ index: i, code: 'expired' })
            store.recordAnalyticsFailure('expired')
            continue
        }
        const inserted = store.insertAnalyticsEvent({
            eventId: event.eventId,
            schemaVersion: event.schemaVersion,
            name: event.name,
            occurredAt: event.occurredAt,
            surface: event.surface,
            appVersion: event.appVersion,
            source: 'client',
            props: event.props as unknown as Record<string, unknown>,
        })
        if (inserted === 'duplicate') {
            result.duplicates++
            store.recordAnalyticsFailure('dedup')
            continue
        }
        result.recorded++
        applySearchSideEffects(store, event, today)
    }
    return { ok: true, result }
}

function applySearchSideEffects(store: Store, event: AnalyticsEvent, _today: string): void {
    const e = event as unknown as { name: AnalyticsEventName; occurredAt: string; props: Record<string, unknown> }
    if (e.name === 'search_completed') {
        const p = e.props
        const elapsed = typeof p.elapsedMs === 'number' ? p.elapsedMs : 0
        const occurred = e.occurredAt
        const startedAt = new Date(Math.max(0, Date.parse(occurred) - elapsed)).toISOString()
        store.recordSearchCompleted({
            sessionId: String(p.sessionId),
            occurredAt: startedAt,
            entry: String(p.entry),
            mode: String(p.mode),
            resultCountBucket: String(p.resultCount),
            queryChanges: Number(p.queryChanges ?? 0),
            elapsedMs: elapsed,
            outcome: String(p.outcome ?? 'ok'),
        })
    } else if (e.name === 'search_opened') {
        const p = e.props
        store.recordSearchOpened({
            sessionId: String(p.sessionId),
            occurredAt: e.occurredAt,
            rankBucket: String(p.rankBucket),
            elapsedMs: Number(p.elapsedMs ?? 0),
        })
    } else if (e.name === 'search_ended') {
        const p = e.props
        store.recordSearchEnded({
            sessionId: String(p.sessionId),
            occurredAt: e.occurredAt,
            outcome: String(p.outcome ?? 'unknown'),
        })
    }
}

// ==================== 业务事实采集（安全包装；不阻塞业务） ====================

export function safeAnalytics(fn: () => void): void {
    try {
        fn()
    } catch (err) {
        console.warn('[analytics] hook failed:', String(err).slice(0, 160))
    }
}

/** 记录一次书签主动打开（按日事实 + 事件；私密/隐私域/未授权不记） */
export function trackBookmarkOpen(
    store: Store,
    bookmarkId: string,
    opts: { surface?: 'newtab' | 'web' | 'library' | 'popup' | 'nav' | 'search' | 'other'; source?: 'top' | 'search' | 'library' | 'nav' | 'other'; at?: string } = {},
): boolean {
    return safeWrap(() => {
        if (!analyticsEnabled(store)) return false
        const bm = store.getBookmark(bookmarkId)
        if (!bm || !contentEligible(store, bm)) return false
        const at = opts.at ?? new Date().toISOString()
        const tz = reportTimezone(store)
        const day = dateKeyInTz(at, tz)
        const wasFirst = store.bookmarkOpenFactCount() === 0
        store.recordAnalyticsBookmarkOpen({ bookmarkId, openDate: day, occurredAt: at })
        recordServerEvent(
            store,
            'bookmark_opened',
            { surface: opts.surface ?? 'web', source: opts.source ?? 'other' },
            { at },
        )
        if (wasFirst) {
            recordServerEvent(
                store,
                'first_open',
                { surface: opts.surface === 'newtab' ? 'newtab' : opts.surface === 'popup' ? 'popup' : opts.surface === 'nav' ? 'navsite' : 'web' },
                { at },
            )
        }
        return true
    }, false)
}

function safeWrap<T>(fn: () => T, fallback: T = undefined as T): T {
    try {
        return fn()
    } catch (err) {
        console.warn('[analytics] hook failed:', String(err).slice(0, 160))
        return fallback
    }
}

function normalizeSource(raw: unknown): AnalyticsSource {
    return ['rule', 'user_rule', 'prototype', 'vector', 'model', 'mixed', 'unknown'].includes(String(raw))
        ? (String(raw) as AnalyticsSource)
        : 'unknown'
}

export interface PlacementInput {
    bookmarkId: string
    fromFolderId?: string | null
    toFolderId: string
    versionId?: string | null
    taskKind: 'organize' | 'inbox'
    source: string
    createdFolder?: boolean
    confidence?: number | null
    strategyVersion?: string
    at?: string
}

/** 业务提交成功后登记自动落位（每个逻辑落位至多一条；覆盖旧落位时截断） */
export function trackPlacements(store: Store, versionId: string | null, actions: PlacementInput[]): number {
    return safeWrap(() => {
        if (!analyticsEnabled(store)) return 0
        let count = 0
        for (const a of actions) {
            if (!a.bookmarkId || !a.toFolderId) continue
            if (a.fromFolderId && a.fromFolderId === a.toFolderId) continue
            const bm = store.getBookmark(a.bookmarkId)
            if (!bm || !contentEligible(store, bm)) continue
            const at = a.at ?? new Date().toISOString()
            // 同一书签被再次自动落位：旧关联键截断（原纠正保留）
            store.truncateAnalyticsPlacement(a.bookmarkId, 'overwritten', at)
            const id = stableEventId('pl', `${versionId ?? 'v'}:${a.bookmarkId}:${a.toFolderId}:${at}`)
            store.insertAnalyticsPlacement({
                id,
                bookmarkId: a.bookmarkId,
                folderId: a.toFolderId,
                versionId: versionId ?? null,
                taskKind: a.taskKind,
                source: normalizeSource(a.source),
                createdAt: at,
            })
            const source = normalizeSource(a.source)
            const confidenceBand =
                a.confidence == null || !Number.isFinite(a.confidence)
                    ? 'unknown'
                    : a.confidence >= 0.85
                      ? 'high'
                      : a.confidence >= 0.6
                        ? 'mid'
                        : 'low'
            recordServerEvent(
                store,
                'placement_applied',
                {
                    placementId: id,
                    source,
                    taskKind: a.taskKind,
                    createdFolder: a.createdFolder === true,
                    batchSize: countBucket(actions.length),
                    confidenceBand,
                    ...(a.strategyVersion ? { strategyVersion: a.strategyVersion } : {}),
                },
                { at, eventId: stableEventId('pla', id) },
            )
            count++
        }
        if (versionId && actions.length > 0) {
            recordServerEvent(
                store,
                'organize_completed',
                {
                    trigger: actions[0]!.taskKind === 'inbox' ? 'inbox' : 'manual',
                    ok: true,
                    durationMs: 0,
                    applied: countBucket(count),
                    moved: countBucket(count),
                    source: normalizeSource(actions[0]!.source),
                },
                { at: actions[0]!.at ?? new Date().toISOString(), eventId: stableEventId('org', versionId) },
            )
        }
        return count
    }, 0)
}

/** 用户手动直接改放（拖拽/单条改放/移回收纳盒）：若命中自动落位则记一次纠正（往返不重复） */
export function trackManualMove(
    store: Store,
    bookmarkId: string,
    toFolderId: string,
    opts: { toInbox?: boolean; at?: string } = {},
): boolean {
    return safeWrap(() => {
        if (!analyticsEnabled(store)) return false
        const placement = store.activeAnalyticsPlacement(bookmarkId)
        if (!placement) return false
        if (placement.folder_id === toFolderId) return false
        const at = opts.at ?? new Date().toISOString()
        const kind = placement.task_kind === 'inbox' && opts.toInbox ? 'manual_return' : 'manual_move'
        const updated = store.correctAnalyticsPlacement(bookmarkId, toFolderId, kind, at)
        if (!updated) return false
        const created = Date.parse(updated.created_at)
        const corrected = Date.parse(at)
        const within24h = corrected - created <= 86_400_000
        const within7d = corrected - created <= 7 * 86_400_000
        recordServerEvent(
            store,
            'placement_corrected',
            {
                source: normalizeSource(updated.source),
                taskKind: updated.task_kind === 'inbox' ? 'inbox' : 'organize',
                correctionKind: kind,
                within24h,
                within7d,
            },
            { at, eventId: stableEventId('pcr', updated.id) },
        )
        return true
    }, false)
}

/** 外部变化（同步回放/删除/覆盖）截断观察期：单列原因，不计手动纠正 */
export function trackPlacementTruncated(store: Store, bookmarkId: string, reason: string, at?: string): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        store.truncateAnalyticsPlacement(bookmarkId, reason, at ?? new Date().toISOString())
    })
}

/** 成功撤销原版本（逆向版本不计新增整理；原版本满 7 天口径由指标计算） */
export function trackVersionReverted(
    store: Store,
    input: { originalVersionId: string; originalCreatedAt: string; undoVersionId: string; kind?: 'organize' | 'inbox' | 'other'; at?: string },
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        const at = input.at ?? new Date().toISOString()
        const ageMs = Math.max(0, Date.parse(at) - Date.parse(input.originalCreatedAt))
        const within7d = ageMs <= 7 * 86_400_000
        recordServerEvent(
            store,
            'version_reverted',
            {
                kind: input.kind ?? 'organize',
                within7d,
                ageHoursBucket: ageMs <= 86_400_000 ? '0_24' : ageMs <= 7 * 86_400_000 ? '24_168' : 'gt168',
            },
            { at, eventId: stableEventId('vre', input.undoVersionId || input.originalVersionId) },
        )
    })
}

export function trackFeatureUsed(
    store: Store,
    feature:
        | 'startpage'
        | 'nav_create'
        | 'nav_publish'
        | 'inbox_auto_sort'
        | 'reorganize'
        | 'material_convert'
        | 'material_read'
        | 'snapshot'
        | 'link_check'
        | 'link_process'
        | 'merge'
        | 'undo'
        | 'mcp_call'
        | 'webhook_config'
        | 'webhook_delivery',
    trigger: 'auto' | 'manual' | 'other' = 'manual',
    at?: string,
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        recordServerEvent(store, 'feature_used', { feature, trigger }, { at })
    })
}

export function trackOperationFinished(
    store: Store,
    kind:
        | 'extension_start'
        | 'connect'
        | 'popup_save'
        | 'sync'
        | 'import'
        | 'organize'
        | 'extract'
        | 'snapshot'
        | 'favicon'
        | 'home_load'
        | 'library_load'
        | 'api',
    durationMs: number,
    ok: boolean,
    opts: {
        errorCode?:
            | 'network'
            | 'timeout'
            | 'unauthorized'
            | 'forbidden'
            | 'not_found'
            | 'conflict'
            | 'invalid'
            | 'rate_limited'
            | 'server_error'
            | 'privacy_blocked'
            | 'offline'
            | 'other'
        routeTemplate?:
            | '/api/v1/bookmarks'
            | '/api/v1/bookmarks/:id'
            | '/api/v1/bookmarks/:id/click'
            | '/api/v1/organize/sessions'
            | '/api/v1/organize/tasks'
            | '/api/v1/organize/rollback/:id'
            | '/api/v1/search/unified'
            | '/api/v1/inbox/process'
            | '/api/v1/snapshots'
            | '/api/v1/snapshots/:id/view'
            | '/api/v1/sync/apply'
            | '/api/v1/import'
            | '/api/v1/nav/sites'
            | '/api/v1/analytics/events'
            | 'other'
        at?: string
    } = {},
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        const props: Record<string, unknown> = {
            kind,
            ok,
            durationMs: Math.max(0, Math.min(600_000, Math.round(durationMs))),
        }
        if (!ok && opts.errorCode) props.errorCode = opts.errorCode
        if (opts.routeTemplate) props.routeTemplate = opts.routeTemplate
        recordServerEvent(store, 'operation_finished', props, { at: opts.at })
    })
}

export function trackSyncConverged(
    store: Store,
    input: {
        direction: 'push' | 'pull' | 'both'
        opKind: 'create' | 'update' | 'move' | 'delete' | 'mixed' | 'other'
        ok: boolean
        durationMs: number
        backlog: number
        errorCode?:
            | 'network'
            | 'timeout'
            | 'unauthorized'
            | 'forbidden'
            | 'not_found'
            | 'conflict'
            | 'invalid'
            | 'rate_limited'
            | 'server_error'
            | 'privacy_blocked'
            | 'offline'
            | 'other'
    },
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        const props: Record<string, unknown> = {
            direction: input.direction,
            opKind: input.opKind,
            ok: input.ok,
            durationMs: Math.max(0, Math.min(600_000, Math.round(input.durationMs))),
            backlog: countBucket(input.backlog),
        }
        if (!input.ok && input.errorCode) props.errorCode = input.errorCode
        recordServerEvent(store, 'sync_converged', props)
    })
}

/** 目录生命周期（用户显式重命名/合并/删除；自动撤销清理单列） */
export function trackFolderChanged(
    store: Store,
    action: 'renamed' | 'merged' | 'deleted',
    trigger: 'manual' | 'auto' = 'manual',
    count = 1,
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        recordServerEvent(store, 'folder_changed', { action, trigger, count: countBucket(count) })
    })
}

/** 整理预览抽检最终评价：每任务条目只保留最终 verdict（改评覆盖不重复），事件仅作时间线 */
export function trackPreviewRated(
    store: Store,
    input: {
        taskId: string
        itemId: string
        verdict: 'ok' | 'wrong' | null
        source?: string
        confidenceBand?: string
        at?: string
    },
): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        if (input.verdict === null) {
            store.deleteAnalyticsPreviewRating(input.taskId, input.itemId)
            return
        }
        const rating = input.verdict === 'ok' ? 'agree' : 'disagree'
        const source = normalizeSource(input.source)
        const confidenceBand = ['low', 'mid', 'high', 'unknown'].includes(String(input.confidenceBand))
            ? (String(input.confidenceBand) as 'low' | 'mid' | 'high' | 'unknown')
            : 'unknown'
        store.upsertAnalyticsPreviewRating({
            taskId: input.taskId,
            itemId: input.itemId,
            verdict: rating,
            source,
            confidenceBand,
        })
        recordServerEvent(
            store,
            'preview_rated',
            { rating, source, confidenceBand },
            {
                at: input.at,
                eventId: stableEventId('prv', `${input.taskId}:${input.itemId}`),
                replaceExisting: true,
            },
        )
    })
}

export function trackAnonymousNavClick(store: Store, at = new Date().toISOString()): void {
    safeWrap(() => {
        const tz = reportTimezone(store)
        store.recordAnalyticsAnonymousClick(dateKeyInTz(at, tz))
    })
}

export function trackFeatureDailySnapshot(store: Store, at = new Date().toISOString()): void {
    safeWrap(() => {
        if (!analyticsEnabled(store)) return
        const today = dateKeyInTz(at, reportTimezone(store))
        const backlog = store.browserOpsBacklog()
        const oldestMs = backlog.oldestCreatedAt ? Math.max(0, Date.parse(at) - Date.parse(backlog.oldestCreatedAt)) : 0
        recordServerEvent(store, 'daily_queue_snapshot', {
            pending: countBucket(backlog.pending),
            oldestAgeBucket: oldestMs <= 1000 ? '0_1s' : oldestMs <= 10_000 ? '1_10s' : oldestMs <= 60_000 ? '10_60s' : oldestMs <= 300_000 ? '1_5m' : '5m_plus',
            failed: '0',
        }, { at, eventId: stableEventId('dqs', today) })
        const facts = store.analyticsResourceFacts()
        const newToday = store
            .listBookmarks({ limit: 'all' })
            .filter(b => (b.created_at ?? '').slice(0, 10) === today).length
        recordServerEvent(store, 'resource_daily', {
            bookmarks: countBucket(facts.bookmarks),
            folders: countBucket(facts.folders),
            depth: countBucket(facts.maxDepth),
            dailyNew: countBucket(newToday),
            devices: countBucket(store.analyticsDeviceCount()),
            snapshots: countBucket(facts.snapshots),
            snapshotSize: facts.snapshotBytes < 1_048_576 ? 'lt1mb' : facts.snapshotBytes <= 5 * 1_048_576 ? '1_5mb' : '5_plus',
            dbSize: 'lt1mb',
            iconsSize: 'lt1mb',
            monthlyGrowth: '0',
            inactiveAccounts: '0',
        }, { at, eventId: stableEventId('res', today) })
    })
}


export { ANALYTICS_DEFAULT_TIMEZONE }
