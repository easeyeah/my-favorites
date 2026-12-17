import { ANALYTICS_RAW_RETENTION_DAYS, ANALYTICS_DAILY_RETENTION_MONTHS } from '@mf/shared'
import { dateKeyInTz, dayBoundsIso, addDaysKey, reportTimezone } from '../analytics-time'
import { newId, now } from '../connection'
import type { Store } from '../store'

// 日汇总只允许报表维度，禁止会话、任务或导入标识。
// 100 ms 作为历史耗时直方图的精度，避免时延逐毫秒分裂维度。
export const ANALYTICS_DURATION_BUCKET_MS = 100
const dimensionKeys = [
    'ok',
    'imported',
    'organized',
    'visible',
    'feature',
    'trigger',
    'action',
    'expanded',
    'persisted',
    'duplicate',
    'kind',
    'routeTemplate',
] as const
export function eventDimensions(events: AnalyticsEventRow[]) {
    const groups = new Map<string, number>()
    for (const e of events) {
        const raw = JSON.parse(e.props)
        const props: Record<string, unknown> = {}
        for (const key of dimensionKeys) if (key in raw) props[key] = raw[key]
        if (typeof raw.durationMs === 'number')
            props.durationMs = Math.ceil(raw.durationMs / ANALYTICS_DURATION_BUCKET_MS) * ANALYTICS_DURATION_BUCKET_MS
        const dimension = JSON.stringify({ name: e.name, surface: e.surface, appVersion: e.app_version, props })
        groups.set(dimension, (groups.get(dimension) ?? 0) + 1)
    }
    return [...groups].map(([dimension, sample]) => ({ category: 'event', dimension, sample, numerator: sample, denominator: 0 }))
}

export function matchesImport(first: { at: string; importId?: string }, at: string, props: Record<string, unknown>): boolean {
    if (
        !props.visible ||
        !props.organized ||
        props.imported === false ||
        typeof props.elapsedMs !== 'number' ||
        props.elapsedMs > 60_000
    )
        return false
    if (first.importId || props.importId) return !!first.importId && first.importId === props.importId
    const delta = Date.parse(at) - Date.parse(first.at)
    return delta >= 0 && delta <= 60_000
}

export interface AnalyticsEventRow {
    id: number
    event_id: string
    schema_version: number
    name: string
    occurred_at: string
    received_at: string
    surface: string
    app_version: string
    source: string
    props: string
}

export interface AnalyticsPlacementRow {
    id: string
    bookmark_id: string
    folder_id: string
    version_id: string | null
    task_kind: string
    source: string
    created_at: string
    corrected_at: string | null
    corrected_to_folder_id: string | null
    correction_kind: string | null
    truncated_at: string | null
    truncated_reason: string | null
    settled_at: string | null
    corrected_24h: number | null
    corrected_7d: number | null
}

export interface AnalyticsSearchSessionRow {
    session_id: string
    started_at: string
    last_activity_at: string
    ended_at: string | null
    entry: string
    mode: string
    query_changes: number
    result_count_bucket: string
    outcome: string | null
    opened_at: string | null
    first_open_rank_bucket: string | null
    elapsed_ms: number | null
    updated_at: string
}

export interface AnalyticsRollupRow {
    day: string
    category: string
    dimension: string
    numerator: number
    denominator: number
    sample: number
    updated_at: string
}

