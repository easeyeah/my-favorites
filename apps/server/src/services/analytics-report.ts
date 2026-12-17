/**
 * D213 产品分析指标引擎与报表组装。
 *
 * - 指标口径集中在本文件；管理台/个人设置/兼容接口都调用同一份计算。
 * - 跨账号（实例管理员）报表：每组至少 10 个参与账号，稀疏分组合并，无法安全合并时抑制防差分。
 * - 个人视图（本人）不受跨账号阈值限制；数据按用户库隔离，禁止下钻到个人浏览轨迹。
 * - 未满观察期单列，不进入比率；分母为零显示暂无样本。
 */
import { setImmediate as yieldToRequests } from 'node:timers/promises'
import { eventDimensions, matchesImport } from '../db/store/analytics'
import {
    ANALYTICS_DAILY_RETENTION_MONTHS,
    ANALYTICS_DEFAULT_TIMEZONE,
    ANALYTICS_FEATURES,
    ANALYTICS_METRICS_VERSION,
    ANALYTICS_MIN_GROUP_ACCOUNTS,
    ANALYTICS_RAW_RETENTION_DAYS,
    ANALYTICS_TARGETS,
    ANALYTICS_VIEWS,
    countBucket,
    type AnalyticsFeature,
    type AnalyticsMetricCard,
    type AnalyticsReport,
    type AnalyticsReportCoverage,
    type AnalyticsReportFilters,
    type AnalyticsSeries,
    type AnalyticsSuppression,
    type AnalyticsTable,
    type AnalyticsTableRow,
    type AnalyticsView,
} from '@mf/shared'
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'
import { runAsUser } from '../db/tenancy'
import { CNY_PER_USD } from './ai-pricing'
import {
    addDaysKey,
    analyticsEnabled,
    dateKeyInTz,
    dayBoundsIso,
    dayDiff,
    dayRangeKeys,
    monthKeyOfDay,
    reportTimezone,
    weekStartKey,
} from './analytics'

export interface AnalyticsReportDeps {
    store: Store
    registry?: Registry
    dataDir?: string
}

export interface AnalyticsReportQuery {
    view: AnalyticsView
    scope: 'self' | 'instance'
    from: string
    to: string
    compare?: 'previous' | 'none'
    source?: string | null
    version?: string | null
    scale?: string | null
    deployment?: string | null
    /** 测试/可控时钟：观察截止时刻（ISO）；缺省=现在 */
    nowIso?: string
}

interface ParsedEvent {
    name: string
    occurredAt: string
    day: string
    surface: string
    appVersion: string
    props: Record<string, unknown>
}

interface BookmarkOpenFact {
    bookmark_id: string
    open_date: string
    first_opened_at: string
    last_opened_at: string
    opens: number
}

interface VersionFact {
    id: string
    kind: string
    label: string | null
    created_at: string
    reverted: number
    reverts_version_id: string | null
    actions: string
    task_id: string | null
    revert_created_at: string | null
}

interface AiUsageFact {
    purpose: string
    cost_source: string
    calls: number
    total_tokens: number
    cost_usd_micros: number | null
    unpriced_calls: number
    usage_missing_calls: number
}

interface CostInputFact {
    month: string
    category: string
    source: string
    amount_cny: number
    complete: number
}

interface RollupFact {
    day: string
    category: string
    dimension: string
    numerator: number
    denominator: number
    sample: number
}

export interface AiCostFact {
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
}

export interface AiTaskStat {
    month: string
    purpose: string
    first_organize: number
    tasks: number
    items: number
}

export interface PreviewRatingFact {
    task_id: string
    item_id: string
    verdict: string
    source: string
    confidence_band: string
    updated_at: string
}

export interface AccountData {
    consentAt?: string | null
    firstImport?: ReturnType<Store['firstAnalyticsImport']>
    userId: string
    consent: boolean
    events: ParsedEvent[]
    rollups: RollupFact[]
    placements: Array<{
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
    }>
    sessions: Array<{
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
    }>
    opens: BookmarkOpenFact[]
    versions: VersionFact[]
    aiUsage: AiUsageFact[]
    aiFacts?: AiCostFact[]
    aiTaskStats?: AiTaskStat[]
    previewRatings?: PreviewRatingFact[]
    previewPoolDays?: Array<{ day: string; count: number }>
    books: Array<{ id: string; created_at: string; added_at: string }>
    resource: { bookmarks: number; folders: number; maxDepth: number; snapshots: number; snapshotBytes: number }
    backlog: { pending: number; oldestCreatedAt: string | null }
    anonymous: Array<{ day: string; clicks: number }>
}

export interface RangeCtx {
    fromDay: string
    toDay: string
    asOfMs: number
    asOfDay: string
    tz: string
    filters: AnalyticsReportFilters
    scope: 'self' | 'instance'
    minAccounts: number
    deployment: string
}

interface InternalRow {
    key: string
    label: string
    numerator: number | null
    denominator: number | null
    sample: number
    note?: string
    accounts: Set<string>
}

interface MetricValue {
    id: string
    title: string
    numerator: number | null
    denominator: number | null
    sample: number
    accounts: Set<string>
    unit?: string
    target?: number
    missing?: string[]
    note?: string
    /** 显式无样本/观察中/覆盖不足 */
    statusOverride?: 'no_sample' | 'observing' | 'insufficient'
}

// ==================== 纯工具（导出便于指标单测） ====================

export function percentile(values: number[], p: number): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)))
    return sorted[rank - 1] ?? null
}

