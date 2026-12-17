/**
 * D213 产品分析与使用反馈 API：
 *  - POST /analytics/events（新契约 + 旧客户端兼容；授权/字段严格过滤）
 *  - GET  /analytics/summary（旧汇总兼容，读旧 events 表，与新指标隔离）
 *  - GET/PATCH /analytics/settings（个人授权、范围预览、保留与失败诊断）
 *  - DELETE /analytics/data（清除本账号分析数据及派生汇总）
 *  - GET /analytics/report（个人/实例视图；跨账号需管理员且小样本保护）
 *  - POST /analytics/rollup、POST /analytics/cost-input（管理员运维/成本来源输入）
 */
import type { Hono } from 'hono'
import {
    ANALYTICS_COUNT_BUCKETS,
    ANALYTICS_DAILY_RETENTION_MONTHS,
    ANALYTICS_FEATURES,
    ANALYTICS_RAW_RETENTION_DAYS,
    ANALYTICS_SEARCH_IDLE_MS,
    ANALYTICS_SOURCES,
    ANALYTICS_VIEWS,
    ANALYTICS_MIN_GROUP_ACCOUNTS,
    type AnalyticsPersonalSettings,
    type AnalyticsView,
} from '@mf/shared'
import { clientKeyOf, type RouteContext } from './context'
import {
    analyticsEnabled,
    analyticsProductCollectionAllowed,
    contentEligible,
    ingestAnalyticsEvents,
    isValidTimeZone,
    recordServerEvent,
    reportTimezone,
    dayDiff,
} from '../services/analytics'
import { buildAnalyticsReport, parseAnalyticsView, rollupAnalyticsDay, runAnalyticsDailyJob } from '../services/analytics-report'

const LEGACY_SUMMARY_NAMES = [
    'bookmark_saved',
    'install',
    'import_completed',
    'stage1_result_viewed',
    'diff_accepted',
    'organize_applied',
    'nav_generated',
    'ntp_enabled',
    'inbox_auto_sorted',
    'snapshot_created',
    'weekly_report_clicked',
]

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function parseDateParam(v: string | undefined): string | null {
    if (!v) return null
    if (!DATE_RE.test(v)) return null
    const t = Date.parse(`${v}T00:00:00Z`)
    if (!Number.isFinite(t)) return null
    return new Date(t).toISOString().slice(0, 10) === v ? v : null
}