export const analyticsMethods = {
    // ---------- 授权同意（D217：云端总同意 + 类型；自建运行时永不采集） ----------
    getAnalyticsConsent(this: Store): {
        enabled: boolean
        updatedAt: string | null
        categories: { product_usage: boolean; reliability: boolean; cost_capacity: boolean }
    } {
        const raw = this.getPref('analytics_consent') as {
            enabled?: unknown
            updatedAt?: unknown
            categories?: Partial<{ product_usage: unknown; reliability: unknown; cost_capacity: unknown }>
        } | undefined
        const cats = raw?.categories
        return {
            enabled: raw?.enabled === true,
            updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
            categories: {
                product_usage: cats?.product_usage !== false,
                reliability: cats?.reliability !== false,
                cost_capacity: cats?.cost_capacity === true,
            },
        }
    },

    setAnalyticsConsent(
        this: Store,
        enabled: boolean,
        categories?: Partial<{ product_usage: boolean; reliability: boolean; cost_capacity: boolean }>,
    ): {
        enabled: boolean
        updatedAt: string
        categories: { product_usage: boolean; reliability: boolean; cost_capacity: boolean }
    } {
        const prev = this.getAnalyticsConsent()
        const nextCats = {
            product_usage: categories?.product_usage ?? prev.categories.product_usage,
            reliability: categories?.reliability ?? prev.categories.reliability,
            cost_capacity: categories?.cost_capacity ?? prev.categories.cost_capacity,
        }
        // 总同意刚打开时：默认可采两类开、成本关（与 D217 表一致）
        if (enabled && !prev.enabled && !categories) {
            nextCats.product_usage = true
            nextCats.reliability = true
            nextCats.cost_capacity = false
        }
        const value = { enabled: enabled === true, updatedAt: now(), categories: nextCats }
        this.setPref('analytics_consent', value)
        return value
    },

    firstAnalyticsImport(this: Store) {
        const archived = this.getPref('analytics_first_day') as { day: string; achieved: boolean } | undefined
        if (archived) return archived
        const row = this.db
            .prepare(
                `SELECT occurred_at,props FROM analytics_event
            WHERE name='import_completed' AND json_extract(props,'$.ok')=1 AND json_extract(props,'$.imported')!='0'
            ORDER BY occurred_at,id LIMIT 1`,
            )
            .get() as { occurred_at: string; props: string } | undefined
        return row
            ? {
                  day: dateKeyInTz(row.occurred_at, reportTimezone(this)),
                  at: row.occurred_at,
                  importId: JSON.parse(row.props).importId as string | undefined,
              }
            : undefined
    },

    // ---------- 版本化分析事件（按 event_id 幂等） ----------
    insertAnalyticsEvent(
        this: Store,
        input: {
            eventId: string
            schemaVersion: number
            name: string
            occurredAt: string
            surface: string
            appVersion: string
            source: 'client' | 'server'
            props: Record<string, unknown>
        },
    ): 'inserted' | 'duplicate' {
        const existed = this.db.prepare('SELECT 1 FROM analytics_event WHERE event_id = ?').get(input.eventId)
        if (existed) return 'duplicate'
        this.db
            .prepare(
                `INSERT INTO analytics_event
         (event_id, schema_version, name, occurred_at, received_at, surface, app_version, source, props)
         VALUES (?,?,?,?,?,?,?,?,?)`,
            )
            .run(
                input.eventId,
                input.schemaVersion,
                input.name,
                input.occurredAt,
                now(),
                input.surface,
                input.appVersion,
                input.source,
                JSON.stringify(input.props ?? {}),
            )
        return 'inserted'
    },

    updateAnalyticsEventProps(this: Store, eventId: string, props: Record<string, unknown>, occurredAt?: string): boolean {
        const res = occurredAt
            ? this.db
                  .prepare('UPDATE analytics_event SET props = ?, occurred_at = ? WHERE event_id = ?')
                  .run(JSON.stringify(props ?? {}), occurredAt, eventId)
            : this.db.prepare('UPDATE analytics_event SET props = ? WHERE event_id = ?').run(JSON.stringify(props ?? {}), eventId)
        return Number(res.changes) > 0
    },

    listAnalyticsEvents(
        this: Store,
        opts: {
            from?: string
            to?: string
            name?: string
            names?: string[]
            surface?: string
            appVersion?: string
        } = {},
    ): AnalyticsEventRow[] {
        const where: string[] = []
        const args: string[] = []
        if (opts.from) {
            where.push('occurred_at >= ?')
            args.push(opts.from)
        }
        if (opts.to) {
            where.push('occurred_at <= ?')
            args.push(opts.to)
        }
        if (opts.names) {
            if (!opts.names.length) return []
            where.push(`name IN (${opts.names.map(() => '?').join(',')})`)
            args.push(...opts.names)
        }
        if (opts.name) {
            where.push('name = ?')
            args.push(opts.name)
        }
        if (opts.surface) {
            where.push('surface = ?')
            args.push(opts.surface)
        }
        if (opts.appVersion) {
            where.push('app_version = ?')
            args.push(opts.appVersion)
        }
        const sql = `SELECT * FROM analytics_event ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY occurred_at ASC, id ASC`
        return this.db.prepare(sql).all(...args) as unknown as AnalyticsEventRow[]
    },

    countAnalyticsEvents(this: Store, name?: string): number {
        const row = name
            ? (this.db.prepare('SELECT COUNT(*) AS c FROM analytics_event WHERE name = ?').get(name) as { c: number })
            : (this.db.prepare('SELECT COUNT(*) AS c FROM analytics_event').get() as { c: number })
        return Number(row.c)
    },

    analyticsEventRange(this: Store): { oldest: string | null; newest: string | null; events: number } {
        const row = this.db
            .prepare('SELECT COUNT(*) AS c, MIN(occurred_at) AS oldest, MAX(occurred_at) AS newest FROM analytics_event')
            .get() as { c: number; oldest: string | null; newest: string | null }
        return { events: Number(row.c), oldest: row.oldest ?? null, newest: row.newest ?? null }
    },

    // ---------- 失败计数（拒收/过期/队列溢出/去重/聚合延迟/未知来源） ----------
    recordAnalyticsFailure(this: Store, kind: string, amount = 1): void {
        this.db
            .prepare(
                `INSERT INTO analytics_failure_counter (kind, count, last_at) VALUES (?,?,?)
                 ON CONFLICT(kind) DO UPDATE SET count = count + excluded.count, last_at = excluded.last_at`,
            )
            .run(kind.slice(0, 40), Math.max(0, Math.trunc(amount)), now())
    },

    analyticsFailures(this: Store): Record<string, number> {
        const rows = this.db.prepare('SELECT kind, count FROM analytics_failure_counter').all() as Array<{
            kind: string
            count: number
        }>
        return Object.fromEntries(rows.map(r => [r.kind, Number(r.count)]))
    },

    // ---------- 自动落位关联键（只留本用户库；7 天结算，30 天后清理） ----------
    insertAnalyticsPlacement(
        this: Store,
        input: {
            bookmarkId: string
            folderId: string
            versionId?: string | null
            taskKind: 'organize' | 'inbox'
            source: string
            createdAt?: string
            id?: string
        },
    ): string {
        const id = input.id ?? newId()
        this.db
            .prepare(
                `INSERT OR IGNORE INTO analytics_placement
         (id, bookmark_id, folder_id, version_id, task_kind, source, created_at)
         VALUES (?,?,?,?,?,?,?)`,
            )
            .run(id, input.bookmarkId, input.folderId, input.versionId ?? null, input.taskKind, input.source, input.createdAt ?? now())
        return id
    },

    activeAnalyticsPlacement(this: Store, bookmarkId: string): AnalyticsPlacementRow | undefined {
        return this.db
            .prepare(
                `SELECT * FROM analytics_placement
                 WHERE bookmark_id = ? AND corrected_at IS NULL AND truncated_at IS NULL
                 ORDER BY created_at DESC, id DESC LIMIT 1`,
            )
            .get(bookmarkId) as AnalyticsPlacementRow | undefined
    },

    /** 用户直接移放 → 每个自动落位至多记一次纠正；返回被结算的落位行 */
    correctAnalyticsPlacement(
        this: Store,
        bookmarkId: string,
        toFolderId: string,
        kind: 'manual_move' | 'manual_return',
        atIso = now(),
    ): AnalyticsPlacementRow | undefined {
        const row = this.activeAnalyticsPlacement(bookmarkId)
        if (!row) return undefined
        if (row.folder_id === toFolderId) return undefined
        this.db
            .prepare(
                `UPDATE analytics_placement
                 SET corrected_at = ?, corrected_to_folder_id = ?, correction_kind = ?
                 WHERE id = ? AND corrected_at IS NULL AND truncated_at IS NULL`,
            )
            .run(atIso, toFolderId, kind, row.id)
        return this.db.prepare('SELECT * FROM analytics_placement WHERE id = ?').get(row.id) as AnalyticsPlacementRow | undefined
    },

    truncateAnalyticsPlacement(this: Store, bookmarkId: string, reason: string, atIso = now()): number {
        return Number(
            this.db
                .prepare(
                    `UPDATE analytics_placement SET truncated_at = ?, truncated_reason = ?
                     WHERE bookmark_id = ? AND corrected_at IS NULL AND truncated_at IS NULL`,
                )
                .run(atIso, reason.slice(0, 40), bookmarkId).changes,
        )
    },

    listAnalyticsPlacements(this: Store, opts: { from?: string; to?: string; taskKind?: string } = {}): AnalyticsPlacementRow[] {
        const where: string[] = []
        const args: string[] = []
        if (opts.from) {
            where.push('created_at >= ?')
            args.push(opts.from)
        }
        if (opts.to) {
            where.push('created_at <= ?')
            args.push(opts.to)
        }
        if (opts.taskKind) {
            where.push('task_kind = ?')
            args.push(opts.taskKind)
        }
        const sql = `SELECT * FROM analytics_placement ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ASC, id ASC`
        return this.db.prepare(sql).all(...args) as unknown as AnalyticsPlacementRow[]
    },

    /** 结算已满 7 天的落位（幂等；只写 corrected_24h/corrected_7d 与 settled_at） */
    settleAnalyticsPlacements(this: Store, atIso = now()): number {
        const cutoff = new Date(Date.parse(atIso) - 7 * 86_400_000).toISOString()
        const rows = this.db
            .prepare(
                `SELECT * FROM analytics_placement
                 WHERE settled_at IS NULL AND created_at <= ? AND truncated_at IS NULL`,
            )
            .all(cutoff) as unknown as AnalyticsPlacementRow[]
        const upd = this.db.prepare('UPDATE analytics_placement SET settled_at = ?, corrected_24h = ?, corrected_7d = ? WHERE id = ?')
        for (const r of rows) {
            const correctedAt = r.corrected_at ? Date.parse(r.corrected_at) : null
            const created = Date.parse(r.created_at)
            const within24 = correctedAt !== null && correctedAt - created <= 86_400_000
            const within7 = correctedAt !== null && correctedAt - created <= 7 * 86_400_000
            upd.run(atIso, within24 ? 1 : 0, within7 ? 1 : 0, r.id)
        }
        return rows.length
    },

    // ---------- 搜索会话（同一界面首次有效查询起算；改词沿用；空闲 5 分钟/打开/退出结束） ----------
    recordSearchCompleted(
        this: Store,
        input: {
            sessionId: string
            occurredAt: string
            entry: string
            mode: string
            resultCountBucket: string
            queryChanges: number
            elapsedMs: number
            outcome: string
        },
    ): void {
        const existing = this.db.prepare('SELECT * FROM analytics_search_session WHERE session_id = ?').get(input.sessionId) as
            AnalyticsSearchSessionRow | undefined
        if (!existing) {
            this.db
                .prepare(
                    `INSERT INTO analytics_search_session
           (session_id, started_at, last_activity_at, ended_at, entry, mode, query_changes, result_count_bucket, outcome, updated_at)
           VALUES (?,?,?,NULL,?,?,?,?,?,?)`,
                )
                .run(
                    input.sessionId,
                    input.occurredAt,
                    input.occurredAt,
                    input.entry,
                    input.mode,
                    Math.max(0, Math.trunc(input.queryChanges)),
                    input.resultCountBucket,
                    input.outcome,
                    now(),
                )
            return
        }
        this.db
            .prepare(
                `UPDATE analytics_search_session SET
                 last_activity_at = CASE WHEN ? > last_activity_at THEN ? ELSE last_activity_at END,
                 entry = ?, mode = ?, query_changes = MAX(query_changes, ?),
                 result_count_bucket = ?, outcome = CASE WHEN ? = 'error' THEN 'error' ELSE COALESCE(?, outcome) END,
                 updated_at = ?
                 WHERE session_id = ?`,
            )
            .run(
                input.occurredAt,
                input.occurredAt,
                input.entry,
                input.mode,
                Math.max(0, Math.trunc(input.queryChanges)),
                input.resultCountBucket,
                input.outcome,
                input.outcome,
                now(),
                input.sessionId,
            )
    },

    recordSearchOpened(
        this: Store,
        input: {
            sessionId: string
            occurredAt: string
            rankBucket: string
            elapsedMs: number
        },
    ): void {
        const existing = this.db.prepare('SELECT * FROM analytics_search_session WHERE session_id = ?').get(input.sessionId) as
            AnalyticsSearchSessionRow | undefined
        if (!existing) {
            this.db
                .prepare(
                    `INSERT INTO analytics_search_session
           (session_id, started_at, last_activity_at, ended_at, entry, mode, query_changes, result_count_bucket, outcome, opened_at, first_open_rank_bucket, elapsed_ms, updated_at)
           VALUES (?,?,?,NULL,'other','keyword',0,'0','opened',?,?,?,?)`,
                )
                .run(
                    input.sessionId,
                    input.occurredAt,
                    input.occurredAt,
                    input.occurredAt,
                    input.rankBucket,
                    Math.max(0, Math.trunc(input.elapsedMs)),
                    now(),
                )
            return
        }
        // 只记录首次打开（排名/耗时皆以首次为准）
        if (existing.opened_at) {
            this.db
                .prepare(
                    `UPDATE analytics_search_session SET last_activity_at = CASE WHEN ? > last_activity_at THEN ? ELSE last_activity_at END, updated_at = ? WHERE session_id = ?`,
                )
                .run(input.occurredAt, input.occurredAt, now(), input.sessionId)
            return
        }
        this.db
            .prepare(
                `UPDATE analytics_search_session SET
                 opened_at = ?, first_open_rank_bucket = ?, elapsed_ms = ?, outcome = 'opened',
                 last_activity_at = CASE WHEN ? > last_activity_at THEN ? ELSE last_activity_at END,
                 updated_at = ?
                 WHERE session_id = ? AND opened_at IS NULL`,
            )
            .run(
                input.occurredAt,
                input.rankBucket,
                Math.max(0, Math.trunc(input.elapsedMs)),
                input.occurredAt,
                input.occurredAt,
                now(),
                input.sessionId,
            )
    },

    recordSearchEnded(
        this: Store,
        input: {
            sessionId: string
            occurredAt: string
            outcome: string
        },
    ): void {
        const existing = this.db.prepare('SELECT * FROM analytics_search_session WHERE session_id = ?').get(input.sessionId) as
            AnalyticsSearchSessionRow | undefined
        if (!existing) return
        // 已有首次打开 → 结束态保持 opened；否则按上报的 no_open/zero_result/error/aborted/unknown 记
        const outcome = existing.opened_at ? 'opened' : input.outcome
        this.db
            .prepare(
                `UPDATE analytics_search_session SET ended_at = COALESCE(ended_at, ?), outcome = ?,
                 last_activity_at = CASE WHEN ? > last_activity_at THEN ? ELSE last_activity_at END, updated_at = ?
                 WHERE session_id = ?`,
            )
            .run(input.occurredAt, outcome, input.occurredAt, input.occurredAt, now(), input.sessionId)
    },

    listAnalyticsSearchSessions(this: Store, opts: { from?: string; to?: string } = {}): AnalyticsSearchSessionRow[] {
        const where: string[] = []
        const args: string[] = []
        if (opts.from) {
            where.push('started_at >= ?')
            args.push(opts.from)
        }
        if (opts.to) {
            where.push('started_at <= ?')
            args.push(opts.to)
        }
        const sql = `SELECT * FROM analytics_search_session ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at ASC`
        return this.db.prepare(sql).all(...args) as unknown as AnalyticsSearchSessionRow[]
    },

    // ---------- 按日书签使用事实（跨设备按账号去重；只留本库） ----------
    recordAnalyticsBookmarkOpen(
        this: Store,
        input: {
            bookmarkId: string
            openDate: string
            occurredAt?: string
        },
    ): void {
        const at = input.occurredAt ?? now()
        this.db
            .prepare(
                `INSERT INTO analytics_bookmark_open (bookmark_id, open_date, first_opened_at, last_opened_at, opens)
                 VALUES (?,?,?,?,1)
                 ON CONFLICT(bookmark_id, open_date) DO UPDATE SET
                   last_opened_at = excluded.last_opened_at, opens = opens + 1`,
            )
            .run(input.bookmarkId, input.openDate, at, at)
    },

    listAnalyticsBookmarkOpens(
        this: Store,
        opts: { from?: string; to?: string; daysOnly?: boolean } = {},
    ): Array<{
        bookmark_id: string
        open_date: string
        first_opened_at: string
        last_opened_at: string
        opens: number
    }> {
        const where: string[] = []
        const args: string[] = []
        if (opts.from) {
            where.push('open_date >= ?')
            args.push(opts.from)
        }
        if (opts.to) {
            where.push('open_date <= ?')
            args.push(opts.to)
        }
        if (opts.daysOnly) {
            // 活跃/留存只需要有使用的日期，避免装载每条书签的逐日打开记录。
            const days = this.db
                .prepare(
                    `SELECT DISTINCT open_date FROM analytics_bookmark_open ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`,
                )
                .all(...args)
            return days.map(r => ({
                open_date: String(r.open_date),
                bookmark_id: '',
                first_opened_at: '',
                last_opened_at: '',
                opens: 0,
            }))
        }
        const sql = `SELECT * FROM analytics_bookmark_open ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY open_date ASC, bookmark_id ASC`
        return this.db.prepare(sql).all(...args) as unknown as Array<{
            bookmark_id: string
            open_date: string
            first_opened_at: string
            last_opened_at: string
            opens: number
        }>
    },

    // ---------- 匿名公开站点击（只计数，不归属站主账号） ----------
    recordAnalyticsAnonymousClick(this: Store, day: string): void {
        this.db
            .prepare(
                `INSERT INTO analytics_anonymous_click (day, clicks, updated_at) VALUES (?,1,?)
                 ON CONFLICT(day) DO UPDATE SET clicks = clicks + 1, updated_at = excluded.updated_at`,
            )
            .run(day, now())
    },

    listAnalyticsAnonymousClicks(this: Store, from?: string, to?: string): Array<{ day: string; clicks: number }> {
        const where: string[] = []
        const args: string[] = []
        if (from) {
            where.push('day >= ?')
            args.push(from)
        }
        if (to) {
            where.push('day <= ?')
            args.push(to)
        }
        return this.db
            .prepare(
                `SELECT day, clicks FROM analytics_anonymous_click ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY day ASC`,
            )
            .all(...args) as Array<{ day: string; clicks: number }>
    },

    // ---------- 成本来源输入（实例级：存储/带宽/分摊；AI 直接复用 ai_usage_event） ----------
    upsertAnalyticsCostInput(
        this: Store,
        input: {
            month: string
            category: string
            source: string
            amountCny: number
            complete?: boolean
        },
    ): void {
        this.db
            .prepare(
                `INSERT INTO analytics_cost_input (month, category, source, amount_cny, complete, created_at)
                 VALUES (?,?,?,?,?,?)
                 ON CONFLICT(month, category, source) DO UPDATE SET
                   amount_cny = excluded.amount_cny, complete = excluded.complete, created_at = excluded.created_at`,
            )
            .run(
                input.month,
                input.category,
                input.source,
                Math.max(0, Number(input.amountCny) || 0),
                input.complete === false ? 0 : 1,
                now(),
            )
    },

    listAnalyticsCostInputs(
        this: Store,
        month: string,
    ): Array<{
        month: string
        category: string
        source: string
        amount_cny: number
        complete: number
    }> {
        return this.db
            .prepare(
                'SELECT month, category, source, amount_cny, complete FROM analytics_cost_input WHERE month = ? ORDER BY category, source',
            )
            .all(month) as unknown as Array<{
            month: string
            category: string
            source: string
            amount_cny: number
            complete: number
        }>
    },

    /** AI 用量账本（分析用）：按月与 cost_source 聚合；只返回分类，不返回模型名 */
    aiUsageByCostSource(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        cost_source: string
        calls: number
        cost_usd_micros: number | null
        unpriced_calls: number
        usage_missing_calls: number
        total_tokens: number
    }> {
        const rows = this.db
            .prepare(
                `SELECT COALESCE(NULLIF(cost_source, ''), 'unknown') AS cost_source,
                        COUNT(*) AS calls,
                        SUM(cost_usd_micros) AS cost_usd_micros,
                        SUM(CASE WHEN cost_usd_micros IS NULL THEN 1 ELSE 0 END) AS unpriced_calls,
                        SUM(CASE WHEN usage_missing = 1 THEN 1 ELSE 0 END) AS usage_missing_calls,
                        SUM(total_tokens) AS total_tokens
                 FROM ai_usage_event
                 WHERE created_at >= ? AND created_at <= ?
                 GROUP BY COALESCE(NULLIF(cost_source, ''), 'unknown')`,
            )
            .all(fromIso, toIso) as Array<{
            cost_source: string
            calls: number
            cost_usd_micros: number | null
            unpriced_calls: number
            usage_missing_calls: number
            total_tokens: number
        }>
        return rows
    },

    /** D213 生命周期最小事实：只返回内部 id 与保存时间，不带 URL/标题 */
    analyticsBookmarksForLifecycle(this: Store, from = '', to = '9999'): Array<{ id: string; created_at: string; added_at: string }> {
        return this.db
            .prepare('SELECT id, created_at, added_at FROM bookmarks WHERE archived_into IS NULL AND created_at BETWEEN ? AND ?')
            .all(from, to) as unknown as Array<{ id: string; created_at: string; added_at: string }>
    },

    /** AI 用量按用途 + 成本来源聚合（成本报表；不暴露自定义模型名） */
    aiUsageByPurposeAndSource(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        purpose: string
        cost_source: string
        calls: number
        total_tokens: number
        cost_usd_micros: number | null
        unpriced_calls: number
        usage_missing_calls: number
    }> {
        return this.db
            .prepare(
                `SELECT purpose, COALESCE(NULLIF(cost_source, ''), 'unknown') AS cost_source,
                        COUNT(*) AS calls, SUM(total_tokens) AS total_tokens,
                        SUM(cost_usd_micros) AS cost_usd_micros,
                        SUM(CASE WHEN cost_usd_micros IS NULL THEN 1 ELSE 0 END) AS unpriced_calls,
                        SUM(CASE WHEN usage_missing = 1 THEN 1 ELSE 0 END) AS usage_missing_calls
                 FROM ai_usage_event
                 WHERE created_at >= ? AND created_at <= ?
                 GROUP BY purpose, COALESCE(NULLIF(cost_source, ''), 'unknown')`,
            )
            .all(fromIso, toIso) as unknown as Array<{
            purpose: string
            cost_source: string
            calls: number
            total_tokens: number
            cost_usd_micros: number | null
            unpriced_calls: number
            usage_missing_calls: number
        }>
    },

    // ---------- D213：AI 成本归因（任务/去重处理条数/结果统计） ----------
    registerAiTaskItems(
        this: Store,
        taskKey: string,
        items: Array<{ itemKey: string } | string>,
        purpose = 'organize',
        firstOrganize = false,
    ): void {
        if (!taskKey || items.length === 0) return
        const ins = this.db.prepare(
            `INSERT OR IGNORE INTO ai_task_item (task_key, item_key, purpose, first_organize, created_at)
             VALUES (?,?,?,?,?)`,
        )
        const ts = now()
        for (const raw of items) {
            const itemKey = typeof raw === 'string' ? raw : raw.itemKey
            if (!itemKey) continue
            ins.run(taskKey.slice(0, 120), String(itemKey).slice(0, 120), purpose, firstOrganize ? 1 : 0, ts)
        }
    },

    aiUsageCostFacts(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        month: string
        purpose: string
        cost_source: string
        kind: string
        outcome: string
        first_organize: number
        rows: number
        usage_calls: number
        unpriced_calls: number
        missing_usage_calls: number
        retry_attempts: number
        timeouts: number
        rejected: number
        errors: number
        cache_hits: number
        total_tokens: number
        cost_usd_micros: number | null
    }> {
        return this.db
            .prepare(
                `SELECT substr(created_at,1,7) AS month, purpose, COALESCE(NULLIF(cost_source,''),'unknown') AS cost_source, kind, outcome, first_organize,
                        COUNT(*) AS rows,
                        SUM(CASE WHEN kind IN ('chat','embeddings') THEN 1 ELSE 0 END) AS usage_calls,
                        SUM(CASE WHEN kind IN ('chat','embeddings') AND cost_usd_micros IS NULL THEN 1 ELSE 0 END) AS unpriced_calls,
                        SUM(CASE WHEN usage_missing = 1 THEN 1 ELSE 0 END) AS missing_usage_calls,
                        SUM(CASE WHEN attempt > 1 THEN 1 ELSE 0 END) AS retry_attempts,
                        SUM(CASE WHEN outcome = 'timeout' THEN 1 ELSE 0 END) AS timeouts,
                        SUM(CASE WHEN outcome = 'rejected' THEN 1 ELSE 0 END) AS rejected,
                        SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS errors,
                        SUM(CASE WHEN kind = 'cache_hit' OR outcome = 'cache_hit' THEN 1 ELSE 0 END) AS cache_hits,
                        SUM(total_tokens) AS total_tokens,
                        SUM(cost_usd_micros) AS cost_usd_micros
                 FROM ai_usage_event
                 WHERE created_at >= ? AND created_at <= ?
                 GROUP BY substr(created_at,1,7), purpose, COALESCE(NULLIF(cost_source,''),'unknown'), kind, outcome, first_organize`,
            )
            .all(fromIso, toIso) as unknown as Array<{
            month: string
            purpose: string
            cost_source: string
            kind: string
            outcome: string
            first_organize: number
            rows: number
            usage_calls: number
            unpriced_calls: number
            missing_usage_calls: number
            retry_attempts: number
            timeouts: number
            rejected: number
            errors: number
            cache_hits: number
            total_tokens: number
            cost_usd_micros: number | null
        }>
    },

    aiTaskItemStats(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        month: string
        purpose: string
        first_organize: number
        tasks: number
        items: number
    }> {
        return this.db
            .prepare(
                `SELECT substr(created_at,1,7) AS month, purpose, first_organize,
                        COUNT(DISTINCT task_key) AS tasks,
                        COUNT(DISTINCT task_key || ':' || item_key) AS items
                 FROM ai_task_item
                 WHERE created_at >= ? AND created_at <= ?
                 GROUP BY substr(created_at,1,7), purpose, first_organize`,
            )
            .all(fromIso, toIso) as unknown as Array<{
            month: string
            purpose: string
            first_organize: number
            tasks: number
            items: number
        }>
    },

    // ---------- D213：整理预览抽检最终评价（每任务条目一行，改评覆盖不重复计数） ----------
    upsertAnalyticsPreviewRating(
        this: Store,
        input: {
            taskId: string
            itemId: string
            verdict: 'agree' | 'disagree'
            source: string
            confidenceBand: string
        },
    ): void {
        this.db
            .prepare(
                `INSERT INTO analytics_preview_rating (task_id, item_id, verdict, source, confidence_band, updated_at)
                 VALUES (?,?,?,?,?,?)
                 ON CONFLICT(task_id, item_id) DO UPDATE SET
                   verdict = excluded.verdict, source = excluded.source,
                   confidence_band = excluded.confidence_band, updated_at = excluded.updated_at`,
            )
            .run(input.taskId, input.itemId, input.verdict, input.source.slice(0, 24), input.confidenceBand.slice(0, 24), now())
    },

    deleteAnalyticsPreviewRating(this: Store, taskId: string, itemId: string): void {
        this.db.prepare('DELETE FROM analytics_preview_rating WHERE task_id = ? AND item_id = ?').run(taskId, itemId)
    },

    listAnalyticsPreviewRatings(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        task_id: string
        item_id: string
        verdict: string
        source: string
        confidence_band: string
        updated_at: string
    }> {
        return this.db
            .prepare(
                `SELECT task_id, item_id, verdict, source, confidence_band, updated_at
                 FROM analytics_preview_rating
                 WHERE updated_at >= ? AND updated_at <= ?`,
            )
            .all(fromIso, toIso) as unknown as Array<{
            task_id: string
            item_id: string
            verdict: string
            source: string
            confidence_band: string
            updated_at: string
        }>
    },

    /** 抽检覆盖率分母按日：该范围内预览任务中可被评估（拟移动/拟转资料）的条目数 */
    analyticsPreviewPoolByDay(this: Store, fromIso: string, toIso: string): Array<{ day: string; count: number }> {
        return this.db
            .prepare(
                `SELECT substr(t.created_at,1,10) AS day, COUNT(*) AS count
                 FROM organize_task_item i
                 JOIN organize_task t ON t.id = i.task_id
                 WHERE t.preview = 1 AND t.created_at >= ? AND t.created_at <= ?
                   AND i.plan_decision IN ('move','convert')
                 GROUP BY substr(t.created_at,1,10)`,
            )
            .all(fromIso, toIso) as unknown as Array<{ day: string; count: number }>
    },

    // ---------- 整理版本事实（撤销率直接从版本表计算；逆向版本不算新增整理） ----------
    listOrganizeVersionsForAnalytics(
        this: Store,
        fromIso: string,
        toIso: string,
    ): Array<{
        id: string
        kind: string
        label: string | null
        created_at: string
        reverted: number
        reverts_version_id: string | null
        actions: string
        task_id: string | null
        revert_created_at: string | null
    }> {
        const rows = this.db
            .prepare(
                `SELECT v.id, v.kind, v.label, v.created_at, v.reverted, v.reverts_version_id, v.actions, v.task_id,
                        (SELECT MIN(u.created_at) FROM organize_version u WHERE u.reverts_version_id = v.id) AS revert_created_at
                 FROM organize_version v
                 WHERE v.created_at >= ? AND v.created_at <= ?
                 ORDER BY v.created_at ASC`,
            )
            .all(fromIso, toIso) as unknown as Array<{
            id: string
            kind: string
            label: string | null
            created_at: string
            reverted: number
            reverts_version_id: string | null
            actions: string
            task_id: string | null
            revert_created_at: string | null
        }>
        return rows
    },

    placementCount(this: Store): number {
        return Number((this.db.prepare('SELECT COUNT(*) AS c FROM analytics_placement').get() as { c: number }).c)
    },

    searchSessionCount(this: Store): number {
        return Number((this.db.prepare('SELECT COUNT(*) AS c FROM analytics_search_session').get() as { c: number }).c)
    },

    bookmarkOpenFactCount(this: Store): number {
        return Number((this.db.prepare('SELECT COUNT(*) AS c FROM analytics_bookmark_open').get() as { c: number }).c)
    },

    anonymousClickTotal(this: Store): number {
        const row = this.db.prepare('SELECT COALESCE(SUM(clicks), 0) AS c FROM analytics_anonymous_click').get() as {
            c: number
        }
        return Number(row.c)
    },

    // ---------- 日汇总（幂等重算；保留 13 个月；清除后重算不复活） ----------
    replaceAnalyticsRollup(
        this: Store,
        day: string,
        rows: Array<{ category: string; dimension?: string; numerator: number; denominator: number; sample: number }>,
    ): void {
        const db = this.db
        db.exec('BEGIN')
        try {
            db.prepare('DELETE FROM analytics_daily_rollup WHERE day = ?').run(day)
            const ins = db.prepare(
                `INSERT INTO analytics_daily_rollup (day, category, dimension, numerator, denominator, sample, updated_at)
                 VALUES (?,?,?,?,?,?,?)`,
            )
            const ts = now()
            for (const r of rows) {
                ins.run(
                    day,
                    r.category,
                    r.dimension ?? '{}',
                    Number.isFinite(r.numerator) ? r.numerator : 0,
                    Number.isFinite(r.denominator) ? r.denominator : 0,
                    Math.max(0, Math.trunc(r.sample)),
                    ts,
                )
            }
            db.exec('COMMIT')
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    },

    listAnalyticsRollups(this: Store, from?: string, to?: string, names?: string[]): AnalyticsRollupRow[] {
        const where: string[] = []
        const args: string[] = []
        if (names?.length) {
            where.push(`category='event' AND json_extract(dimension,'$.name') IN (${names.map(() => '?').join(',')})`)
            args.push(...names)
        }
        if (from) {
            where.push('day >= ?')
            args.push(from)
        }
        if (to) {
            where.push('day <= ?')
            args.push(to)
        }
        return this.db
            .prepare(
                `SELECT day, category, dimension, numerator, denominator, sample, updated_at
                 FROM analytics_daily_rollup ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY day ASC, category ASC`,
            )
            .all(...args) as unknown as AnalyticsRollupRow[]
    },

    // ---------- 保留裁剪（原始事件 90 天 / 关联键与搜索会话结算后清理 / 日汇总 13 个月） ----------
    pruneAnalytics(
        this: Store,
        nowIso = now(),
    ): {
        events: number
        placements: number
        searchSessions: number
        bookmarkOpens: number
        anonymousClicks: number
        rollups: number
    } {
        const tz = reportTimezone(this)
        const today = dateKeyInTz(nowIso, tz)
        const eventCutoff = dayBoundsIso(addDaysKey(today, 1 - ANALYTICS_RAW_RETENTION_DAYS), tz).start
        const month = new Date(today + 'T00:00:00Z')
        const date = month.getUTCDate()
        month.setUTCDate(1)
        month.setUTCMonth(month.getUTCMonth() - ANALYTICS_DAILY_RETENTION_MONTHS)
        month.setUTCDate(Math.min(date, new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate()))
        const dailyCutoff = month.toISOString().slice(0, 10)
        return this.inTransaction(() => {
            // 清理旧版日汇总里曾随 props 保留的关联标识；合并后维度冲突按计数合并。
            const old = this.db
                .prepare(
                    `SELECT day, dimension, sample FROM analytics_daily_rollup
            WHERE category='event' AND (json_type(dimension,'$.props.sessionId') IS NOT NULL
                OR json_type(dimension,'$.props.placementId') IS NOT NULL OR json_type(dimension,'$.props.importId') IS NOT NULL)`,
                )
                .all()
            for (const r of old) {
                const d = JSON.parse(String(r.dimension))
                delete d.props.sessionId
                delete d.props.placementId
                delete d.props.importId
                this.db
                    .prepare("DELETE FROM analytics_daily_rollup WHERE day=? AND category='event' AND dimension=?")
                    .run(r.day!, r.dimension!)
                this.db
                    .prepare(
                        `INSERT INTO analytics_daily_rollup(day,category,dimension,numerator,denominator,sample,updated_at)
                VALUES (?,'event',?,?,0,?,?) ON CONFLICT(day,category,dimension) DO UPDATE SET
                numerator=numerator+excluded.numerator,sample=sample+excluded.sample`,
                    )
                    .run(r.day!, JSON.stringify(d), r.sample!, r.sample!, nowIso)
            }
            const first = this.firstAnalyticsImport()
            if (first && 'achieved' in first && first.day && first.day < dailyCutoff) {
                // 不再保留日期，只标注曾经导入，防止再次进入新用户队列。
                this.setPref('analytics_first_day', { day: '', achieved: false })
            }
            if (first && 'at' in first && first.at < eventCutoff) {
                const achieved = this.listAnalyticsEvents({
                    name: 'result_viewed',
                    from: first.at,
                    to: new Date(Date.parse(first.at) + 60_000).toISOString(),
                }).some(e => matchesImport(first, e.occurred_at, JSON.parse(e.props)))
                this.setPref('analytics_first_day', { day: first.day, achieved })
            }
            // 按完整自然日替换，汇总与删除同事务。
            const days = new Set<string>()
            for (const r of this.db.prepare('SELECT occurred_at FROM analytics_event WHERE occurred_at < ?').iterate(eventCutoff))
                days.add(dateKeyInTz(String(r.occurred_at), tz))
            const remove = this.db.prepare("DELETE FROM analytics_daily_rollup WHERE day=? AND category='event'")
            const insert = this.db
                .prepare(`INSERT INTO analytics_daily_rollup (day,category,dimension,numerator,denominator,sample,updated_at)
            VALUES (?,'event',?,?,0,?,?)`)
            for (const day of days) {
                const bounds = dayBoundsIso(day, tz)
                remove.run(day)
                for (const r of eventDimensions(this.listAnalyticsEvents({ from: bounds.start, to: bounds.end })))
                    insert.run(day, r.dimension, r.sample, r.sample, nowIso)
            }
            this.db.prepare('DELETE FROM analytics_preview_rating WHERE updated_at < ?').run(eventCutoff)
            const count = (sql: string, ...args: string[]): number => Number(this.db.prepare(sql).run(...args).changes)
            return {
                events: count('DELETE FROM analytics_event WHERE occurred_at < ?', eventCutoff),
                placements: count(
                    `DELETE FROM analytics_placement
                 WHERE created_at < ?`,
                    eventCutoff,
                ),
                searchSessions: count('DELETE FROM analytics_search_session WHERE started_at < ?', eventCutoff),
                // 按日使用事实是 30/90 天回访的最小状态：保留 13 个月（与日汇总同档）
                bookmarkOpens: count('DELETE FROM analytics_bookmark_open WHERE open_date < ?', dailyCutoff),
                anonymousClicks: count('DELETE FROM analytics_anonymous_click WHERE day < ?', dailyCutoff),
                rollups: count('DELETE FROM analytics_daily_rollup WHERE day < ?', dailyCutoff),
            }
        })
    },

    // ---------- 清除本账号分析数据（含派生表；重算不复活） ----------
    clearAnalyticsData(this: Store): {
        events: number
        placements: number
        searchSessions: number
        bookmarkOpens: number
        anonymousClicks: number
        rollups: number
        failures: number
    } {
        const db = this.db
        const count = (table: string): number => Number((db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c)
        const before = {
            events: count('analytics_event'),
            placements: count('analytics_placement'),
            searchSessions: count('analytics_search_session'),
            bookmarkOpens: count('analytics_bookmark_open'),
            anonymousClicks: count('analytics_anonymous_click'),
            rollups: count('analytics_daily_rollup'),
            failures: count('analytics_failure_counter'),
        }
        db.exec('BEGIN')
        try {
            this.setAnalyticsConsent(this.getAnalyticsConsent().enabled)
            db.prepare("DELETE FROM prefs WHERE key='analytics_first_day'").run()
            for (const table of [
                'events',
                'analytics_preview_rating',
                'analytics_event',
                'analytics_placement',
                'analytics_search_session',
                'analytics_bookmark_open',
                'analytics_anonymous_click',
                'analytics_daily_rollup',
                'analytics_failure_counter',
            ]) {
                db.prepare(`DELETE FROM ${table}`).run()
            }
            db.exec('COMMIT')
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
        return before
    },

    // ---------- 同步积压（稳定性视图：待处理队列与最老积压时长） ----------
    browserOpsBacklog(this: Store): { pending: number; oldestCreatedAt: string | null } {
        const row = this.db
            .prepare(`SELECT COUNT(*) AS c, MIN(created_at) AS oldest FROM pending_browser_ops WHERE status = 'pending'`)
            .get() as { c: number; oldest: string | null }
        return { pending: Number(row.c), oldestCreatedAt: row.oldest ?? null }
    },

    analyticsDeviceCount(this: Store): number {
        return Number((this.db.prepare('SELECT COUNT(*) AS c FROM device').get() as { c: number }).c)
    },

    analyticsResourceFacts(this: Store): {
        bookmarks: number
        folders: number
        maxDepth: number
        snapshots: number
        snapshotBytes: number
    } {
        const b = this.db
            .prepare('SELECT COUNT(*) AS c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL')
            .get() as { c: number }
        const f = this.db.prepare('SELECT COUNT(*) AS c FROM folders').get() as { c: number }
        const s = this.db.prepare('SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS bytes FROM snapshot').get() as {
            c: number
            bytes: number
        }
        // 深度：沿 parent_id 向上追溯，目录数在个人库很小，逐条计算可控
        const folders = this.db.prepare('SELECT id, parent_id FROM folders').all() as Array<{
            id: string
            parent_id: string | null
        }>
        const parent = new Map(folders.map(x => [x.id, x.parent_id]))
        let maxDepth = 0
        for (const folder of folders) {
            let d = 1
            let cur = folder.parent_id
            let guard = 0
            while (cur && parent.has(cur) && guard++ < 64) {
                d++
                cur = parent.get(cur) ?? null
            }
            if (d > maxDepth) maxDepth = d
        }
        return {
            bookmarks: Number(b.c),
            folders: Number(f.c),
            maxDepth,
            snapshots: Number(s.c),
            snapshotBytes: Number(s.bytes),
        }
    },
}