export function median(values: number[]): number | null {
    if (values.length === 0) return null
    const sorted = [...values].sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

/** Wilson 区间（明确评价抽检；展示赞同/评价/覆盖率与区间） */
export function wilsonInterval(success: number, total: number): { low: number; high: number } | null {
    if (total <= 0) return null
    const z = 1.96
    const p = success / total
    const denom = 1 + (z * z) / total
    const centre = p + (z * z) / (2 * total)
    const margin = z * Math.sqrt((p * (1 - p) + (z * z) / (4 * total)) / total)
    return {
        low: Math.max(0, (centre - margin) / denom),
        high: Math.min(1, (centre + margin) / denom),
    }
}

/** 小样本保护：把每个分组的参与账号集合按阈值过滤/合并/抑制 */
export function suppressRows(
    rows: InternalRow[],
    minAccounts: number,
    crossAccount: boolean,
): { rows: AnalyticsTableRow[]; suppressed: boolean; merged: boolean } {
    const nonEmpty = rows.filter(r => r.accounts.size > 0 || r.sample > 0)
    const emptyRows = rows.filter(r => r.accounts.size === 0 && r.sample === 0)
    const toRow = (r: InternalRow): AnalyticsTableRow => ({
        key: r.key,
        label: r.label,
        numerator: r.numerator,
        denominator: r.denominator,
        rate: r.numerator !== null && r.denominator !== null && r.denominator > 0 ? r.numerator / r.denominator : null,
        sample: r.sample,
        ...(!crossAccount && r.note ? { note: r.note } : {}),
    })
    if (!crossAccount) {
        return { rows: [...rows].map(toRow), suppressed: false, merged: false }
    }
    const visible = nonEmpty.filter(r => r.accounts.size >= minAccounts)
    const sparse = nonEmpty.filter(r => r.accounts.size > 0 && r.accounts.size < minAccounts)
    if (sparse.length === 0) {
        return { rows: [...visible, ...emptyRows].map(toRow), suppressed: false, merged: false }
    }
    const union = new Set<string>()
    for (const r of sparse) for (const a of r.accounts) union.add(a)
    if (union.size >= minAccounts) {
        const mergedRow: InternalRow = {
            key: 'other',
            label: '其他（合并稀疏分组）',
            numerator: sparse.reduce((s, r) => s + (r.numerator ?? 0), 0),
            denominator: sparse.reduce((s, r) => s + (r.denominator ?? 0), 0),
            sample: sparse.reduce((s, r) => s + r.sample, 0),
            accounts: union,
            note: `合并 ${sparse.length} 个不足 ${minAccounts} 账号的分组`,
        }
        return {
            rows: [...visible, mergedRow, ...emptyRows].map(toRow),
            suppressed: false,
            merged: true,
        }
    }
    // 无法安全合并：隐藏全部分组，防止用总数减去可见组还原小分组
    return { rows: emptyRows.map(toRow), suppressed: true, merged: false }
}

// ==================== 数据汇聚 ====================

function parseProps(raw: string): Record<string, unknown> {
    try {
        const v = JSON.parse(raw) as unknown
        return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
    } catch {
        return {}
    }
}

function gatherAccount(
    store: Store,
    userId: string,
    view: AnalyticsView,
    range: {
        scale?: string | null
        fromIso: string
        toIso: string
        fromDay: string
        toDay: string
        asOfDay: string
        tz: string
        monthFromDay: string
        monthToDay: string
    },
): AccountData {
    const empty: AccountData = {
        userId,
        consent: false,
        events: [],
        rollups: [],
        placements: [],
        sessions: [],
        opens: [],
        versions: [],
        aiUsage: [],
        books: [],
        resource: { bookmarks: 0, folders: 0, maxDepth: 0, snapshots: 0, snapshotBytes: 0 },
        backlog: { pending: 0, oldestCreatedAt: null },
        anonymous: [],
    }
    if (!analyticsEnabled(store)) return empty
    const resource =
        view === 'cost'
            ? store.analyticsResourceFacts()
            : range.scale
              ? { ...empty.resource, bookmarks: store.countBookmarks().total }
              : empty.resource
    if (range.scale && countBucket(resource.bookmarks) !== range.scale)
        return { ...empty, consent: true, consentAt: store.getAnalyticsConsent().updatedAt, resource }
    const overview = view === 'overview'
    const quality = overview || view === 'quality'
    const features = view === 'features'
    const cost = overview || view === 'cost'
    const reliability = overview || view === 'reliability'
    const cohorts = overview || features || view === 'first_use'
    const firstImport = cohorts ? store.firstAnalyticsImport() : undefined
    const names = [
        ...(cohorts ? ['import_completed', 'result_viewed'] : []),
        ...(view === 'first_use'
            ? ['install', 'onboarding_viewed', 'connection_result', 'import_started', 'organize_completed', 'first_open']
            : []),
        ...(features ? ['feature_used', 'snapshot_viewed', 'summary_viewed'] : []),
        ...(view === 'quality' ? ['folder_changed'] : []),
        ...(reliability ? ['sync_converged', 'daily_queue_snapshot'] : []),
        ...(view === 'reliability' ? ['operation_finished'] : []),
        ...(features || reliability ? ['bookmark_saved'] : []),
    ]
    const events: ParsedEvent[] = store.listAnalyticsEvents({ from: range.fromIso, to: range.toIso, names }).map(r => ({
        name: r.name,
        occurredAt: r.occurred_at,
        day: dateKeyInTz(r.occurred_at, range.tz),
        surface: r.surface,
        appVersion: r.app_version,
        props: parseProps(r.props),
    }))
    // 只读取当前视图消费的事件维度。
    const rollups: RollupFact[] = (names.length ? store.listAnalyticsRollups(range.fromDay, range.toDay, names) : []).map(r => ({
        day: r.day,
        category: r.category,
        dimension: r.dimension,
        numerator: r.numerator,
        denominator: r.denominator,
        sample: r.sample,
    }))
    const monthBounds = { from: range.monthFromDay + 'T00:00:00.000Z', to: range.monthToDay + 'T23:59:59.999Z' }
    const aiStart = monthBounds.from < range.fromIso ? monthBounds.from : range.fromIso
    const aiEnd = monthBounds.to > range.toIso ? monthBounds.to : range.toIso
    return {
        userId,
        consent: true,
        consentAt: store.getAnalyticsConsent().updatedAt,
        firstImport,
        events,
        rollups,
        placements:
            quality || features || view === 'first_use' ? store.listAnalyticsPlacements({ from: range.fromIso, to: range.toIso }) : [],
        sessions: overview || view === 'search' ? store.listAnalyticsSearchSessions({ from: range.fromIso, to: range.toIso }) : [],
        opens:
            cohorts || cost
                ? store.listAnalyticsBookmarkOpens({
                      daysOnly: !features,
                      from: features
                          ? addDaysKey(range.fromDay, -7)
                          : cost && range.monthFromDay < range.fromDay
                            ? range.monthFromDay
                            : range.fromDay,
                      to: range.toDay >= range.asOfDay ? range.toDay : range.asOfDay,
                  })
                : [],
        versions: quality ? (store.listOrganizeVersionsForAnalytics(range.fromIso, range.toIso) as VersionFact[]) : [],
        aiUsage: [],
        aiFacts: cost ? store.aiUsageCostFacts(aiStart, aiEnd) : [],
        aiTaskStats: cost ? store.aiTaskItemStats(aiStart, aiEnd) : [],
        previewRatings: view === 'quality' ? store.listAnalyticsPreviewRatings(range.fromIso, range.toIso) : [],
        previewPoolDays: view === 'quality' ? store.analyticsPreviewPoolByDay(range.fromIso, range.toIso) : [],
        books: features ? store.analyticsBookmarksForLifecycle(range.fromIso, range.toIso) : [],
        resource,
        backlog: reliability ? store.browserOpsBacklog() : empty.backlog,
        anonymous: overview || features ? store.listAnalyticsAnonymousClicks(range.fromDay, range.toDay) : [],
    }
}

function inDay(day: string, from: string, to: string): boolean {
    return day >= from && day <= to
}

/** 事件出现次数（当前保留窗口用原始事件；超出 90 天用日汇总，避免重复计数） */
function eventOccurrences(
    account: AccountData,
    name: string,
    ctx: RangeCtx,
    predicate?: (props: Record<string, unknown>) => boolean,
): Array<{ day: string; surface: string; appVersion: string; props: Record<string, unknown> }> {
    const out: Array<{ day: string; surface: string; appVersion: string; props: Record<string, unknown> }> = []
    // 原始事件仍在窗口内时以原始事件为准；某天原始明细已被裁剪时改用该天日汇总（避免重复计数/避免截断后丢失）
    const rawDaysWithName = new Set<string>()
    for (const e of account.events) {
        if (e.name !== name) continue
        rawDaysWithName.add(e.day)
        if (!inDay(e.day, ctx.fromDay, ctx.toDay)) continue
        if (ctx.filters.version && e.appVersion !== ctx.filters.version) continue
        if (predicate && !predicate(e.props)) continue
        out.push({ day: e.day, surface: e.surface, appVersion: e.appVersion, props: e.props })
    }
    for (const r of account.rollups) {
        if (r.category !== 'event') continue
        if (!inDay(r.day, ctx.fromDay, ctx.toDay)) continue
        if (rawDaysWithName.has(r.day)) continue
        let dim: { name?: string; surface?: string; appVersion?: string; props?: Record<string, unknown> }
        try {
            dim = JSON.parse(r.dimension) as typeof dim
        } catch {
            continue
        }
        if (dim.name !== name) continue
        if (ctx.filters.version && dim.appVersion !== ctx.filters.version) continue
        const props = dim.props ?? {}
        if (predicate && !predicate(props)) continue
        const count = Math.max(0, Math.round(r.sample || r.numerator || 0))
        for (let i = 0; i < count; i++) {
            out.push({ day: r.day, surface: dim.surface ?? 'unknown', appVersion: dim.appVersion ?? 'unknown', props })
        }
    }
    return out
}

// ==================== 指标计算 ====================

export interface MetricsBundle {
    contributors: Map<string, Set<string>>
    weekly: {
        weekStart: string
        numerator: number
        denominator: number
        accountsNum: Set<string>
        accountsDen: Set<string>
        anonymousClicks: number
        series: Array<{ week: string; numerator: number; denominator: number; accountsNum: Set<string>; accountsDen: Set<string> }>
    }
    firstUse: {
        importsOk: number
        accountsImportsOk: Set<string>
        within60Num: number
        within60Den: number
        accountsNum: Set<string>
        accountsDen: Set<string>
        observing: number
        noMoveNeeded: number
        durationsMs: number[]
        steps: Record<string, number>
    }
    retention: {
        numerator: number
        denominator: number
        accountsNum: Set<string>
        accountsDen: Set<string>
        observing: number
        day1Num: number
        day7Num: number
    }
    quality: {
        organizeCorrections7d: number
        organizeDen: number
        organizeAccounts: Set<string>
        organize24h: number
        truncated: number
        unknownSource: number
        sourceRows: InternalRow[]
        inboxCorrections7d: number
        inboxDen: number
        inboxAccounts: Set<string>
        versionsDen: number
        versionsReverted: number
        versionsAccounts: Set<string>
        inboxVersionsDen: number
        inboxVersionsReverted: number
        previewAgree: number
        previewTotal: number
        previewPool: number
        previewSourceRows: InternalRow[]
        folderEvents: Array<{ action: string; count: number }>
    }
    search: {
        ended: number
        opened: number
        accountsEnded: Set<string>
        accountsOpened: Set<string>
        hasResultsEnded: number
        hasResultsNoOpen: number
        zeroResult: number
        errors: number
        aborted: number
        elapsedMs: number[]
        rankRows: InternalRow[]
        entryRows: InternalRow[]
        changesAvg: number | null
        accountsElapsed: Set<string>
    }
    features: {
        featureRows: InternalRow[]
        retentionRows: Array<{
            key: string
            label: string
            usedNum: number
            usedDen: number
            unusedNum: number
            unusedDen: number
            usedAccounts: Set<string>
            unusedAccounts: Set<string>
        }>
        lifecycle: {
            saved: number
            savedAccounts: Set<string>
            imported: number
            importedAccounts: Set<string>
            snapshotsViewed: number
            snapshotsAccounts: Set<string>
            summariesViewed: number
            summariesAccounts: Set<string>
            reopen30Num: number
            reopen30Den: number
            reopenedAccounts: Set<string>
            unopened30Num: number
            reopened90Num: number
            reopen90Den: number
            dormantRevisits: number
            dormantAccounts: Set<string>
            firstReopenIntervalsMs: number[]
            beforeAfter: { placements: number; opensBefore: number; opensAfter: number }
        }
    }
    reliability: {
        opRows: InternalRow[]
        opSuccessNum: number
        opSuccessDen: number
        opAccounts: Set<string>
        apiDurations: number[]
        bookmarkSavedOk: number
        bookmarkSavedDen: number
        bookmarkAccounts: Set<string>
        syncOk: number
        syncDen: number
        syncAccounts: Set<string>
        syncDurations: number[]
        backlogPending: number
        backlogAccounts: Set<string>
        oldestBacklogMs: number | null
        queueSnapshots: number
    }
    cost: {
        month: string
        activeAccounts: Set<string>
        totalCny: number
        complete: boolean
        missingSources: string[]
        byCategory: Array<{ category: string; amountCny: number; sources: string[] }>
        byokCny: number | null
        byokCalls: number
        byokTokens: number
        officialCalls: number
        officialCostCny: number | null
        localCalls: number
        unknownCalls: number
        organizeCalls: number
        organizeCostCny: number | null
        organizePriced: number
        organizeUnpriced: number
        organizeProcessedItems: number
        organizeTasks: number
        organizePer1000: number | null
        aiCalls: number
        aiRetries: number
        aiTimeouts: number
        aiRejected: number
        aiErrors: number
        aiCacheHits: number
        aiMissingUsage: number
        aiUnpriced: number
        aiProcessedItems: number
        aiTasks: number
        firstOrganize: {
            tasks: number
            items: number
            calls: number
            retries: number
            timeouts: number
            rejected: number
            cacheHits: number
            missingUsage: number
            costCny: number | null
            per1000: number | null
        }
        dailyIncremental: {
            tasks: number
            items: number
            calls: number
            retries: number
            timeouts: number
            rejected: number
            cacheHits: number
            missingUsage: number
            costCny: number | null
            per1000: number | null
        }
        aiBreakdown: Array<{
            costSource: string
            purpose: string
            calls: number
            tokens: number
            costCny: number | null
            processedItems: number
            tasks: number
            retries: number
            timeouts: number
            rejected: number
            cacheHits: number
            missingUsage: number
        }>
        resources: { bookmarks: number; folders: number; maxDepth: number; snapshots: number; snapshotBytes: number }
        accountsCount: number
    }
}

function accountAllowed(a: AccountData, ctx: RangeCtx): boolean {
    if (!a.consent) return false
    if (ctx.filters.deployment && ctx.filters.deployment !== ctx.deployment) return false
    if (ctx.filters.scale && countBucket(a.resource.bookmarks) !== ctx.filters.scale) return false
    return true
}

export function computeMetrics(accounts: AccountData[], ctx: RangeCtx): MetricsBundle {
    const active = accounts.filter(a => accountAllowed(a, ctx))
    const scopeAccounts = new Set(active.map(a => a.userId))
    const contributors = new Map<string, Set<string>>()
    function contribute(key: string, account: AccountData) {
        const users = contributors.get(key) ?? new Set<string>()
        users.add(account.userId)
        contributors.set(key, users)
    }
    const cross = ctx.scope === 'instance'

    // ---------- 周活跃书签使用 ----------
    const weekOfTo = weekStartKey(ctx.toDay)
    const weekStartDay = weekOfTo
    const weeks = new Map<string, { num: Set<string>; den: Set<string> }>()
    const weekStart = weekStartDay

    const weeklyNum = new Set<string>()
    const weeklyDen = new Set<string>()
    let anonymousClicks = 0
    for (const a of active) {
        const daysByWeek = new Map<string, Set<string>>()
        for (const o of a.opens) {
            if (!inDay(o.open_date, ctx.fromDay, ctx.toDay)) continue
            const wk = weekStartKey(o.open_date)
            const set = daysByWeek.get(wk) ?? new Set<string>()
            set.add(o.open_date)
            daysByWeek.set(wk, set)
        }
        for (const [wk, days] of daysByWeek) {
            const entry = weeks.get(wk) ?? { num: new Set<string>(), den: new Set<string>() }
            entry.den.add(a.userId)
            if (days.size >= 3) entry.num.add(a.userId)
            weeks.set(wk, entry)
        }
        const weekDays = daysByWeek.get(weekStart)?.size ?? 0
        if (weekDays) weeklyDen.add(a.userId)
        if (weekDays >= 3) weeklyNum.add(a.userId)
        anonymousClicks += a.anonymous.filter(x => inDay(x.day, ctx.fromDay, ctx.toDay)).reduce((s, x) => s + x.clicks, 0)
    }
    const seriesWeeks = [...new Set(dayRangeKeys(ctx.fromDay, ctx.toDay).map(d => weekStartKey(d)))].sort()

    // ---------- 首次体验 / 导入 / 整理 ----------
    // 只认账号第一次有效导入，日期/版本筛选不能重新定义首次。
    const cohort = new Map<string, { day: string; at: string; achieved: boolean; duration?: number }>()
    for (const a of active) {
        const raw = a.events.find(e => e.name === 'import_completed' && e.props.ok === true && e.props.imported !== '0')
        const first =
            a.firstImport ??
            (raw ? { day: raw.day, at: raw.occurredAt, importId: raw.props.importId as string | undefined } : undefined)
        if (!first || !inDay(first.day, ctx.fromDay, ctx.toDay)) continue
        if ('achieved' in first) {
            if (!ctx.filters.version || eventOccurrences(a, 'import_completed', ctx).some(e => e.day === first.day))
                cohort.set(a.userId, { ...first, at: dayBoundsIso(first.day, ctx.tz).start })
            continue
        }
        if (!raw || (ctx.filters.version && raw.appVersion !== ctx.filters.version)) continue
        const achieved = a.events.some(e => e.name === 'result_viewed' && matchesImport(first, e.occurredAt, e.props))
        cohort.set(a.userId, { day: first.day, at: first.at, achieved, duration: raw.props.durationMs as number | undefined })
    }
    const stepCounts: Record<string, number> = {}
    for (const n of [
        'install',
        'onboarding_viewed',
        'connection_result',
        'import_started',
        'import_completed',
        'organize_completed',
        'result_viewed',
        'first_open',
    ]) {
        stepCounts[n] = 0
        for (const a of active) {
            const hits = eventOccurrences(a, n, ctx)
            if (hits.length) contribute('step:' + n, a)
            stepCounts[n] += hits.length
        }
    }
    const within60Num = new Set<string>()
    const within60Den = new Set<string>()
    let observingFirst = 0
    let noMoveNeeded = 0
    const importDurations: number[] = []
    for (const a of active) {
        const first = cohort.get(a.userId)
        if (!first) continue
        const firstMs = Date.parse(first.at)
        if (ctx.asOfMs - firstMs < 60_000) {
            observingFirst++
            continue
        }
        within60Den.add(a.userId)
        if (typeof first.duration === 'number') importDurations.push(first.duration)
        if (first.achieved) within60Num.add(a.userId)
        const moves = a.placements.filter(p => dateKeyInTz(p.created_at, ctx.tz) === first.day)
        if (moves.length === 0) noMoveNeeded++
    }

    // ---------- 第四周留存 ----------
    const retentionNum = new Set<string>()
    const retentionDen = new Set<string>()
    let retentionObserving = 0
    let day1Num = 0
    let day7Num = 0
    for (const a of active) {
        const first = cohort.get(a.userId)
        if (!first) continue
        const day0 = first.day
        if (!inDay(day0, ctx.fromDay, ctx.toDay)) continue
        const day27 = addDaysKey(day0, 27)
        if (ctx.asOfDay <= day27) {
            retentionObserving++
            continue
        }
        retentionDen.add(a.userId)
        const openDays = new Set(a.opens.map(o => o.open_date))
        let hit = false
        for (let d = 21; d <= 27; d++) {
            if (openDays.has(addDaysKey(day0, d))) hit = true
        }
        if (hit) retentionNum.add(a.userId)
        if (openDays.has(addDaysKey(day0, 1))) day1Num++
        if (openDays.has(addDaysKey(day0, 7))) day7Num++
    }

    // ---------- 整理质量：落位纠正率 ----------
    const organizeCorrections = new Set<string>()
    const organizeDen = new Set<string>()
    const inboxCorrections = new Set<string>()
    const inboxDen = new Set<string>()
    let organize24h = 0
    let truncated = 0
    let unknownSource = 0
    const sourceBuckets = new Map<string, { num: number; den: number; sample: number; accounts: Set<string> }>()
    for (const a of active) {
        for (const p of a.placements) {
            const createdDay = dateKeyInTz(p.created_at, ctx.tz)
            if (!inDay(createdDay, ctx.fromDay, ctx.toDay)) continue
            if (ctx.filters.source && p.source !== ctx.filters.source) continue
            if (p.truncated_at) {
                truncated++
                continue
            }
            if (p.source === 'unknown') {
                unknownSource++
                continue
            }
            const mature = ctx.asOfMs - Date.parse(p.created_at) >= 7 * 86_400_000
            if (!mature) continue
            const correctedAt = p.corrected_at ? Date.parse(p.corrected_at) : null
            const corrected7 = correctedAt !== null && correctedAt - Date.parse(p.created_at) <= 7 * 86_400_000
            const corrected24 = correctedAt !== null && correctedAt - Date.parse(p.created_at) <= 86_400_000
            const key = a.userId
            if (p.task_kind === 'inbox') {
                inboxDen.add(key)
                if (corrected7) inboxCorrections.add(key)
            } else {
                organizeDen.add(key)
                if (corrected7) organizeCorrections.add(key)
                if (corrected24) organize24h++
            }
            const b = sourceBuckets.get(p.source) ?? { num: 0, den: 0, sample: 0, accounts: new Set<string>() }
            b.den++
            b.accounts.add(a.userId)
            if (corrected7) b.num++
            b.sample++
            sourceBuckets.set(p.source, b)
        }
    }
    const sourceRows: InternalRow[] = [...sourceBuckets.entries()].map(([source, b]) => ({
        key: source,
        label: source,
        numerator: b.num,
        denominator: b.den,
        sample: b.sample,
        accounts: b.accounts,
    }))

    // ---------- 整理版本撤销率 ----------
    const versionsDen = new Set<string>()
    const versionsReverted = new Set<string>()
    const inboxVersionsDen = new Set<string>()
    const inboxVersionsReverted = new Set<string>()
    let previewAgree = 0
    let previewTotal = 0
    let previewPool = 0
    const previewSourceBuckets = new Map<string, { num: number; den: number; accounts: Set<string> }>()
    const folderEvents = new Map<string, number>()
    for (const a of active) {
        for (const v of a.versions) {
            const createdDay = dateKeyInTz(v.created_at, ctx.tz)
            if (!inDay(createdDay, ctx.fromDay, ctx.toDay)) continue
            if (v.kind === 'undo' || v.reverts_version_id) continue
            if (!v.actions || v.actions === '[]') continue
            let actions: Array<{ meta?: string; reasonSource?: string }> = []
            try {
                actions = JSON.parse(v.actions) as Array<{ meta?: string }>
            } catch {
                actions = []
            }
            const hasActual = actions.some(x => x && typeof x === 'object' && (x as { type?: string }).type !== 'createFolder')
            if (!hasActual) continue
            const inbox = actions.some(x => typeof x.meta === 'string' && x.meta.startsWith('inbox_'))
            if (v.label === 'material_convert') continue
            const mature = ctx.asOfMs - Date.parse(v.created_at) >= 7 * 86_400_000
            if (!mature) continue
            const revertAt = v.revert_created_at ? Date.parse(v.revert_created_at) : null
            const reverted7 = v.reverted === 1 && (revertAt === null || revertAt - Date.parse(v.created_at) <= 7 * 86_400_000)
            if (inbox) {
                contribute('inbox_revert_7d', a)
                inboxVersionsDen.add(a.userId)
                if (reverted7) inboxVersionsReverted.add(a.userId)
            } else {
                versionsDen.add(a.userId)
                if (reverted7) versionsReverted.add(a.userId)
            }
        }
        for (const r of a.previewRatings ?? []) {
            const day = dateKeyInTz(r.updated_at, ctx.tz)
            if (!inDay(day, ctx.fromDay, ctx.toDay)) continue
            contribute('preview_rating', a)
            previewTotal++
            if (r.verdict === 'agree') previewAgree++
            const row = previewSourceBuckets.get(r.source) ?? { num: 0, den: 0, accounts: new Set<string>() }
            row.den++
            if (r.verdict === 'agree') row.num++
            row.accounts.add(a.userId)
            previewSourceBuckets.set(r.source, row)
        }
        for (const p of a.previewPoolDays ?? []) {
            if (inDay(p.day, ctx.fromDay, ctx.toDay)) previewPool += p.count
        }
        for (const e of eventOccurrences(a, 'folder_changed', ctx)) {
            const action = String(e.props.action ?? 'unknown')
            contribute('folder:' + action, a)
            folderEvents.set(action, (folderEvents.get(action) ?? 0) + 1)
        }
    }
    // 纠正率卡片的账户集合同口径（分母账户）
    const orgAccounts = new Set(organizeDen)
    const inboxAccounts = new Set(inboxDen)
    // 注：上面用 Set 按账号去重会造成 numerator/denominator 计数与账号数混用；
    // 纠正指标按「落位数」计，不按账号数计，参与账号集合仅用于小样本保护。
    let orgCorrCount = 0
    let orgDenCount = 0
    let inboxCorrCount = 0
    let inboxDenCount = 0
    for (const a of active) {
        for (const p of a.placements) {
            const createdDay = dateKeyInTz(p.created_at, ctx.tz)
            if (!inDay(createdDay, ctx.fromDay, ctx.toDay)) continue
            if (ctx.filters.source && p.source !== ctx.filters.source) continue
            if (p.truncated_at || p.source === 'unknown') continue
            if (ctx.asOfMs - Date.parse(p.created_at) < 7 * 86_400_000) continue
            const correctedAt = p.corrected_at ? Date.parse(p.corrected_at) : null
            const corrected7 = correctedAt !== null && correctedAt - Date.parse(p.created_at) <= 7 * 86_400_000
            if (p.task_kind === 'inbox') {
                inboxDenCount++
                if (corrected7) inboxCorrCount++
            } else {
                orgDenCount++
                if (corrected7) orgCorrCount++
            }
        }
    }
    let versionsCount = 0
    let versionsRevertedCount = 0
    let inboxVersionsCount = 0
    let inboxVersionsRevertedCount = 0
    for (const a of active) {
        for (const v of a.versions) {
            const createdDay = dateKeyInTz(v.created_at, ctx.tz)
            if (!inDay(createdDay, ctx.fromDay, ctx.toDay)) continue
            if (v.kind === 'undo' || v.reverts_version_id) continue
            if (!v.actions || v.actions === '[]') continue
            let actions: Array<{ meta?: string; type?: string }> = []
            try {
                actions = JSON.parse(v.actions) as Array<{ meta?: string; type?: string }>
            } catch {
                actions = []
            }
            if (!actions.some(x => x && x.type !== 'createFolder')) continue
            if (v.label === 'material_convert') continue
            const inbox = actions.some(x => typeof x.meta === 'string' && x.meta.startsWith('inbox_'))
            if (ctx.asOfMs - Date.parse(v.created_at) < 7 * 86_400_000) continue
            const revertAt = v.revert_created_at ? Date.parse(v.revert_created_at) : null
            const reverted7 = v.reverted === 1 && (revertAt === null || revertAt - Date.parse(v.created_at) <= 7 * 86_400_000)
            if (inbox) {
                inboxVersionsCount++
                if (reverted7) inboxVersionsRevertedCount++
            } else {
                versionsCount++
                if (reverted7) versionsRevertedCount++
            }
        }
    }

    // ---------- 搜索 ----------
    const searchEnded = new Set<string>()
    const searchOpened = new Set<string>()
    const searchAccounts = new Set<string>()
    const searchOpenedAccounts = new Set<string>()
    let hasResultsEnded = 0
    let hasResultsNoOpen = 0
    let zeroResult = 0
    let errors = 0
    let aborted = 0
    const elapsedMs: number[] = []
    const rankBuckets = new Map<string, { count: number; accounts: Set<string> }>()
    const entryBuckets = new Map<string, { count: number; accounts: Set<string> }>()
    let changesSum = 0
    let changesN = 0
    const elapsedAccounts = new Set<string>()
    for (const a of active) {
        for (const s of a.sessions) {
            const startedDay = dateKeyInTz(s.started_at, ctx.tz)
            if (!inDay(startedDay, ctx.fromDay, ctx.toDay)) continue
            if (!s.ended_at) continue
            searchEnded.add(s.session_id)
            searchAccounts.add(a.userId)
            const opened = s.opened_at !== null
            if (opened) {
                searchOpened.add(s.session_id)
                searchOpenedAccounts.add(a.userId)
                if (typeof s.elapsed_ms === 'number') {
                    elapsedMs.push(s.elapsed_ms)
                    elapsedAccounts.add(a.userId)
                }
                const rb = s.first_open_rank_bucket ?? 'unknown'
                const cur = rankBuckets.get(rb) ?? { count: 0, accounts: new Set<string>() }
                cur.count++
                cur.accounts.add(a.userId)
                rankBuckets.set(rb, cur)
            }
            const hasResults = s.result_count_bucket !== '0'
            if (hasResults) {
                contribute('search_no_open', a)
                hasResultsEnded++
                if (!opened && s.outcome !== 'error' && s.outcome !== 'aborted') hasResultsNoOpen++
            } else if (!opened) zeroResult++
            if (s.outcome === 'error') errors++
            if (s.outcome === 'aborted') aborted++
            const eb = entryBuckets.get(s.entry) ?? { count: 0, accounts: new Set<string>() }
            eb.count++
            eb.accounts.add(a.userId)
            entryBuckets.set(s.entry, eb)
            changesSum += s.query_changes
            changesN++
        }
    }
    const rankRows: InternalRow[] = [...rankBuckets.entries()].map(([k, v]) => ({
        key: k,
        label: `首次打开排名 ${k}`,
        numerator: v.count,
        denominator: null,
        sample: v.count,
        accounts: v.accounts,
    }))
    const entryRows: InternalRow[] = [...entryBuckets.entries()].map(([k, v]) => ({
        key: k,
        label: k,
        numerator: v.count,
        denominator: null,
        sample: v.count,
        accounts: v.accounts,
    }))

    // ---------- 功能采用 / 生命周期 ----------
    const featureMap = new Map<
        AnalyticsFeature,
        { accounts: Set<string>; uses: number; days: Set<string>; accountsWith2Days: Set<string>; auto: number; manual: number }
    >()
    for (const feature of ANALYTICS_FEATURES) {
        featureMap.set(feature, { accounts: new Set(), uses: 0, days: new Set(), accountsWith2Days: new Set(), auto: 0, manual: 0 })
    }
    const lifecycle = {
        saved: 0,
        savedAccounts: new Set<string>(),
        imported: 0,
        importedAccounts: new Set<string>(),
        snapshotsViewed: 0,
        snapshotsAccounts: new Set<string>(),
        summariesViewed: 0,
        summariesAccounts: new Set<string>(),
        reopen30Num: 0,
        reopen30Den: 0,
        reopenedAccounts: new Set<string>(),
        unopened30Num: 0,
        reopened90Num: 0,
        reopen90Den: 0,
        dormantRevisits: 0,
        dormantAccounts: new Set<string>(),
        firstReopenIntervalsMs: [] as number[],
        beforeAfter: { placements: 0, opensBefore: 0, opensAfter: 0 },
    }
    const featureDaysByAccount = new Map<string, Map<string, Set<string>>>()
    for (const a of active) {
        for (const e of eventOccurrences(a, 'feature_used', ctx)) {
            const f = e.props.feature as AnalyticsFeature
            if (!featureMap.has(f)) continue
            const rec = featureMap.get(f)!
            rec.accounts.add(a.userId)
            rec.uses++
            rec.days.add(`${a.userId}:${e.day}`)
            if (e.props.trigger === 'auto') rec.auto++
            else if (e.props.trigger === 'manual') rec.manual++
            const daysByF = featureDaysByAccount.get(a.userId) ?? new Map<string, Set<string>>()
            const set = daysByF.get(f) ?? new Set<string>()
            set.add(e.day)
            daysByF.set(f, set)
            featureDaysByAccount.set(a.userId, daysByF)
        }
        for (const e of eventOccurrences(a, 'bookmark_saved', ctx, p => p.persisted === true && p.duplicate !== true)) {
            lifecycle.saved++
            lifecycle.savedAccounts.add(a.userId)
        }
        for (const e of eventOccurrences(a, 'import_completed', ctx, p => p.ok === true && p.imported !== '0')) {
            lifecycle.imported++
            lifecycle.importedAccounts.add(a.userId)
        }
        for (const e of eventOccurrences(a, 'snapshot_viewed', ctx)) {
            lifecycle.snapshotsViewed++
            lifecycle.snapshotsAccounts.add(a.userId)
        }
        for (const e of eventOccurrences(a, 'summary_viewed', ctx, p => p.expanded === true)) {
            lifecycle.summariesViewed++
            lifecycle.summariesAccounts.add(a.userId)
        }
        // 生命周期：按书签保存时间与打开事实
        const opensByBookmark = new Map<string, BookmarkOpenFact[]>()
        for (const o of a.opens) {
            const arr = opensByBookmark.get(o.bookmark_id) ?? []
            arr.push(o)
            opensByBookmark.set(o.bookmark_id, arr)
        }
        for (const b of a.books) {
            const createdMs = Date.parse(b.created_at)
            if (!Number.isFinite(createdMs)) continue
            const createdDay = dateKeyInTz(b.created_at, ctx.tz)
            if (!inDay(createdDay, ctx.fromDay, ctx.toDay)) continue
            const opens = (opensByBookmark.get(b.id) ?? []).slice().sort((x, y) => x.open_date.localeCompare(y.open_date))
            if (ctx.asOfMs - createdMs >= 30 * 86_400_000) {
                contribute('reopen30', a)
                lifecycle.reopen30Den++
                const hit = opens.some(o => o.open_date >= createdDay && o.open_date <= addDaysKey(createdDay, 30))
                if (hit) {
                    lifecycle.reopen30Num++
                    lifecycle.reopenedAccounts.add(a.userId)
                } else lifecycle.unopened30Num++
            }
            if (ctx.asOfMs - createdMs >= 90 * 86_400_000) {
                contribute('reopen90', a)
                lifecycle.reopen90Den++
                if (opens.some(o => o.open_date >= createdDay && o.open_date <= addDaysKey(createdDay, 90))) {
                    lifecycle.reopened90Num++
                    lifecycle.reopenedAccounts.add(a.userId)
                }
            }
            if (opens.length > 0) {
                const firstOpen = Date.parse(opens[0]!.first_opened_at)
                if (Number.isFinite(firstOpen) && firstOpen >= createdMs) {
                    contribute('reopen_interval', a)
                    lifecycle.firstReopenIntervalsMs.push(firstOpen - createdMs)
                }
                for (let i = 1; i < opens.length; i++) {
                    const gap = dayDiff(opens[i - 1]!.open_date, opens[i]!.open_date)
                    if (gap > 30) {
                        lifecycle.dormantRevisits++
                        lifecycle.dormantAccounts.add(a.userId)
                    }
                }
            }
        }
        // 整理前后 7 天打开对比（仅成熟落位）
        for (const p of a.placements) {
            if (ctx.asOfMs - Date.parse(p.created_at) < 14 * 86_400_000) continue
            const pDay = dateKeyInTz(p.created_at, ctx.tz)
            if (!inDay(pDay, ctx.fromDay, ctx.toDay)) continue
            contribute('before_after', a)
            lifecycle.beforeAfter.placements++
            const opens = opensByBookmark.get(p.bookmark_id) ?? []
            for (const o of opens) {
                if (o.open_date >= addDaysKey(pDay, -7) && o.open_date < pDay) lifecycle.beforeAfter.opensBefore += o.opens
                if (o.open_date >= pDay && o.open_date <= addDaysKey(pDay, 6)) lifecycle.beforeAfter.opensAfter += o.opens
            }
        }
    }
    const featureRows: InternalRow[] = []
    for (const [feature, rec] of featureMap) {
        const days = new Set<string>()
        for (const [uid, byF] of featureDaysByAccount) {
            const set = byF.get(feature)
            if (!set) continue
            for (const d of set) days.add(`${uid}:${d}`)
            if (set.size >= 2) rec.accountsWith2Days.add(uid)
        }
        if (rec.uses === 0 && !cross) {
            // 个人视图也展示零使用行，便于阅读
        }
        featureRows.push({
            key: feature,
            label: feature,
            numerator: rec.uses,
            denominator: null,
            sample: rec.accounts.size,
            note: `使用人数 ${rec.accounts.size} · 重复使用天数账号 ${rec.accountsWith2Days.size} · 自动 ${rec.auto} / 手动 ${rec.manual}`,
            accounts: rec.accounts,
        })
    }

    // 特征留存：首周使用 vs 未使用 → 第四周活跃
    const retentionFeatureRows: MetricsBundle['features']['retentionRows'] = []
    for (const feature of ANALYTICS_FEATURES) {
        const usedNum = new Set<string>()
        const usedDen = new Set<string>()
        const unusedNum = new Set<string>()
        const unusedDen = new Set<string>()
        for (const a of active) {
            const day0 = cohort.get(a.userId)?.day
            if (!day0) continue
            if (ctx.asOfDay <= addDaysKey(day0, 27)) continue
            const usedInFirstWeek =
                (featureDaysByAccount.get(a.userId)?.get(feature) ?? new Set<string>()) &&
                [...(featureDaysByAccount.get(a.userId)?.get(feature) ?? new Set<string>())].some(
                    d => d >= day0 && d <= addDaysKey(day0, 6),
                )
            const week4Active = a.opens.some(o => o.open_date >= addDaysKey(day0, 21) && o.open_date <= addDaysKey(day0, 27))
            if (usedInFirstWeek) {
                usedDen.add(a.userId)
                if (week4Active) usedNum.add(a.userId)
            } else {
                unusedDen.add(a.userId)
                if (week4Active) unusedNum.add(a.userId)
            }
        }
        retentionFeatureRows.push({
            key: feature,
            label: feature,
            usedNum: usedNum.size,
            usedDen: usedDen.size,
            unusedNum: unusedNum.size,
            unusedDen: unusedDen.size,
            usedAccounts: usedDen,
            unusedAccounts: unusedDen,
        })
    }

    // ---------- 稳定性 ----------
    const opRowsMap = new Map<string, { num: number; den: number; accounts: Set<string>; durations: number[] }>()
    let opSuccessNum = 0
    let opSuccessDen = 0
    const opAccounts = new Set<string>()
    const apiDurations: number[] = []
    for (const a of active) {
        for (const e of eventOccurrences(a, 'operation_finished', ctx)) {
            const kind = String(e.props.kind ?? 'api')
            const ok = e.props.ok === true
            const duration = typeof e.props.durationMs === 'number' ? e.props.durationMs : 0
            const route = typeof e.props.routeTemplate === 'string' ? e.props.routeTemplate : null
            const key = kind === 'api' && route ? `api:${route}` : kind
            const rec = opRowsMap.get(key) ?? { num: 0, den: 0, accounts: new Set<string>(), durations: [] }
            rec.den++
            if (ok) rec.num++
            rec.accounts.add(a.userId)
            rec.durations.push(duration)
            opRowsMap.set(key, rec)
            opSuccessDen++
            if (ok) opSuccessNum++
            opAccounts.add(a.userId)
            if (kind === 'api' && route) {
                contribute('api_latency', a)
                apiDurations.push(duration)
            }
        }
    }
    const opRows: InternalRow[] = [...opRowsMap.entries()].map(([key, rec]) => ({
        key,
        label: key,
        numerator: rec.num,
        denominator: rec.den,
        sample: rec.den,
        note: `P50 ${percentile(rec.durations, 50) ?? '-'}ms · P95 ${percentile(rec.durations, 95) ?? '-'}ms · P99 ${percentile(rec.durations, 99) ?? '-'}ms`,
        accounts: rec.accounts,
    }))

    let bookmarkSavedOk = 0
    let bookmarkSavedDen = 0
    const bookmarkAccounts = new Set<string>()
    let syncOk = 0
    let syncDen = 0
    const syncAccounts = new Set<string>()
    const syncDurations: number[] = []
    let todo = { pending: 0, accounts: new Set<string>(), oldestMs: 0 as number | null, snapshots: 0 }
    for (const a of active) {
        for (const e of eventOccurrences(a, 'bookmark_saved', ctx)) {
            if (typeof e.props.persisted !== 'boolean') continue
            bookmarkSavedDen++
            if (e.props.persisted) bookmarkSavedOk++
            bookmarkAccounts.add(a.userId)
        }
        for (const e of eventOccurrences(a, 'sync_converged', ctx)) {
            if (typeof e.props.ok !== 'boolean') continue
            syncDen++
            if (e.props.ok) syncOk++
            syncAccounts.add(a.userId)
            if (typeof e.props.durationMs === 'number') syncDurations.push(e.props.durationMs)
        }
        for (const e of eventOccurrences(a, 'daily_queue_snapshot', ctx)) {
            todo.snapshots++
        }
        if (a.backlog.pending > 0) {
            todo.pending += a.backlog.pending
            todo.accounts.add(a.userId)
            const age = a.backlog.oldestCreatedAt ? Math.max(0, ctx.asOfMs - Date.parse(a.backlog.oldestCreatedAt)) : 0
            if (todo.oldestMs === null || age > todo.oldestMs) todo.oldestMs = age
        }
    }

    // ---------- 成本与容量（D213：AI 成本按任务/去重处理条数，含重试/超时/拒绝/缓存/缺失与首次整理分列） ----------
    const month = monthKeyOfDay(ctx.toDay)
    const activeAccounts = new Set<string>()
    for (const a of active) {
        if (a.opens.some(o => o.open_date.startsWith(month))) activeAccounts.add(a.userId)
    }
    let officialCalls = 0
    let officialCostUsdMicros = 0
    let officialPriced = 0
    let officialUnpriced = 0
    let byokCalls = 0
    let byokTokens = 0
    let byokCostUsdMicros = 0
    let localCalls = 0
    let unknownCalls = 0
    let organizeCalls = 0
    let organizePriced = 0
    let organizeUnpriced = 0
    let organizeCostUsdMicros = 0
    let organizeProcessedItems = 0
    let organizeTasks = 0
    let aiCalls = 0
    let aiRetries = 0
    let aiTimeouts = 0
    let aiRejected = 0
    let aiErrors = 0
    let aiCacheHits = 0
    let aiMissingUsage = 0
    let aiUnpriced = 0
    let aiProcessedItems = 0
    let aiTasks = 0
    const split = {
        first: { tasks: 0, items: 0, calls: 0, retries: 0, timeouts: 0, rejected: 0, cacheHits: 0, missingUsage: 0, costUsdMicros: 0 },
        daily: { tasks: 0, items: 0, calls: 0, retries: 0, timeouts: 0, rejected: 0, cacheHits: 0, missingUsage: 0, costUsdMicros: 0 },
    }
    const aiBreakdownMap = new Map<
        string,
        {
            costSource: string
            purpose: string
            calls: number
            tokens: number
            costUsdMicros: number
            unpriced: number
            processedItems: number
            tasks: number
            retries: number
            timeouts: number
            rejected: number
            cacheHits: number
            missingUsage: number
        }
    >()
    const keyOf = (costSource: string, purpose: string) => `${costSource}:${purpose}`
    const bucketOf = (costSource: string, purpose: string) => {
        const k = keyOf(costSource, purpose)
        const cur = aiBreakdownMap.get(k) ?? {
            costSource,
            purpose,
            calls: 0,
            tokens: 0,
            costUsdMicros: 0,
            unpriced: 0,
            processedItems: 0,
            tasks: 0,
            retries: 0,
            timeouts: 0,
            rejected: 0,
            cacheHits: 0,
            missingUsage: 0,
        }
        aiBreakdownMap.set(k, cur)
        return cur
    }
    for (const a of active) {
        for (const f of (a.aiFacts ?? []).filter(x => x.month === month)) {
            contribute('ai:' + f.cost_source + ':' + f.purpose, a)
            contribute('split:' + f.first_organize, a)
            if (f.usage_calls) contribute('usage:' + f.cost_source, a)
            if (f.purpose === 'organize' && f.usage_calls) contribute('organize_usage', a)
            for (const [key, value] of Object.entries({
                calls: f.usage_calls,
                tokens: f.total_tokens,
                cost: f.cost_usd_micros,
                retries: f.retry_attempts,
                timeouts: f.timeouts,
                rejected: f.rejected,
                errors: f.errors,
                cache_hits: f.cache_hits,
                missing_usage: f.missing_usage_calls,
                unpriced: f.unpriced_calls,
            }))
                if (value) contribute('ai_stat:' + key, a)
            const isUsage = f.kind === 'chat' || f.kind === 'embeddings'
            const calls = Number(f.usage_calls ?? 0)
            const costMicros = Number(f.cost_usd_micros ?? 0)
            const retries = Number(f.retry_attempts ?? 0)
            const timeouts = Number(f.timeouts ?? 0)
            const rejected = Number(f.rejected ?? 0)
            const errors = Number(f.errors ?? 0)
            const cacheHits = Number(f.cache_hits ?? 0)
            const missing = Number(f.missing_usage_calls ?? 0)
            const unpriced = Number(f.unpriced_calls ?? 0)
            aiRetries += retries
            aiTimeouts += timeouts
            aiRejected += rejected
            aiErrors += errors
            aiCacheHits += cacheHits
            aiMissingUsage += missing
            aiUnpriced += unpriced
            const sb = f.first_organize === 1 ? split.first : split.daily
            sb.retries += retries
            sb.timeouts += timeouts
            sb.rejected += rejected
            sb.cacheHits += cacheHits
            sb.missingUsage += missing
            if (isUsage) {
                aiCalls += calls
                const b = bucketOf(f.cost_source, f.purpose)
                b.calls += calls
                b.tokens += Number(f.total_tokens ?? 0)
                b.costUsdMicros += costMicros
                b.unpriced += unpriced
                if (f.cost_source === 'official') {
                    officialCalls += calls
                    officialCostUsdMicros += costMicros
                    officialPriced += calls - unpriced
                    officialUnpriced += unpriced
                } else if (f.cost_source === 'byok') {
                    byokCalls += calls
                    byokTokens += Number(f.total_tokens ?? 0)
                    byokCostUsdMicros += costMicros
                } else if (f.cost_source === 'local') {
                    localCalls += calls
                } else if (f.cost_source !== 'rule' && f.cost_source !== 'cache') {
                    unknownCalls += calls
                }
                if (f.purpose === 'organize') {
                    organizeCalls += calls
                    organizePriced += calls - unpriced
                    organizeUnpriced += unpriced
                    organizeCostUsdMicros += costMicros
                }
                sb.calls += calls
                sb.costUsdMicros += costMicros
            }
            const b = bucketOf(f.cost_source, f.purpose)
            b.retries += retries
            b.timeouts += timeouts
            b.rejected += rejected
            b.cacheHits += cacheHits
            b.missingUsage += missing
        }
        for (const t of (a.aiTaskStats ?? []).filter(x => x.month === month)) {
            contribute('ai:tasks:' + t.purpose, a)
            contribute('ai_stat:processed_items', a)
            contribute('split:' + t.first_organize, a)
            if (t.purpose === 'organize') contribute('organize_items', a)
            aiTasks += Number(t.tasks ?? 0)
            aiProcessedItems += Number(t.items ?? 0)
            const sb = t.first_organize === 1 ? split.first : split.daily
            sb.tasks += Number(t.tasks ?? 0)
            sb.items += Number(t.items ?? 0)
            if (t.purpose === 'organize') {
                organizeTasks += Number(t.tasks ?? 0)
                organizeProcessedItems += Number(t.items ?? 0)
            }
            const b = bucketOf('tasks', t.purpose)
            b.tasks += Number(t.tasks ?? 0)
            b.processedItems += Number(t.items ?? 0)
        }
    }
    const officialCostCny = officialPriced + officialUnpriced > 0 ? (officialCostUsdMicros / 1_000_000) * CNY_PER_USD : null
    const byokCostCny = byokCalls > 0 ? (byokCostUsdMicros / 1_000_000) * CNY_PER_USD : null
    const organizeCostCny = organizePriced + organizeUnpriced > 0 ? (organizeCostUsdMicros / 1_000_000) * CNY_PER_USD : null
    const organizePer1000 =
        organizeProcessedItems > 0 && organizeCostCny != null ? (organizeCostCny / organizeProcessedItems) * 1000 : null
    const splitCostCny = (micros: number, calls: number): number | null => (calls > 0 ? (micros / 1_000_000) * CNY_PER_USD : null)
    const firstCost = splitCostCny(split.first.costUsdMicros, split.first.calls)
    const dailyCost = splitCostCny(split.daily.costUsdMicros, split.daily.calls)
    const resources = active.reduce(
        (acc, a) => ({
            bookmarks: acc.bookmarks + a.resource.bookmarks,
            folders: acc.folders + a.resource.folders,
            maxDepth: Math.max(acc.maxDepth, a.resource.maxDepth),
            snapshots: acc.snapshots + a.resource.snapshots,
            snapshotBytes: acc.snapshotBytes + a.resource.snapshotBytes,
        }),
        { bookmarks: 0, folders: 0, maxDepth: 0, snapshots: 0, snapshotBytes: 0 },
    )

    return {
        contributors,
        weekly: {
            weekStart,
            numerator: weeklyNum.size,
            denominator: weeklyDen.size,
            accountsNum: weeklyNum,
            accountsDen: weeklyDen,
            anonymousClicks,
            series: seriesWeeks.map(w => {
                const entry = weeks.get(w) ?? { num: new Set<string>(), den: new Set<string>() }
                return {
                    week: w,
                    numerator: entry.num.size,
                    denominator: entry.den.size,
                    accountsNum: entry.num,
                    accountsDen: entry.den,
                }
            }),
        },
        firstUse: {
            importsOk: within60Den.size + observingFirst,
            accountsImportsOk: within60Den,
            within60Num: within60Num.size,
            within60Den: within60Den.size,
            accountsNum: within60Num,
            accountsDen: within60Den,
            observing: observingFirst,
            noMoveNeeded,
            durationsMs: importDurations,
            steps: stepCounts,
        },
        retention: {
            numerator: retentionNum.size,
            denominator: retentionDen.size,
            accountsNum: retentionNum,
            accountsDen: retentionDen,
            observing: retentionObserving,
            day1Num,
            day7Num,
        },
        quality: {
            organizeCorrections7d: orgCorrCount,
            organizeDen: orgDenCount,
            organizeAccounts: orgAccounts,
            organize24h,
            truncated,
            unknownSource,
            sourceRows,
            inboxCorrections7d: inboxCorrCount,
            inboxDen: inboxDenCount,
            inboxAccounts,
            versionsDen: versionsCount,
            versionsReverted: versionsRevertedCount,
            versionsAccounts: versionsDen,
            inboxVersionsDen: inboxVersionsCount,
            inboxVersionsReverted: inboxVersionsRevertedCount,
            previewAgree,
            previewTotal,
            previewPool,
            previewSourceRows: [...previewSourceBuckets.entries()].map(([source, b]) => ({
                key: source,
                label: source,
                numerator: b.num,
                denominator: b.den,
                sample: b.den,
                accounts: b.accounts,
            })),
            folderEvents: [...folderEvents.entries()].map(([action, count]) => ({ action, count })),
        },
        search: {
            ended: searchEnded.size,
            opened: searchOpened.size,
            accountsEnded: searchAccounts,
            accountsOpened: searchOpenedAccounts,
            hasResultsEnded,
            hasResultsNoOpen,
            zeroResult,
            errors,
            aborted,
            elapsedMs,
            rankRows,
            entryRows,
            changesAvg: changesN > 0 ? changesSum / changesN : null,
            accountsElapsed: elapsedAccounts,
        },
        features: {
            featureRows,
            retentionRows: retentionFeatureRows,
            lifecycle,
        },
        reliability: {
            opRows,
            opSuccessNum,
            opSuccessDen,
            opAccounts,
            apiDurations,
            bookmarkSavedOk,
            bookmarkSavedDen,
            bookmarkAccounts,
            syncOk,
            syncDen,
            syncAccounts,
            syncDurations,
            backlogPending: todo.pending,
            backlogAccounts: todo.accounts,
            oldestBacklogMs: todo.oldestMs,
            queueSnapshots: todo.snapshots,
        },
        cost: {
            month,
            activeAccounts,
            totalCny: 0,
            complete: false,
            missingSources: [],
            byCategory: [],
            byokCny: byokCostCny,
            byokCalls,
            byokTokens,
            officialCalls,
            officialCostCny,
            localCalls,
            unknownCalls,
            organizeCalls,
            organizeCostCny,
            organizePriced,
            organizeUnpriced,
            organizeProcessedItems,
            organizeTasks,
            organizePer1000,
            aiCalls,
            aiRetries,
            aiTimeouts,
            aiRejected,
            aiErrors,
            aiCacheHits,
            aiMissingUsage,
            aiUnpriced,
            aiProcessedItems,
            aiTasks,
            firstOrganize: {
                tasks: split.first.tasks,
                items: split.first.items,
                calls: split.first.calls,
                retries: split.first.retries,
                timeouts: split.first.timeouts,
                rejected: split.first.rejected,
                cacheHits: split.first.cacheHits,
                missingUsage: split.first.missingUsage,
                costCny: firstCost,
                per1000: split.first.items > 0 && firstCost != null ? (firstCost / split.first.items) * 1000 : null,
            },
            dailyIncremental: {
                tasks: split.daily.tasks,
                items: split.daily.items,
                calls: split.daily.calls,
                retries: split.daily.retries,
                timeouts: split.daily.timeouts,
                rejected: split.daily.rejected,
                cacheHits: split.daily.cacheHits,
                missingUsage: split.daily.missingUsage,
                costCny: dailyCost,
                per1000: split.daily.items > 0 && dailyCost != null ? (dailyCost / split.daily.items) * 1000 : null,
            },
            aiBreakdown: [...aiBreakdownMap.values()]
                .filter(r => r.calls > 0 || r.processedItems > 0 || r.cacheHits > 0 || r.timeouts > 0 || r.rejected > 0)
                .map(r => ({
                    costSource: r.costSource,
                    purpose: r.purpose,
                    calls: r.calls,
                    tokens: r.tokens,
                    costCny: r.calls > 0 ? (r.costUsdMicros / 1_000_000) * CNY_PER_USD : null,
                    processedItems: r.processedItems,
                    tasks: r.tasks,
                    retries: r.retries,
                    timeouts: r.timeouts,
                    rejected: r.rejected,
                    cacheHits: r.cacheHits,
                    missingUsage: r.missingUsage,
                })),
            resources,
            accountsCount: scopeAccounts.size,
        },
    }
}

export function finalizeCost(metrics: MetricsBundle, ctx: RangeCtx, costInputs: CostInputFact[], dataDir?: string): MetricsBundle {
    const month = metrics.cost.month
    const inputs = costInputs.filter(c => c.month === month)
    const expected = ['ai_official', 'storage', 'bandwidth', 'allocated']
    const byCategory: Array<{ category: string; amountCny: number; sources: string[] }> = []
    const missingSources: string[] = []
    for (const category of expected) {
        const rows = inputs.filter(r => r.category === category)
        const completeRows = rows.filter(r => r.complete === 1 && r.amount_cny >= 0)
        if (rows.length === 0) {
            if (category === 'ai_official' && metrics.cost.officialCalls > 0) {
                // 用官方 AI 账本派生（未定价调用会标为缺失）
                byCategory.push({ category, amountCny: metrics.cost.officialCostCny ?? 0, sources: ['ai_usage_event'] })
                if (metrics.cost.officialCostCny === null) missingSources.push('ai_official')
            } else {
                missingSources.push(category)
            }
            continue
        }
        if (rows.some(r => r.complete !== 1)) {
            missingSources.push(category)
        }
        if (completeRows.length === 0) continue
        byCategory.push({
            category,
            amountCny: Math.round(completeRows.reduce((s, r) => s + r.amount_cny, 0) * 100) / 100,
            sources: [...new Set(completeRows.map(r => r.source))],
        })
    }
    const totalCny = Math.round(byCategory.reduce((s, c) => s + c.amountCny, 0) * 100) / 100
    const complete = missingSources.length === 0
    return {
        ...metrics,
        cost: {
            ...metrics.cost,
            totalCny,
            complete,
            missingSources,
            byCategory,
        },
    }
}

function toCard(m: MetricValue, ctx: RangeCtx, prev?: MetricValue): AnalyticsMetricCard {
    const cross = ctx.scope === 'instance'
    let insufficient = false
    if (m.statusOverride === 'insufficient') insufficient = true
    else if (cross && m.accounts.size > 0 && m.accounts.size < ctx.minAccounts) insufficient = true
    else if (cross && m.accounts.size === 0 && m.sample > 0) insufficient = true
    const num = insufficient ? null : m.numerator
    const den = insufficient ? null : m.denominator
    const rate =
        num !== null && den !== null && den > 0 && !(m.id === 'monthly_cost_per_active' && (m.missing?.length ?? 0) > 0)
            ? num / den
            : null
    let status: AnalyticsMetricCard['status'] = m.statusOverride ?? 'ok'
    if (insufficient) status = 'insufficient'
    else if (m.statusOverride === 'observing') status = 'observing'
    else if (den !== null && den === 0) status = m.statusOverride === 'insufficient' ? 'insufficient' : 'no_sample'
    else if (den === null && num === null) status = 'no_sample'
    else if (cross && m.accounts.size === 0) status = m.statusOverride ?? (m.sample > 0 ? 'insufficient' : 'no_sample')
    if (cross && m.id === 'monthly_cost_per_active') prev = undefined
    if (cross && (insufficient || m.accounts.size < ctx.minAccounts)) {
        return { id: m.id, title: m.title, status: 'insufficient', numerator: null, denominator: null, rate: null, sample: 0 }
    }
    const pNum = prev ? (cross && prev.accounts.size < ctx.minAccounts ? null : prev.numerator) : null
    const pDen = prev ? (cross && prev.accounts.size < ctx.minAccounts ? null : prev.denominator) : null
    return {
        id: m.id,
        title: m.title,
        numerator: num,
        denominator: den,
        rate,
        sample: insufficient ? 0 : m.sample,
        status,
        ...(m.unit ? { unit: m.unit } : {}),
        ...(m.target !== undefined ? { target: m.target } : {}),
        ...(prev ? { previousRate: pNum !== null && pDen !== null && pDen > 0 ? pNum / pDen : null } : {}),
        ...(prev ? { previousNumerator: pNum, previousDenominator: pDen } : {}),
        ...(m.missing && m.missing.length ? { missing: m.missing } : {}),
        ...(!cross && m.note ? { note: m.note } : {}),
    }
}

function metric(
    id: string,
    title: string,
    numerator: number | null,
    denominator: number | null,
    accounts: Set<string>,
    extra: Partial<MetricValue> = {},
): MetricValue {
    return {
        id,
        title,
        numerator,
        denominator,
        sample: denominator ?? numerator ?? accounts.size,
        accounts,
        ...extra,
    }
}

function buildTables(
    m: MetricsBundle,
    mPrev: MetricsBundle | undefined,
    ctx: RangeCtx,
): { tables: AnalyticsTable[]; suppressionTriggered: boolean } {
    const cross = ctx.scope === 'instance'
    const tables: AnalyticsTable[] = []
    let suppressionTriggered = false
    const pushRows = (id: string, title: string, rows: InternalRow[], columns: string[]) => {
        const res = suppressRows(rows, ctx.minAccounts, cross)
        if (res.suppressed) suppressionTriggered = true
        tables.push({ id, title, columns, rows: res.rows })
    }
    pushRows('quality_sources', '按来源的 7 日纠正率', m.quality.sourceRows, ['来源', '纠正数', '可观察落位数', '纠正率', '样本说明'])
    pushRows('preview_sources', '抽检按来源（最终评价去重）', m.quality.previewSourceRows, [
        '来源',
        '赞同数',
        '评价数',
        '赞同率',
        '样本说明',
    ])
    pushRows('search_ranks', '首次打开排名分布', m.search.rankRows, ['排名', '打开次数', '样本说明'])
    pushRows('search_entries', '搜索入口分布', m.search.entryRows, ['入口', '会话数', '样本说明'])
    pushRows('feature_adoption', '功能采用', m.features.featureRows, ['功能', '使用次数', '使用说明'])
    pushRows('reliability_ops', '操作完成情况', m.reliability.opRows, ['操作', '成功数', '请求数', '成功率', '耗时'])
    const retentionRows: InternalRow[] = m.features.retentionRows
        .filter(r => !cross || (r.usedAccounts.size >= ctx.minAccounts && r.unusedAccounts.size >= ctx.minAccounts))
        .map(r => ({
            key: r.key,
            label: r.key,
            numerator: r.usedNum,
            denominator: r.usedDen,
            sample: r.usedDen + r.unusedDen,
            note: `首周未使用群体第四周活跃 ${r.unusedNum}/${r.unusedDen}`,
            accounts: new Set([...r.usedAccounts, ...r.unusedAccounts]),
        }))
    pushRows('feature_retention', '首周功能使用与第四周活跃（相关性非因果）', retentionRows, [
        '功能',
        '首周使用群体第四周活跃',
        '首周使用群体',
        '第四周活跃率',
        '对照',
    ])
    if (mPrev && !cross) {
        tables.push({
            id: 'comparison',
            title: '与上一比较期',
            columns: ['指标', '本期', '上期'],
            rows: [
                {
                    key: 'cover',
                    label: '覆盖账号（授权/总账号）',
                    numerator: m.cost.accountsCount,
                    denominator: null,
                    rate: null,
                    sample: m.cost.accountsCount,
                },
            ],
        })
    }
    return { tables, suppressionTriggered }
}

function buildSeries(m: MetricsBundle, ctx: RangeCtx): AnalyticsSeries[] {
    return [
        {
            id: 'weekly_active',
            title: '每周书签使用',
            label: '每周至少 3 天打开书签账号占比',
            points: m.weekly.series
                .filter(p => ctx.scope === 'self' || p.accountsDen.size >= ctx.minAccounts)
                .map(p => ({
                    day: p.week,
                    numerator: p.numerator,
                    denominator: p.denominator,
                    value: p.denominator > 0 ? p.numerator / p.denominator : null,
                })),
        },
    ]
}

// ==================== 主入口 ====================

export function resolveReportRange(
    opts: Pick<AnalyticsReportQuery, 'from' | 'to' | 'compare'>,
    tz: string,
    nowIso: string,
): { from: string; to: string; compareFrom: string | null; compareTo: string | null } {
    const today = dateKeyInTz(nowIso, tz)
    const to = /^\d{4}-\d{2}-\d{2}$/.test(opts.to) ? opts.to : today
    const from = /^\d{4}-\d{2}-\d{2}$/.test(opts.from) ? opts.from : addDaysKey(to, -27)
    if (from > to || dayDiff(from, to) > 366) throw new Error('invalid_date_range')
    const compare = opts.compare === 'none' ? 'none' : 'previous'
    if (compare === 'none') return { from, to, compareFrom: null, compareTo: null }
    const len = dayDiff(from, to) + 1
    const compareTo = addDaysKey(from, -1)
    const compareFrom = addDaysKey(compareTo, -(len - 1))
    return { from, to, compareFrom, compareTo }
}

export async function buildAnalyticsReport(deps: AnalyticsReportDeps, query: AnalyticsReportQuery): Promise<AnalyticsReport> {
    const baseStore = deps.store
    const tz = reportTimezone(baseStore)
    const nowIso = query.nowIso ?? new Date().toISOString()
    const asOfMs = Date.parse(nowIso)
    const asOfDay = dateKeyInTz(nowIso, tz)
    const range = resolveReportRange(query, tz, nowIso)
    const compare = query.compare === 'none' ? 'none' : 'previous'
    const minAccounts = ANALYTICS_MIN_GROUP_ACCOUNTS
    const deployment = process.env.MF_FORM ?? 'self-hosted'
    const filters: AnalyticsReportFilters = {
        from: range.from,
        to: range.to,
        compare,
        source: query.source || null,
        version: query.version || null,
        scale: query.scale || null,
        deployment: query.deployment || null,
    }

    const unionFrom = range.compareFrom && range.compareFrom < range.from ? range.compareFrom : range.from
    const unionTo = range.to
    const monthFromDay = `${monthKeyOfDay(range.compareTo ?? range.to)}-01`
    const monthLastDay = (() => {
        const [y, m] = monthKeyOfDay(range.to).split('-').map(Number)
        const last = new Date(Date.UTC(y!, m!, 0)).getUTCDate()
        return `${monthKeyOfDay(range.to)}-${String(last).padStart(2, '0')}`
    })()
    const gatherRange = {
        scale: filters.scale,
        fromIso: dayBoundsIso(unionFrom, tz).start,
        // 结果可见事件可以跨过午夜。
        toIso: new Date(Date.parse(dayBoundsIso(unionTo, tz).end) + 60_000).toISOString(),
        fromDay: unionFrom,
        toDay: unionTo,
        asOfDay,
        tz,
        monthFromDay,
        monthToDay: monthLastDay,
    }

    let accounts: AccountData[] = []
    let totalAccounts = 0
    if (query.scope === 'instance' && deps.registry) {
        const ids = deps.registry.listUserIds()
        totalAccounts = ids.length
        for (const uid of ids) {
            const data = runAsUser(uid, () => gatherAccount(baseStore, uid, query.view, gatherRange))
            accounts.push(data)
            await yieldToRequests()
        }
    } else {
        // 自视图：当前请求上下文已在对应用户库；直接采集当前 store
        const data = gatherAccount(baseStore, 'self', query.view, gatherRange)
        accounts = [data]
        totalAccounts = 1
    }
    // 让出事件循环期间可能撤回或清除，二次核对授权世代。
    if (query.scope === 'instance')
        accounts = accounts.filter(
            a =>
                a.consent &&
                runAsUser(a.userId, () => {
                    const consent = baseStore.getAnalyticsConsent()
                    return consent.enabled && consent.updatedAt === a.consentAt
                }),
        )
    const authorized = accounts.filter(a => a.consent)
    const costInputs = baseStore.listAnalyticsCostInputs(monthKeyOfDay(range.to))
    if (range.compareTo && monthKeyOfDay(range.compareTo) !== monthKeyOfDay(range.to))
        costInputs.push(...baseStore.listAnalyticsCostInputs(monthKeyOfDay(range.compareTo)))
    const ctx: RangeCtx = {
        fromDay: range.from,
        toDay: range.to,
        asOfMs,
        asOfDay,
        tz,
        filters,
        scope: query.scope,
        minAccounts,
        deployment,
    }
    const prevCtx: RangeCtx | null =
        range.compareFrom && range.compareTo
            ? {
                  ...ctx,
                  fromDay: range.compareFrom,
                  toDay: range.compareTo,
              }
            : null
    const cur = finalizeCost(computeMetrics(accounts, ctx), ctx, costInputs, deps.dataDir)
    const prev = prevCtx ? finalizeCost(computeMetrics(accounts, prevCtx), prevCtx, costInputs, deps.dataDir) : undefined

    const cross = query.scope === 'instance'
    const participants = (key: string) => cur.contributors.get(key) ?? new Set<string>()
    const admitted = authorized.filter(a => accountAllowed(a, ctx))
    const excluded = authorized.length - admitted.length
    const filteredOut = (ids: Set<string>) => ids.size > 0 && ids.size < minAccounts
    const excludedByVersion = new Set<string>()
    const excludedBySource = new Set<string>()
    if (cross)
        for (const a of admitted) {
            if (filters.version && a.events.some(e => e.appVersion !== filters.version)) excludedByVersion.add(a.userId)
            if (filters.source && a.placements.some(p => p.source !== filters.source)) excludedBySource.add(a.userId)
        }
    const unsafeSelection =
        cross &&
        (admitted.length < minAccounts ||
            (excluded > 0 && excluded < minAccounts) ||
            filteredOut(excludedByVersion) ||
            filteredOut(excludedBySource))
    const sparseOfficial =
        cross &&
        filteredOut(participants('usage:official')) &&
        !costInputs.some(c => c.month === cur.cost.month && c.category === 'ai_official')
    const coverageBase: AnalyticsReportCoverage = {
        authorizedAccounts: cross ? authorized.length : authorized.length,
        totalAccounts: cross ? totalAccounts : 1,
        rawRetentionDays: ANALYTICS_RAW_RETENTION_DAYS,
        dailyRetentionMonths: ANALYTICS_DAILY_RETENTION_MONTHS,
        reportTimezone: tz,
        minGroupAccounts: minAccounts,
        eventsLast: cross ? 0 : authorized.reduce((s, a) => s + a.events.length, 0),
        eventsOldest: cross ? null : (authorized.flatMap(a => a.events.map(e => e.occurredAt)).sort()[0] ?? null),
        eventsNewest: cross
            ? null
            : (authorized
                  .flatMap(a => a.events.map(e => e.occurredAt))
                  .sort()
                  .slice(-1)[0] ?? null),
        missingSources: cross ? [] : cur.cost.missingSources,
    }
    let suppression: AnalyticsSuppression | null = null
    if (cross && authorized.length < minAccounts) {
        suppression = {
            reason: 'small_sample',
            minGroupAccounts: minAccounts,
            message: `已授权账号不足 ${minAccounts} 个，跨账号报表已抑制；请使用个人视图查看本人统计`,
        }
    }

    // ---------- 卡片 ----------
    if (!suppression && unsafeSelection)
        suppression = { reason: 'differential_risk', minGroupAccounts: minAccounts, message: '筛选结果或其互补分组样本不足' }
    const cards: AnalyticsMetricCard[] = []
    const addCard = (id: string, title: string, curMetric: MetricValue, prevMetric?: MetricValue) => {
        const card = toCard({ ...curMetric, id, title }, ctx, prevMetric)
        if (cross && authorized.length < minAccounts && card.status !== 'no_sample') {
            card.status = 'insufficient'
            card.numerator = null
            card.denominator = null
            card.rate = null
            card.sample = 0
            card.note = suppression?.message
        }
        cards.push(card)
    }
    if (!(cross && authorized.length < minAccounts)) {
        // 概览通用
        addCard(
            'weekly_active_use',
            '周活跃书签使用（一周≥3 天打开 / 一周≥1 天打开）',
            metric('weekly_active_use', '', cur.weekly.numerator, cur.weekly.denominator, cur.weekly.accountsDen, {
                note: `统计周 ${cur.weekly.weekStart} 起；匿名公开站点击 ${cur.weekly.anonymousClicks} 次另列，不计入账号活跃`,
            }),
            prev
                ? metric('weekly_active_use', '', prev.weekly.numerator, prev.weekly.denominator, prev.weekly.accountsDen)
                : undefined,
        )
        addCard(
            'first_experience_60s',
            '首次体验 60 秒达成率',
            metric('first_experience_60s', '', cur.firstUse.within60Num, cur.firstUse.within60Den, cur.firstUse.accountsDen, {
                target: ANALYTICS_TARGETS.firstExperienceWithin60s,
                statusOverride: cur.firstUse.within60Den === 0 && cur.firstUse.observing > 0 ? 'observing' : undefined,
                note: `未满 60 秒观察 ${cur.firstUse.observing}；成功但无需移动 ${cur.firstUse.noMoveNeeded}；失败页不计入分子`,
            }),
            prev
                ? metric('first_experience_60s', '', prev.firstUse.within60Num, prev.firstUse.within60Den, prev.firstUse.accountsDen)
                : undefined,
        )
        addCard(
            'week4_retention',
            '第四周留存（首次导入第 21–27 天回访）',
            metric('week4_retention', '', cur.retention.numerator, cur.retention.denominator, cur.retention.accountsDen, {
                target: ANALYTICS_TARGETS.week4Retention,
                statusOverride: cur.retention.denominator === 0 && cur.retention.observing > 0 ? 'observing' : undefined,
                note: `未满第 27 天观察中 ${cur.retention.observing}；第 1 天回访 ${cur.retention.day1Num}、第 7 天回访 ${cur.retention.day7Num}`,
            }),
            prev
                ? metric('week4_retention', '', prev.retention.numerator, prev.retention.denominator, prev.retention.accountsDen)
                : undefined,
        )
        addCard(
            'organize_correction_7d',
            '7 日分类纠正率',
            metric(
                'organize_correction_7d',
                '',
                cur.quality.organizeCorrections7d,
                cur.quality.organizeDen,
                cur.quality.organizeAccounts,
                {
                    note: `24 小时纠正 ${cur.quality.organize24h}；截断 ${cur.quality.truncated} 条、未知来源 ${cur.quality.unknownSource} 条单列`,
                },
            ),
            prev
                ? metric(
                      'organize_correction_7d',
                      '',
                      prev.quality.organizeCorrections7d,
                      prev.quality.organizeDen,
                      prev.quality.organizeAccounts,
                  )
                : undefined,
        )
        addCard(
            'inbox_correction_7d',
            '收纳盒 7 日纠正率',
            metric('inbox_correction_7d', '', cur.quality.inboxCorrections7d, cur.quality.inboxDen, cur.quality.inboxAccounts),
            prev
                ? metric('inbox_correction_7d', '', prev.quality.inboxCorrections7d, prev.quality.inboxDen, prev.quality.inboxAccounts)
                : undefined,
        )
        addCard(
            'organize_revert_7d',
            '7 日整理撤销率',
            metric('organize_revert_7d', '', cur.quality.versionsReverted, cur.quality.versionsDen, cur.quality.versionsAccounts, {
                target: ANALYTICS_TARGETS.organizeVersionRevert7dMax,
                note: `收纳盒版本单列 ${cur.quality.inboxVersionsReverted}/${cur.quality.inboxVersionsDen}；逆向版本不计新增整理`,
            }),
            prev
                ? metric(
                      'organize_revert_7d',
                      '',
                      prev.quality.versionsReverted,
                      prev.quality.versionsDen,
                      prev.quality.versionsAccounts,
                  )
                : undefined,
        )
        addCard(
            'search_open_rate',
            '搜索打开率（已结束会话）',
            metric('search_open_rate', '', cur.search.opened, cur.search.ended, cur.search.accountsEnded, {
                note: `有结果未打开率 ${cur.search.hasResultsEnded > 0 ? `${cur.search.hasResultsNoOpen}/${cur.search.hasResultsEnded}` : '暂无样本'}；零结果 ${cur.search.zeroResult}；错误 ${cur.search.errors}；中止 ${cur.search.aborted}`,
            }),
            prev ? metric('search_open_rate', '', prev.search.opened, prev.search.ended, prev.search.accountsEnded) : undefined,
        )
        addCard(
            'search_recovery_ms',
            '搜索找回耗时（中位，毫秒）',
            metric('search_recovery_ms', '', median(cur.search.elapsedMs), cur.search.elapsedMs.length, cur.search.accountsElapsed, {
                unit: 'ms（中位）',
                note: `P95 ${percentile(cur.search.elapsedMs, 95) ?? '-'}ms；改词平均 ${cur.search.changesAvg != null ? cur.search.changesAvg.toFixed(2) : '-'} 次`,
            }),
            prev
                ? metric(
                      'search_recovery_ms',
                      '',
                      median(prev.search.elapsedMs),
                      prev.search.elapsedMs.length,
                      prev.search.accountsElapsed,
                  )
                : undefined,
        )
        addCard(
            'bookmark_save_reliability',
            '收藏保存成功率',
            metric(
                'bookmark_save_reliability',
                '',
                cur.reliability.bookmarkSavedOk,
                cur.reliability.bookmarkSavedDen,
                cur.reliability.bookmarkAccounts,
            ),
            prev
                ? metric(
                      'bookmark_save_reliability',
                      '',
                      prev.reliability.bookmarkSavedOk,
                      prev.reliability.bookmarkSavedDen,
                      prev.reliability.bookmarkAccounts,
                  )
                : undefined,
        )
        addCard(
            'sync_reliability',
            '同步收敛可靠性',
            metric('sync_reliability', '', cur.reliability.syncOk, cur.reliability.syncDen, cur.reliability.syncAccounts, {
                note: `待处理积压 ${cur.reliability.backlogPending} 条单列${cur.reliability.oldestBacklogMs != null ? `，最老 ${Math.round(cur.reliability.oldestBacklogMs / 1000)} 秒` : ''}`,
            }),
            prev
                ? metric('sync_reliability', '', prev.reliability.syncOk, prev.reliability.syncDen, prev.reliability.syncAccounts)
                : undefined,
        )
        const activeMonthCount = cur.cost.activeAccounts.size
        addCard(
            'monthly_cost_per_active',
            '每活跃账号月度成本（元）',
            metric(
                'monthly_cost_per_active',
                '',
                cur.cost.totalCny,
                activeMonthCount > 0 ? activeMonthCount : null,
                cur.cost.activeAccounts,
                {
                    unit: '元/活跃账号',
                    missing: cur.cost.missingSources,
                    note: `已知成本合计 ${cur.cost.totalCny} 元 · 月份 ${cur.cost.month}${cur.cost.complete ? '' : ' · 成本来源不完整，不补零'}；BYOK 不计官方支出（调用 ${cur.cost.byokCalls} 次）`,
                },
            ),
            prev
                ? metric(
                      'monthly_cost_per_active',
                      '',
                      prev.cost.totalCny,
                      prev.cost.activeAccounts.size > 0 ? prev.cost.activeAccounts.size : null,
                      prev.cost.activeAccounts,
                  )
                : undefined,
        )
    } else {
        // 小样本抑制：保留卡片壳与原因，不返回任何数值
        const shell = (id: string, title: string) => cards.push(toCard(metric(id, title, null, null, new Set()), ctx))
        for (const [id, title] of [
            ['weekly_active_use', '周活跃书签使用'],
            ['first_experience_60s', '首次体验 60 秒达成率'],
            ['week4_retention', '第四周留存'],
            ['organize_correction_7d', '7 日分类纠正率'],
            ['inbox_correction_7d', '收纳盒 7 日纠正率'],
            ['organize_revert_7d', '7 日整理撤销率'],
            ['search_open_rate', '搜索打开率'],
            ['search_recovery_ms', '搜索找回耗时'],
            ['bookmark_save_reliability', '收藏保存成功率'],
            ['sync_reliability', '同步收敛可靠性'],
            ['monthly_cost_per_active', '每活跃账号月度成本'],
        ] as const) {
            shell(id, title)
        }
    }

    // ---------- 表格（按视图筛选） ----------
    const { tables: allTables, suppressionTriggered } = buildTables(cur, prev, ctx)
    if (!suppression && suppressionTriggered) {
        suppression = {
            reason: 'differential_risk',
            minGroupAccounts: minAccounts,
            message: '稀疏分组无法安全合并，相关分组已抑制',
        }
    }
    const tableByView: Record<AnalyticsView, string[]> = {
        overview: ['comparison'],
        first_use: [],
        quality: ['quality_sources', 'preview_sources'],
        search: ['search_ranks', 'search_entries'],
        features: ['feature_adoption', 'feature_retention'],
        reliability: ['reliability_ops'],
        cost: [],
    }
    const allowedTables = new Set(tableByView[query.view])
    const tables = allTables.filter(t => allowedTables.has(t.id))

    // ---------- 视图特定卡片补充 ----------
    if (cross && authorized.length < minAccounts) {
        // 已全部抑制；仅保留视图说明
    } else if (query.view === 'first_use') {
        cards.length = 0
        cards.push(
            toCard(
                metric('onboarding_install', '可观测安装', cur.firstUse.steps.install ?? 0, null, participants('step:install'), {
                    note: '仅展示能观测到的安装样本',
                }),
                ctx,
            ),
            toCard(
                metric(
                    'onboarding_connection',
                    '连接尝试',
                    cur.firstUse.steps.connection_result ?? 0,
                    null,
                    participants('step:connection_result'),
                    {
                        note: '连接失败原因按事件字段统计',
                    },
                ),
                ctx,
            ),
            toCard(
                metric(
                    'onboarding_import',
                    '导入开始',
                    cur.firstUse.steps.import_started ?? 0,
                    null,
                    participants('step:import_started'),
                ),
                ctx,
            ),
            toCard(
                metric(
                    'onboarding_import_ok',
                    '导入完成',
                    cur.firstUse.steps.import_completed ?? 0,
                    null,
                    participants('step:import_completed'),
                ),
                ctx,
            ),
            toCard(
                metric(
                    'onboarding_organize',
                    '整理完成',
                    cur.firstUse.steps.organize_completed ?? 0,
                    null,
                    participants('step:organize_completed'),
                ),
                ctx,
            ),
            toCard(
                metric(
                    'onboarding_result',
                    '结果页可见事件',
                    cur.firstUse.steps.result_viewed ?? 0,
                    null,
                    participants('step:result_viewed'),
                ),
                ctx,
            ),
            toCard(
                metric('onboarding_first_open', '首次打开', cur.firstUse.steps.first_open ?? 0, null, participants('step:first_open')),
                ctx,
            ),
            toCard(
                metric('onboarding_60s', '60 秒达成率', cur.firstUse.within60Num, cur.firstUse.within60Den, cur.firstUse.accountsDen, {
                    target: ANALYTICS_TARGETS.firstExperienceWithin60s,
                    note: `未满观察 ${cur.firstUse.observing}；成功无需移动 ${cur.firstUse.noMoveNeeded}；导入耗时中位 ${median(cur.firstUse.durationsMs) ?? '-'}ms / P95 ${percentile(cur.firstUse.durationsMs, 95) ?? '-'}ms`,
                }),
                ctx,
                prev
                    ? metric('onboarding_60s', '', prev.firstUse.within60Num, prev.firstUse.within60Den, prev.firstUse.accountsDen)
                    : undefined,
            ),
        )
        tables.push({
            id: 'first_use_steps',
            title: '首次使用漏斗',
            columns: ['步骤', '事件数'],
            rows: Object.entries(cur.firstUse.steps).map(([key, value]) => ({
                key,
                label: key,
                numerator: value,
                denominator: null,
                rate: null,
                sample: value,
            })),
        })
    } else if (query.view === 'quality') {
        // keep overview-quality cards + add ratings
        cards.push(
            toCard(
                metric(
                    'preview_rating',
                    '整理结果明确评价（赞同/评价）',
                    cur.quality.previewAgree,
                    cur.quality.previewTotal,
                    participants('preview_rating'),
                    {
                        note: `赞同 ${cur.quality.previewAgree} · 评价 ${cur.quality.previewTotal}（按最终评价去重）· 覆盖率 ${
                            cur.quality.previewPool > 0
                                ? `${((cur.quality.previewTotal / cur.quality.previewPool) * 100).toFixed(1)}%（${cur.quality.previewTotal}/${cur.quality.previewPool}）`
                                : '暂无样本'
                        } · Wilson 区间 ${(() => {
                            const w = wilsonInterval(cur.quality.previewAgree, cur.quality.previewTotal)
                            return w ? `${(w.low * 100).toFixed(1)}%–${(w.high * 100).toFixed(1)}%` : '暂无'
                        })()}；未纠正不能推断为满意`,
                    },
                ),
                ctx,
            ),
            toCard(
                metric(
                    'inbox_revert_7d',
                    '收纳盒版本 7 日撤销率',
                    cur.quality.inboxVersionsReverted,
                    cur.quality.inboxVersionsDen,
                    participants('inbox_revert_7d'),
                    {
                        target: ANALYTICS_TARGETS.inboxVersionRevert7dMax,
                    },
                ),
                ctx,
            ),
        )
        tables.push({
            id: 'folder_events',
            title: '目录与资料变动',
            columns: ['动作', '次数'],
            rows: cur.quality.folderEvents.map(e => ({
                key: e.action,
                label: e.action,
                numerator: e.count,
                denominator: null,
                rate: null,
                sample: e.count,
            })),
        })
    } else if (query.view === 'search') {
        cards.length = 0
        cards.push(
            toCard(
                metric('search_open_rate', '搜索打开率', cur.search.opened, cur.search.ended, cur.search.accountsEnded, {
                    note: `未结束会话未计入分母`,
                }),
                ctx,
            ),
            toCard(
                metric(
                    'search_no_open',
                    '有结果未打开率',
                    cur.search.hasResultsNoOpen,
                    cur.search.hasResultsEnded,
                    participants('search_no_open'),
                    {
                        note: `零结果 ${cur.search.zeroResult}；错误 ${cur.search.errors}；中止 ${cur.search.aborted}`,
                    },
                ),
                ctx,
            ),
            toCard(metric('search_zero_result', '零结果会话', cur.search.zeroResult, cur.search.ended, cur.search.accountsEnded), ctx),
            toCard(
                metric(
                    'search_recovery_ms',
                    '找回耗时中位（ms）',
                    median(cur.search.elapsedMs),
                    cur.search.elapsedMs.length,
                    cur.search.accountsElapsed,
                    {
                        unit: 'ms（中位）',
                        note: `P95 ${percentile(cur.search.elapsedMs, 95) ?? '-'}ms；改词平均 ${cur.search.changesAvg != null ? cur.search.changesAvg.toFixed(2) : '-'} 次`,
                    },
                ),
                ctx,
                prev
                    ? metric(
                          'search_recovery_ms',
                          '',
                          median(prev.search.elapsedMs),
                          prev.search.elapsedMs.length,
                          prev.search.accountsElapsed,
                      )
                    : undefined,
            ),
        )
    } else if (query.view === 'features') {
        const lc = cur.features.lifecycle
        cards.length = 0
        cards.push(
            toCard(metric('lifecycle_saved', '新收藏（持久化）', lc.saved, null, lc.savedAccounts), ctx),
            toCard(metric('lifecycle_imported', '导入旧书签', lc.imported, null, lc.importedAccounts), ctx),
            toCard(
                metric('lifecycle_reopen_30d', '30 天内再次打开', lc.reopen30Num, lc.reopen30Den, participants('reopen30'), {
                    note: `30 天未打开 ${lc.unopened30Num}；仅完整观察队列进入分母`,
                }),
                ctx,
            ),
            toCard(metric('lifecycle_reopen_90d', '90 天内再次打开', lc.reopened90Num, lc.reopen90Den, participants('reopen90')), ctx),
            toCard(metric('lifecycle_dormant', '沉睡后回访', lc.dormantRevisits, null, lc.dormantAccounts), ctx),
            toCard(metric('lifecycle_snapshot', '快照查看', lc.snapshotsViewed, null, lc.snapshotsAccounts), ctx),
            toCard(metric('lifecycle_summary', '摘要展开', lc.summariesViewed, null, lc.summariesAccounts), ctx),
            toCard(
                metric(
                    'lifecycle_before_after',
                    '整理前后 7 天打开（整理后/整理前）',
                    lc.beforeAfter.opensAfter,
                    lc.beforeAfter.opensBefore,
                    participants('before_after'),
                    {
                        note: `成熟落位 ${lc.beforeAfter.placements} 条；同一批条目各 7 天，存在样本选择偏差，仅作对照`,
                    },
                ),
                ctx,
            ),
            toCard(
                metric('weekly_active_use', '周活跃书签使用', cur.weekly.numerator, cur.weekly.denominator, cur.weekly.accountsDen, {
                    note: `匿名公开站点击 ${cur.weekly.anonymousClicks} 次另列；相关性不能证明因果`,
                }),
                ctx,
                prev
                    ? metric('weekly_active_use', '', prev.weekly.numerator, prev.weekly.denominator, prev.weekly.accountsDen)
                    : undefined,
            ),
        )
        tables.push({
            id: 'lifecycle_detail',
            title: '生命周期明细',
            columns: ['指标', '值', '样本', '说明'],
            rows: [
                {
                    key: 'first_reopen_median',
                    label: '首次再打开间隔中位（天）',
                    numerator:
                        median(lc.firstReopenIntervalsMs) != null
                            ? Math.round((median(lc.firstReopenIntervalsMs)! / 86_400_000) * 10) / 10
                            : null,
                    denominator: null,
                    rate: null,
                    sample: lc.firstReopenIntervalsMs.length,
                },
            ],
        })
    } else if (query.view === 'reliability') {
        cards.length = 0
        cards.push(
            toCard(
                metric(
                    'op_success',
                    '操作成功率',
                    cur.reliability.opSuccessNum,
                    cur.reliability.opSuccessDen,
                    cur.reliability.opAccounts,
                ),
                ctx,
            ),
            toCard(
                metric(
                    'api_latency',
                    'API P95 耗时（ms）',
                    percentile(cur.reliability.apiDurations, 95),
                    cur.reliability.apiDurations.length,
                    participants('api_latency'),
                    {
                        unit: 'ms（P95）',
                        note: `P50 ${percentile(cur.reliability.apiDurations, 50) ?? '-'}ms · P99 ${percentile(cur.reliability.apiDurations, 99) ?? '-'}ms`,
                    },
                ),
                ctx,
            ),
            toCard(
                metric(
                    'bookmark_save_reliability',
                    '收藏保存成功率',
                    cur.reliability.bookmarkSavedOk,
                    cur.reliability.bookmarkSavedDen,
                    cur.reliability.bookmarkAccounts,
                ),
                ctx,
            ),
            toCard(
                metric(
                    'sync_reliability',
                    '同步收敛可靠性',
                    cur.reliability.syncOk,
                    cur.reliability.syncDen,
                    cur.reliability.syncAccounts,
                    {
                        note: `同步耗时 P50 ${percentile(cur.reliability.syncDurations, 50) ?? '-'}ms · P95 ${percentile(cur.reliability.syncDurations, 95) ?? '-'}ms`,
                    },
                ),
                ctx,
            ),
            toCard(
                metric('sync_backlog', '待处理同步积压', cur.reliability.backlogPending, null, cur.reliability.backlogAccounts, {
                    note:
                        cur.reliability.oldestBacklogMs != null
                            ? `最老积压 ${Math.round(cur.reliability.oldestBacklogMs / 1000)} 秒`
                            : '无积压',
                }),
                ctx,
            ),
        )
    } else if (query.view === 'cost') {
        cards.length = 0
        const activeCount = cur.cost.activeAccounts.size
        cards.push(
            toCard(
                metric(
                    'monthly_cost_per_active',
                    '每活跃账号月度成本（元）',
                    cur.cost.totalCny,
                    activeCount > 0 ? activeCount : null,
                    cur.cost.activeAccounts,
                    {
                        unit: '元/活跃账号',
                        missing: cur.cost.missingSources,
                        note: `已知成本合计 ${cur.cost.totalCny} 元${cur.cost.complete ? '' : '；缺失来源：' + cur.cost.missingSources.join(' / ') + '，不补零'}`,
                    },
                ),
                ctx,
            ),
            toCard(
                metric(
                    'organize_per_1000',
                    '每千条整理成本（元）',
                    cur.cost.organizePer1000,
                    cur.cost.organizeProcessedItems > 0 ? cur.cost.organizeProcessedItems : null,
                    cross && participants('organize_items').size < minAccounts ? new Set() : participants('organize_usage'),
                    {
                        unit: '元/千条',
                        note: `按任务去重处理条数 ${cur.cost.organizeProcessedItems} 条（${cur.cost.organizeTasks} 个任务）换算；调用 ${cur.cost.organizeCalls} 次 · 重试 ${cur.cost.aiRetries} · 超时 ${cur.cost.aiTimeouts} · 拒绝 ${cur.cost.aiRejected} · 缓存命中 ${cur.cost.aiCacheHits} · 缺失用量 ${cur.cost.aiMissingUsage}（缺失率 ${cur.cost.aiCalls > 0 ? ((cur.cost.aiMissingUsage / cur.cost.aiCalls) * 100).toFixed(1) + '%' : '暂无'}）；同任务全部尝试含重试`,
                        missing: cur.cost.organizeUnpriced > 0 ? ['ai_pricing'] : undefined,
                    },
                ),
                ctx,
            ),
            toCard(
                metric('byok_usage', 'BYOK 用量（不计官方支出）', cur.cost.byokCalls, null, participants('usage:byok'), {
                    note: `Token ${cur.cost.byokTokens} · 参考费用 ${cur.cost.byokCny != null ? cur.cost.byokCny.toFixed(2) + ' 元' : '暂无'}`,
                }),
                ctx,
            ),
            toCard(metric('local_usage', '本地免费模型调用', cur.cost.localCalls, null, participants('usage:local')), ctx),
            toCard(
                metric('resource_bookmarks', '书签总量', cur.cost.resources.bookmarks, null, new Set(admitted.map(a => a.userId)), {
                    note: `目录 ${cur.cost.resources.folders} · 最大深度 ${cur.cost.resources.maxDepth} · 快照 ${cur.cost.resources.snapshots}（${(cur.cost.resources.snapshotBytes / 1_048_576).toFixed(1)}MB）`,
                }),
                ctx,
            ),
        )
        tables.push({
            id: 'cost_categories',
            title: '月度成本来源',
            columns: ['类别', '金额（元）', '来源', '说明'],
            rows: cur.cost.byCategory.map(c => ({
                key: c.category,
                label: c.category,
                numerator: c.amountCny,
                denominator: null,
                rate: null,
                sample: 1,
                note: c.sources.join(' / '),
            })),
        })
        const missingRatePct =
            cur.cost.aiCalls > 0 ? ((cur.cost.aiMissingUsage / cur.cost.aiCalls) * 100).toFixed(1) + '%' : '暂无样本'
        const unpricedRatePct = cur.cost.aiCalls > 0 ? ((cur.cost.aiUnpriced / cur.cost.aiCalls) * 100).toFixed(1) + '%' : '暂无样本'
        const reliabilityRows = [
            {
                key: 'calls',
                label: '模型调用次数（成功请求）',
                value: cur.cost.aiCalls,
                note: '同任务全部尝试含重试；chat + embeddings',
            },
            {
                key: 'processed_items',
                label: '去重处理条数',
                value: cur.cost.aiProcessedItems,
                note: `关联任务 ${cur.cost.aiTasks} 个（任务×条目去重）`,
            },
            { key: 'retries', label: '重试次数', value: cur.cost.aiRetries, note: '同任务逻辑调用尝试序号 > 1' },
            { key: 'timeouts', label: '超时次数', value: cur.cost.aiTimeouts, note: '供应商/客户端超时终态' },
            { key: 'rejected', label: '审核拒绝次数', value: cur.cost.aiRejected, note: '内容审核拒收（含二分隔离定位的失败尝试）' },
            { key: 'errors', label: '其他失败次数', value: cur.cost.aiErrors, note: '非审核失败/网络错误' },
            {
                key: 'cache_hits',
                label: '缓存命中次数',
                value: cur.cost.aiCacheHits,
                note: '零模型调用的复用（判定缓存/嵌入指纹命中等）',
            },
            {
                key: 'missing_usage',
                label: '用量缺失次数',
                value: cur.cost.aiMissingUsage,
                note: `缺失率 ${missingRatePct}；供应商未返回 usage 字段`,
            },
            {
                key: 'unpriced',
                label: '未定价调用次数',
                value: cur.cost.aiUnpriced,
                note: `未定价率 ${unpricedRatePct}；费用仅计已知部分，不补零`,
            },
            {
                key: 'tokens',
                label: 'Token 总量',
                value: cur.cost.aiBreakdown.reduce((s, r) => s + r.tokens, 0),
                note: '成功调用 usage 汇总',
            },
            {
                key: 'cost',
                label: '已知 AI 费用（元）',
                value: cur.cost.aiBreakdown.reduce((s, r) => s + (r.costCny ?? 0), 0),
                note: '按来源分列，费用缺失不补零',
            },
        ]
        tables.push({
            id: 'ai_reliability',
            title: 'AI 调用稳定性与缺失率',
            columns: ['指标', '数值', '说明'],
            rows: reliabilityRows.map(r => ({
                key: r.key,
                label: r.label,
                numerator: r.value,
                denominator: null,
                rate: null,
                sample: r.value,
                note: r.note,
            })),
        })
        tables.push({
            id: 'ai_cost_split',
            title: '首次整理与日常增量分列（含重试/超时/拒绝/缓存/缺失）',
            columns: ['队列', '费用（元）', '处理条数', '每千条成本（元）', '样本说明'],
            rows: [
                {
                    key: 'first_organize',
                    label: '首次整理',
                    numerator: cur.cost.firstOrganize.costCny,
                    denominator: cur.cost.firstOrganize.items,
                    rate: cur.cost.firstOrganize.per1000,
                    sample: cur.cost.firstOrganize.items,
                    note: `任务 ${cur.cost.firstOrganize.tasks} · 调用 ${cur.cost.firstOrganize.calls} · 重试 ${cur.cost.firstOrganize.retries} · 超时 ${cur.cost.firstOrganize.timeouts} · 拒绝 ${cur.cost.firstOrganize.rejected} · 缓存 ${cur.cost.firstOrganize.cacheHits} · 缺失 ${cur.cost.firstOrganize.missingUsage}${cur.cost.firstOrganize.calls > 0 ? `（${((cur.cost.firstOrganize.missingUsage / cur.cost.firstOrganize.calls) * 100).toFixed(1)}%）` : ''}`,
                },
                {
                    key: 'daily_incremental',
                    label: '日常增量',
                    numerator: cur.cost.dailyIncremental.costCny,
                    denominator: cur.cost.dailyIncremental.items,
                    rate: cur.cost.dailyIncremental.per1000,
                    sample: cur.cost.dailyIncremental.items,
                    note: `任务 ${cur.cost.dailyIncremental.tasks} · 调用 ${cur.cost.dailyIncremental.calls} · 重试 ${cur.cost.dailyIncremental.retries} · 超时 ${cur.cost.dailyIncremental.timeouts} · 拒绝 ${cur.cost.dailyIncremental.rejected} · 缓存 ${cur.cost.dailyIncremental.cacheHits} · 缺失 ${cur.cost.dailyIncremental.missingUsage}${cur.cost.dailyIncremental.calls > 0 ? `（${((cur.cost.dailyIncremental.missingUsage / cur.cost.dailyIncremental.calls) * 100).toFixed(1)}%）` : ''}`,
                },
            ],
        })
        tables.push({
            id: 'cost_ai',
            title: 'AI 用量按成本来源与用途',
            columns: ['成本来源', '用途', '调用', '参考费用（元）', '样本说明'],
            rows: cur.cost.aiBreakdown.map(r => ({
                key: `${r.costSource}:${r.purpose}`,
                label: `${r.costSource} / ${r.purpose}`,
                numerator: r.costCny,
                denominator: null,
                rate: null,
                sample: r.calls,
                note: `Token ${r.tokens} · 处理 ${r.processedItems} 条 · 任务 ${r.tasks} · 重试 ${r.retries} · 超时 ${r.timeouts} · 拒绝 ${r.rejected} · 缓存 ${r.cacheHits} · 缺失 ${r.missingUsage}`,
            })),
        })
    }

    // 去掉非视图卡片（保持聚焦）
    const viewCardIds: Record<AnalyticsView, string[]> = {
        overview: [
            'weekly_active_use',
            'first_experience_60s',
            'week4_retention',
            'organize_correction_7d',
            'inbox_correction_7d',
            'organize_revert_7d',
            'search_open_rate',
            'search_recovery_ms',
            'bookmark_save_reliability',
            'sync_reliability',
            'monthly_cost_per_active',
        ],
        first_use: [
            'onboarding_install',
            'onboarding_connection',
            'onboarding_import',
            'onboarding_import_ok',
            'onboarding_organize',
            'onboarding_result',
            'onboarding_first_open',
            'onboarding_60s',
        ],
        quality: ['organize_correction_7d', 'inbox_correction_7d', 'organize_revert_7d', 'preview_rating', 'inbox_revert_7d'],
        search: ['search_open_rate', 'search_no_open', 'search_zero_result', 'search_recovery_ms'],
        features: [
            'lifecycle_saved',
            'lifecycle_imported',
            'lifecycle_reopen_30d',
            'lifecycle_reopen_90d',
            'lifecycle_dormant',
            'lifecycle_snapshot',
            'lifecycle_summary',
            'lifecycle_before_after',
            'weekly_active_use',
        ],
        reliability: ['op_success', 'api_latency', 'bookmark_save_reliability', 'sync_reliability', 'sync_backlog'],
        cost: ['monthly_cost_per_active', 'organize_per_1000', 'byok_usage', 'local_usage', 'resource_bookmarks'],
    }
    const filteredCards = cards.filter(c => viewCardIds[query.view].includes(c.id))
    // 视图追加表和标准表经过同一个出口。新增表未声明参与者时默认拒绝。
    if (cross) {
        if (sparseOfficial) {
            const i = filteredCards.findIndex(c => c.id === 'monthly_cost_per_active')
            if (i >= 0)
                filteredCards[i] = {
                    id: 'monthly_cost_per_active',
                    title: filteredCards[i]!.title,
                    numerator: null,
                    denominator: null,
                    rate: null,
                    sample: 0,
                    status: 'insufficient',
                }
        }
        if (unsafeSelection) {
            for (const [i, c] of filteredCards.entries())
                filteredCards[i] = {
                    id: c.id,
                    title: c.title,
                    numerator: null,
                    denominator: null,
                    rate: null,
                    sample: 0,
                    status: 'insufficient',
                }
            tables.length = 0
        }
        const protectedTables = new Set(allTables)
        for (const table of tables) {
            if (protectedTables.has(table)) continue
            const group = (key: string) => {
                switch (table.id) {
                    case 'first_use_steps':
                        return 'step:' + key
                    case 'folder_events':
                        return 'folder:' + key
                    case 'lifecycle_detail':
                        return 'reopen_interval'
                    case 'ai_reliability':
                        return 'ai_stat:' + key
                    case 'ai_cost_split':
                        return key === 'first_organize' ? 'split:1' : 'split:0'
                    case 'cost_ai':
                        return 'ai:' + key
                    case 'cost_categories':
                        return key === 'ai_official' && !costInputs.some(c => c.category === key && c.month === cur.cost.month)
                            ? 'usage:official'
                            : 'instance_cost'
                    default:
                        return ''
                }
            }
            const rows = table.rows.filter(
                row => group(row.key) === 'instance_cost' || participants(group(row.key)).size >= minAccounts,
            )
            if (rows.length !== table.rows.length) {
                suppression ??= { reason: 'differential_risk', minGroupAccounts: minAccounts, message: '参与账号不足的分组已隐藏' }
            }
            table.rows = rows.map(({ note, ...row }) => row)
        }
    }

    const notes: string[] = [
        `报表时区 ${tz}（周一开始）；原始分析事件保留 ${ANALYTICS_RAW_RETENTION_DAYS} 天，日汇总保留 ${ANALYTICS_DAILY_RETENTION_MONTHS} 个月。`,
        '账号按自然日跨设备去重；匿名公开站点击不得归给站主，另列不计入账号活跃。',
        '未满观察期样本单列，不进入比率；分母为零显示暂无样本。',
        '跨账号报表每组至少 10 个参与账号，稀疏分组合并/抑制；禁止下钻到个人浏览轨迹。',
    ]
    if (query.scope === 'self') notes.unshift('个人视图：仅展示本人统计；本人可随时停止采集或清除数据。')
    if (!cross && !cur.cost.complete)
        notes.push(`成本数据不完整（缺失：${cur.cost.missingSources.join('、') || '未知'}），仅展示已知部分，不补零。`)

    return {
        metricVersion: ANALYTICS_METRICS_VERSION,
        view: query.view,
        generatedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        reportTimezone: tz,
        range: {
            from: range.from,
            to: range.to,
            compareFrom: range.compareFrom,
            compareTo: range.compareTo,
        },
        filters,
        coverage: coverageBase,
        suppressed: suppression,
        cards: filteredCards,
        tables,
        series: unsafeSelection || !['overview', 'features'].includes(query.view) ? [] : buildSeries(cur, ctx),
        notes,
    }
}

export function parseAnalyticsView(v: unknown): AnalyticsView {
    return typeof v === 'string' && (ANALYTICS_VIEWS as readonly string[]).includes(v) ? (v as AnalyticsView) : 'overview'
}

export { ANALYTICS_DEFAULT_TIMEZONE }

// ==================== 日汇总重算 / 后台聚合入口 ====================

export function rollupAnalyticsDay(store: Store, day: string, opts: { nowIso?: string } = {}): { day: string; rows: number } {
    const tz = reportTimezone(store)
    const bounds = dayBoundsIso(day, tz)
    const nowIso = opts.nowIso ?? new Date().toISOString()
    const asOfMs = Date.parse(nowIso)
    // 原始事件已过期裁剪的日期：已有日汇总时保留，避免“重算”把历史汇总抹成空
    const rawCutoffDay = addDaysKey(dateKeyInTz(nowIso, tz), -(ANALYTICS_RAW_RETENTION_DAYS - 1))
    if (day < rawCutoffDay) {
        const existing = store.listAnalyticsRollups(day, day)
        const rawEvents = store.listAnalyticsEvents({ from: bounds.start, to: bounds.end })
        if (existing.length > 0 && rawEvents.length === 0) {
            return { day, rows: existing.length }
        }
    }
    const rows: Array<{ category: string; dimension?: string; numerator: number; denominator: number; sample: number }> = []

    // 事件按名称/来源/版本/props 分桶（与读取侧 rollup 口径一致）
    rows.push(...eventDimensions(store.listAnalyticsEvents({ from: bounds.start, to: bounds.end })))

    // 落位（创建日）：按任务类型/来源/截断状态分桶
    const placements = store.listAnalyticsPlacements({ from: bounds.start, to: bounds.end })
    const pGroups = new Map<string, { dim: Record<string, unknown>; num: number; den: number; sample: number }>()
    for (const p of placements) {
        const truncated = Boolean(p.truncated_at)
        const dim = { taskKind: p.task_kind, source: p.source, truncated }
        const key = JSON.stringify(dim)
        const g = pGroups.get(key) ?? { dim, num: 0, den: 0, sample: 0 }
        g.sample++
        if (!truncated && p.source !== 'unknown') {
            g.den++
            if (p.corrected_7d === 1 || (p.corrected_at && Date.parse(p.corrected_at) - Date.parse(p.created_at) <= 7 * 86_400_000)) {
                g.num++
            }
        }
        pGroups.set(key, g)
    }
    for (const g of pGroups.values()) {
        rows.push({ category: 'placement', dimension: JSON.stringify(g.dim), numerator: g.num, denominator: g.den, sample: g.sample })
    }

    // 搜索会话（开始日）
    const sessions = store.listAnalyticsSearchSessions({ from: bounds.start, to: bounds.end })
    const sGroups = new Map<string, { dim: Record<string, unknown>; num: number; den: number; sample: number }>()
    for (const s of sessions) {
        const dim = { entry: s.entry, mode: s.mode, outcome: s.outcome ?? 'open' }
        const key = JSON.stringify(dim)
        const g = sGroups.get(key) ?? { dim, num: 0, den: 0, sample: 0 }
        g.sample++
        if (s.ended_at) {
            g.den++
            if (s.opened_at) g.num++
        }
        sGroups.set(key, g)
    }
    for (const g of sGroups.values()) {
        rows.push({
            category: 'search_session',
            dimension: JSON.stringify(g.dim),
            numerator: g.num,
            denominator: g.den,
            sample: g.sample,
        })
    }

    // 整理版本（创建日）——按维度聚合，避免同一天多版本撞日汇总主键
    const versions = store.listOrganizeVersionsForAnalytics(bounds.start, bounds.end)
    const vGroups = new Map<string, { dim: Record<string, unknown>; num: number; den: number }>()
    for (const v of versions) {
        if (v.kind === 'undo' || v.reverts_version_id) continue
        const inbox = (() => {
            try {
                return (JSON.parse(v.actions) as Array<{ meta?: string }>).some(
                    a => typeof a.meta === 'string' && a.meta.startsWith('inbox_'),
                )
            } catch {
                return false
            }
        })()
        const revertAt = v.revert_created_at ? Date.parse(v.revert_created_at) : null
        const reverted7 = v.reverted === 1 && (revertAt === null || revertAt - Date.parse(v.created_at) <= 7 * 86_400_000)
        const dim = { inbox }
        const key = JSON.stringify(dim)
        const g = vGroups.get(key) ?? { dim, num: 0, den: 0 }
        g.den++
        if (reverted7) g.num++
        vGroups.set(key, g)
    }
    for (const g of vGroups.values()) {
        rows.push({
            category: 'version',
            dimension: JSON.stringify(g.dim),
            numerator: g.num,
            denominator: g.den,
            sample: g.den,
        })
    }
    void asOfMs
    store.replaceAnalyticsRollup(day, rows)
    return { day, rows: rows.length }
}

export function runAnalyticsDailyJob(
    store: Store,
    opts: { nowIso?: string; includeOldest?: boolean } = {},
): { settled: number; rolledUp: string[] } {
    const nowIso = opts.nowIso ?? new Date().toISOString()
    const tz = reportTimezone(store)
    const today = dateKeyInTz(nowIso, tz)
    const settled = store.settleAnalyticsPlacements(nowIso)
    // 最近 3 天增量重算（幂等；吸收迟到事件）
    const days = [addDaysKey(today, -2), addDaysKey(today, -1), today].filter(d => d >= '2020-01-01')
    // 90 天前尚未汇总过的旧事件日（每次最多 3 天，限量增量）
    if (opts.includeOldest !== false) {
        const range = store.analyticsEventRange()
        const cutoff = addDaysKey(today, -(ANALYTICS_RAW_RETENTION_DAYS - 1))
        if (range.oldest) {
            const rolled = new Set(store.listAnalyticsRollups('2000-01-01', cutoff).map(r => r.day))
            let d = addDaysKey(today, -ANALYTICS_RAW_RETENTION_DAYS - 6)
            for (let i = 0; i < 14 && days.length < 6; i++) {
                if (d < range.oldest.slice(0, 10)) break
                if (!rolled.has(d)) days.push(d)
                d = addDaysKey(d, 1)
            }
        }
    }
    for (const d of days) rollupAnalyticsDay(store, d, { nowIso })
    return { settled, rolledUp: days }
}