export function mountAnalytics(api: Hono, ctx: RouteContext): void {
    const { store, registry, dataDir, adminRequired } = ctx
    const collectionOff = () => !analyticsProductCollectionAllowed()
    const selfhostedGone = () =>
        ({
            error: 'analytics_gone',
            hint: '自建实例已拆除产品分析（D217）；报表在官方运营端',
        }) as const

    // ---------- 事件上报（新契约 + 旧客户端） ----------
    api.post('/analytics/events', async c => {
        // D217：自建（采集闸关闭）安静丢弃，避免旧扩展刷 4xx
        if (collectionOff()) {
            return c.json({ recorded: 0, analyticsRecorded: 0, legacyRecorded: 0, duplicates: 0, rejected: [] })
        }
        let body: unknown
        try {
            body = await c.req.json()
        } catch {
            return c.json({ error: 'invalid_json', hint: '请求体必须是 JSON' }, 400)
        }
        const events = (body as { events?: unknown } | null)?.events
        if (!Array.isArray(events)) {
            return c.json({ error: 'invalid_request', hint: '需要 events 数组' }, 400)
        }
        const res = ingestAnalyticsEvents(store, events)
        if (!res.ok) {
            if (res.error === 'consent_required') {
                return c.json(
                    {
                        error: 'analytics_consent_required',
                        hint: '云端产品分析未同意：请先在「账号与安全」开启分析授权',
                    },
                    403,
                )
            }
            if (res.error === 'batch_too_large') {
                return c.json({ error: 'batch_too_large', hint: '单批事件数量超过上限，请缩小批次后重试' }, 413)
            }
            return c.json({ error: 'invalid_request' }, 400)
        }
        const r = res.result
        if (r.recorded === 0 && r.legacyRecorded === 0 && r.rejected.length > 0 && r.duplicates === 0) {
            // 全部非法：明确可判断的拒收响应（逐项原因）
            return c.json(
                {
                    error: 'events_rejected',
                    hint: '事件字段不符合分析契约或已过期/时钟异常',
                    recorded: 0,
                    duplicates: r.duplicates,
                    rejected: r.rejected,
                },
                400,
            )
        }
        return c.json({
            recorded: r.recorded + r.legacyRecorded,
            analyticsRecorded: r.recorded,
            legacyRecorded: r.legacyRecorded,
            duplicates: r.duplicates,
            rejected: r.rejected,
        })
    })

    // ---------- 旧汇总兼容（仅旧 events 表，与新指标隔离） ----------
    api.get('/analytics/summary', c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        if (!analyticsEnabled(store)) {
            return c.json(
                { error: 'analytics_consent_required', hint: '云端产品分析未同意：请先在「账号与安全」开启' },
                403,
            )
        }
        return c.json(store.countEventsGrouped(LEGACY_SUMMARY_NAMES))
    })

    // ---------- 云端同意设置（D217：无管理台七视图；自建采集闸关闭时只读说明） ----------
    api.get('/analytics/settings', c => {
        if (collectionOff()) {
            const body: AnalyticsPersonalSettings = {
                enabled: false,
                updatedAt: null,
                categories: { product_usage: false, reliability: false, cost_capacity: false },
                officialSharing: false,
                officialSharingNote: '自建实例已拆除产品分析（D217），不采集不上报。',
                reportTimezone: 'UTC',
                rawRetentionDays: ANALYTICS_RAW_RETENTION_DAYS,
                dailyRetentionMonths: ANALYTICS_DAILY_RETENTION_MONTHS,
                minGroupAccounts: ANALYTICS_MIN_GROUP_ACCOUNTS,
                searchIdleMs: ANALYTICS_SEARCH_IDLE_MS,
                dataSummary: {
                    events: 0,
                    placements: 0,
                    searchSessions: 0,
                    bookmarkOpens: 0,
                    anonymousClicks: 0,
                    dailyRollups: 0,
                    oldest: null,
                    newest: null,
                    note: '自建无分析数据。',
                },
                failures: {},
                pending: { queued: 0, note: '自建不采集。' },
            }
            return c.json(body)
        }
        const consent = store.getAnalyticsConsent()
        const range = store.analyticsEventRange()
        const summary = {
            events: range.events,
            placements: store.placementCount(),
            searchSessions: store.searchSessionCount(),
            bookmarkOpens: store.bookmarkOpenFactCount(),
            anonymousClicks: store.anonymousClickTotal(),
            dailyRollups: store.listAnalyticsRollups().length,
            oldest: range.oldest,
            newest: range.newest,
            note: '仅在同意后采集本账号聚合数据；已合并日汇总无法拆分。报表在运营端。',
        }
        const body: AnalyticsPersonalSettings = {
            enabled: consent.enabled,
            updatedAt: consent.updatedAt,
            categories: consent.categories,
            officialSharing: false,
            officialSharingNote: '云端周期聚合上报官方运营；禁传内容字段。管理台不提供产品分析仪表盘。',
            reportTimezone: reportTimezone(store),
            rawRetentionDays: ANALYTICS_RAW_RETENTION_DAYS,
            dailyRetentionMonths: ANALYTICS_DAILY_RETENTION_MONTHS,
            minGroupAccounts: ANALYTICS_MIN_GROUP_ACCOUNTS,
            searchIdleMs: ANALYTICS_SEARCH_IDLE_MS,
            dataSummary: summary,
            failures: store.analyticsFailures(),
            pending: {
                queued: 0,
                note: '待发队列在浏览器本地；退出或撤回同意时清理。',
            },
        }
        return c.json(body)
    })

    api.patch('/analytics/settings', async c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        const body = (await c.req.json().catch(() => ({}))) as {
            enabled?: unknown
            reportTimezone?: unknown
            categories?: Partial<{ product_usage: boolean; reliability: boolean; cost_capacity: boolean }>
        }
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
            return c.json({ error: 'invalid_enabled', hint: 'enabled 必须是布尔值' }, 400)
        }
        if (body.reportTimezone !== undefined) {
            if (typeof body.reportTimezone !== 'string' || !isValidTimeZone(body.reportTimezone)) {
                return c.json({ error: 'invalid_timezone', hint: '需为 IANA 时区名，例如 UTC 或 Asia/Shanghai' }, 400)
            }
            store.setPref('analytics_timezone', body.reportTimezone)
        }
        if (body.enabled !== undefined || body.categories !== undefined) {
            const prev = store.getAnalyticsConsent()
            const nextEnabled = body.enabled !== undefined ? body.enabled : prev.enabled
            const next = store.setAnalyticsConsent(nextEnabled, body.categories)
            if (prev.enabled !== next.enabled || JSON.stringify(prev.categories) !== JSON.stringify(next.categories)) {
                store.audit(
                    'analytics.consent_changed',
                    next.enabled
                        ? `开启云端分析授权（usage=${next.categories.product_usage} reliability=${next.categories.reliability} cost=${next.categories.cost_capacity}）`
                        : '关闭云端分析授权（停止采集）',
                    clientKeyOf(c),
                )
            }
            return c.json({
                ok: true,
                enabled: next.enabled,
                updatedAt: next.updatedAt,
                categories: next.categories,
                reportTimezone: reportTimezone(store),
                officialSharing: false,
            })
        }
        return c.json({
            ok: true,
            reportTimezone: reportTimezone(store),
            enabled: store.getAnalyticsConsent().enabled,
            categories: store.getAnalyticsConsent().categories,
        })
    })

    api.delete('/analytics/data', c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        const cleared = store.clearAnalyticsData()
        store.audit(
            'analytics.data_cleared',
            `清除本账号分析数据：事件 ${cleared.events} · 落位 ${cleared.placements} · 搜索会话 ${cleared.searchSessions} · 日汇总 ${cleared.rollups}`,
            clientKeyOf(c),
        )
        return c.json({ ok: true, cleared })
    })


    // ---------- 内容相关事件（summary_viewed 等）：服务端按内容策略判定后才记录 ----------
    api.post('/analytics/content-event', async c => {
        if (collectionOff()) return c.json({ recorded: false, excluded: true })
        if (!analyticsEnabled(store)) {
            return c.json(
                { error: 'analytics_consent_required', hint: '云端产品分析未同意：请先在「账号与安全」开启' },
                403,
            )
        }
        const body = (await c.req.json().catch(() => ({}))) as {
            name?: unknown
            bookmarkId?: unknown
            props?: unknown
        }
        if (body.name !== 'summary_viewed') {
            return c.json({ error: 'invalid_event_name', hint: '仅支持 summary_viewed' }, 400)
        }
        if (typeof body.bookmarkId !== 'string' || !body.bookmarkId) {
            return c.json({ error: 'bookmark_id_required' }, 400)
        }
        const bm = store.getBookmark(body.bookmarkId)
        if (!bm) return c.json({ error: 'not_found' }, 404)
        if (!contentEligible(store, bm)) {
            // 私密/隐私域/策略异常：不产生分析记录，响应不泄露具体规则
            return c.json({ recorded: false, excluded: true })
        }
        const propsRaw = (body.props && typeof body.props === 'object' ? body.props : {}) as Record<string, unknown>
        const ok = recordServerEvent(
            store,
            'summary_viewed',
            {
                expanded: propsRaw.expanded === true,
                surface: ['library', 'materials', 'other'].includes(String(propsRaw.surface))
                    ? String(propsRaw.surface)
                    : 'library',
            },
            { surface: 'web', requireContentPolicy: true },
        )
        return c.json({ recorded: ok, excluded: false })
    })

    // ---------- 报表（D217：管理台已撤；云端暂保留计算供迁移/测试，自建 410） ----------
    api.get('/analytics/report', async c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        const rawScope = c.req.query('scope') ?? 'self'
        if (rawScope !== 'self' && rawScope !== 'instance') {
            return c.json({ error: 'invalid_scope', hint: 'scope 只能是 self 或 instance' }, 400)
        }
        if (rawScope === 'instance') {
            const denied = adminRequired(c)
            if (denied) return denied
        } else if (!analyticsEnabled(store)) {
            return c.json(
                { error: 'analytics_consent_required', hint: '云端产品分析未同意：请先在「账号与安全」开启' },
                403,
            )
        }
        const viewResult = parseAnalyticsViewQuery(c.req.query('view'))
        if (!viewResult) return c.json({ error: 'invalid_view', hint: `view 需为 ${ANALYTICS_VIEWS.join(' / ')}` }, 400)
        const rawFrom = c.req.query('from')
        const rawTo = c.req.query('to')
        const from = rawFrom ? parseDateParam(rawFrom) : null
        const to = rawTo ? parseDateParam(rawTo) : null
        if ((rawFrom && !from) || (rawTo && !to)) {
            return c.json({ error: 'invalid_date', hint: '日期格式需为 YYYY-MM-DD' }, 400)
        }
        if (from && to && from > to) {
            return c.json({ error: 'invalid_date_range', hint: '开始日期不能晚于结束日期' }, 400)
        }
        if (from && to && dayDiff(from, to) > 366) {
            return c.json({ error: 'date_range_too_large', hint: '单次查询日期范围最多 366 天' }, 400)
        }
        const compareRaw = c.req.query('compare') ?? 'previous'
        if (compareRaw !== 'previous' && compareRaw !== 'none') {
            return c.json({ error: 'invalid_compare', hint: 'compare 需为 previous 或 none' }, 400)
        }
        const sourceRaw = c.req.query('source') || null
        if (sourceRaw && !(ANALYTICS_SOURCES as readonly string[]).includes(sourceRaw)) {
            return c.json({ error: 'invalid_filter', hint: 'source 筛选值无效' }, 400)
        }
        const versionRaw = c.req.query('version') || null
        if (versionRaw && !/^[A-Za-z0-9._+-]{1,32}$/.test(versionRaw)) {
            return c.json({ error: 'invalid_filter', hint: 'version 筛选值无效' }, 400)
        }
        const scaleRaw = c.req.query('scale') || null
        if (scaleRaw && !(ANALYTICS_COUNT_BUCKETS as readonly string[]).includes(scaleRaw)) {
            return c.json({ error: 'invalid_filter', hint: 'scale 筛选值无效' }, 400)
        }
        const deploymentRaw = c.req.query('deployment') || null
        if (deploymentRaw && !/^[a-z0-9_-]{1,32}$/.test(deploymentRaw)) {
            return c.json({ error: 'invalid_filter', hint: 'deployment 筛选值无效' }, 400)
        }
        try {
            const report = await buildAnalyticsReport(
                { store, registry, dataDir },
                {
                    view: viewResult,
                    scope: rawScope,
                    from: from ?? '',
                    to: to ?? '',
                    compare: compareRaw,
                    source: sourceRaw,
                    version: versionRaw,
                    scale: scaleRaw,
                    deployment: deploymentRaw,
                    nowIso: c.req.query('asOf') && !Number.isNaN(Date.parse(c.req.query('asOf')!)) ? c.req.query('asOf')! : undefined,
                },
            )
            return c.json(report)
        } catch (err) {
            if (String(err).includes('invalid_date_range')) {
                return c.json({ error: 'invalid_date_range', hint: '开始日期不能晚于结束日期' }, 400)
            }
            console.error('[analytics] report failed:', String(err).slice(0, 200))
            return c.json({ error: 'report_failed', hint: '报表计算失败，请稍后重试' }, 500)
        }
    })

    // 管理员运维：立即结算落位并重算日汇总（幂等）
    api.post('/analytics/rollup', async c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        const denied = adminRequired(c)
        if (denied) return denied
        const body = (await c.req.json().catch(() => ({}))) as { day?: unknown }
        if (typeof body.day === 'string') {
            if (!parseDateParam(body.day)) return c.json({ error: 'invalid_date' }, 400)
            const r = rollupAnalyticsDay(store, body.day)
            return c.json({ ok: true, ...r })
        }
        const r = runAnalyticsDailyJob(store)
        return c.json({ ok: true, ...r })
    })

    // 管理员输入实例级成本来源（存储/带宽/分摊；AI 官方成本可由账本派生）
    api.post('/analytics/cost-input', async c => {
        if (collectionOff()) return c.json(selfhostedGone(), 410)
        const denied = adminRequired(c)
        if (denied) return denied
        const body = (await c.req.json().catch(() => ({}))) as {
            month?: unknown
            category?: unknown
            source?: unknown
            amountCny?: unknown
            complete?: unknown
        }
        if (typeof body.month !== 'string' || !/^\d{4}-\d{2}$/.test(body.month)) {
            return c.json({ error: 'invalid_month', hint: 'month 需为 YYYY-MM' }, 400)
        }
        const categories = ['ai_official', 'storage', 'bandwidth', 'allocated']
        if (typeof body.category !== 'string' || !categories.includes(body.category)) {
            return c.json({ error: 'invalid_category', hint: `category 需为 ${categories.join(' / ')}` }, 400)
        }
        if (typeof body.source !== 'string' || !/^[A-Za-z0-9._-]{1,40}$/.test(body.source)) {
            return c.json({ error: 'invalid_source', hint: 'source 需为短标识（不含自由文本）' }, 400)
        }
        if (typeof body.amountCny !== 'number' || !Number.isFinite(body.amountCny) || body.amountCny < 0) {
            return c.json({ error: 'invalid_amount', hint: 'amountCny 需为非负数' }, 400)
        }
        store.upsertAnalyticsCostInput({
            month: body.month,
            category: body.category,
            source: body.source,
            amountCny: body.amountCny,
            complete: body.complete !== false,
        })
        return c.json({ ok: true })
    })
}

function parseAnalyticsViewQuery(v: string | undefined): AnalyticsView | null {
    if (!v) return 'overview'
    return (ANALYTICS_VIEWS as readonly string[]).includes(v) ? (v as AnalyticsView) : null
}

// 显式引用确保工具函数/常量被使用（按需扩展视图时保持导出）
void ANALYTICS_FEATURES
void parseAnalyticsView
