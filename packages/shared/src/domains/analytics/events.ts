/**
 * D213 版本化分析事件字典（schemaVersion = 1）。
 *
 * 契约目标：
 *  - 每个事件逐项声明枚举、范围、必填字段；未知字段直接拒绝（禁止自由文本 props）。
 *  - 载荷绝不携带 URL / 域名 / 标题 / 目录名 / 正文 / 搜索词 / 提示词 / 模型原文 / 自定义模型名 /
 *    密钥 / 邮箱 / IP / 完整 UA / 原始错误或堆栈。
 *  - 账号由服务端鉴权上下文确定；eventId 随机且只指向本次事件；业务关联键只留本实例用户库。
 *  - 所有预算、分桶、重试与保留常量在此集中命名，写明依据。
 */
import { z } from 'zod'

export const ANALYTICS_SCHEMA_VERSION = 1 as const
export const ANALYTICS_METRICS_VERSION = 'd213-v1' as const

/** 高基数小样本保护：跨账号报表每组至少 10 个参与账号（产品负责人 2026-12-16 拍板） */
export const ANALYTICS_MIN_GROUP_ACCOUNTS = 10
/** 原始分析事件保留 90 天；日汇总保留 13 个月 */
export const ANALYTICS_RAW_RETENTION_DAYS = 90
export const ANALYTICS_DAILY_RETENTION_MONTHS = 13
/** 短期关联键（自动落位 / 搜索会话）结算后最多再留 30 天，到期清理 */
export const ANALYTICS_LINK_RETENTION_DAYS = 30
/** 搜索会话空闲结束阈值：区分两次找回意图（D213 §5 归因细节） */
export const ANALYTICS_SEARCH_IDLE_MS = 5 * 60_000
/** 事件时间允许的未来偏移（吸收弱网/时钟漂移；超过则拒收为 clock_skew） */
export const ANALYTICS_MAX_FUTURE_MS = 5 * 60_000
/** 事件批大小上限（客户端单批上限 + 服务端硬限制） */
export const ANALYTICS_MAX_BATCH = 100
/** 客户端队列上限与重试预算（有界、单并发、限次退避） */
export const ANALYTICS_CLIENT_QUEUE_MAX = 200
export const ANALYTICS_CLIENT_MAX_ATTEMPTS = 5
export const ANALYTICS_CLIENT_BASE_BACKOFF_MS = 2_000
export const ANALYTICS_CLIENT_MAX_BACKOFF_MS = 5 * 60_000
export const ANALYTICS_CLIENT_MAX_AGE_MS = 7 * 86_400_000
/** 报表默认时区与周起始（周一） */
export const ANALYTICS_DEFAULT_TIMEZONE = 'UTC'
export const ANALYTICS_WEEK_STARTS_ON_MONDAY = true

/** 产品目标对照线（D213 §5） */
export const ANALYTICS_TARGETS = {
    firstExperienceWithin60s: 0.4,
    week4Retention: 0.2,
    organizeVersionRevert7dMax: 0.3,
    inboxVersionRevert7dMax: 0.2,
} as const

export const ANALYTICS_COUNT_BUCKETS = ['0', '1_9', '10_99', '100_499', '500_1999', '2000_plus'] as const
export const ANALYTICS_DURATION_BUCKETS = ['0_1s', '1_10s', '10_60s', '1_5m', '5m_plus'] as const
export const ANALYTICS_SIZE_BUCKETS = ['lt1mb', '1_5mb', '5_plus'] as const

export type CountBucket = (typeof ANALYTICS_COUNT_BUCKETS)[number]
export type DurationBucket = (typeof ANALYTICS_DURATION_BUCKETS)[number]
export type SizeBucket = (typeof ANALYTICS_SIZE_BUCKETS)[number]

export function countBucket(n: number | null | undefined): CountBucket {
    const v = Number.isFinite(n) ? Math.max(0, Math.trunc(Number(n))) : 0
    if (v === 0) return '0'
    if (v <= 9) return '1_9'
    if (v <= 99) return '10_99'
    if (v <= 499) return '100_499'
    if (v <= 1999) return '500_1999'
    return '2000_plus'
}

export function durationBucket(ms: number | null | undefined): DurationBucket {
    const v = Number.isFinite(ms) ? Math.max(0, Number(ms)) : 0
    if (v <= 1_000) return '0_1s'
    if (v <= 10_000) return '1_10s'
    if (v <= 60_000) return '10_60s'
    if (v <= 300_000) return '1_5m'
    return '5m_plus'
}

export function sizeBucket(bytes: number | null | undefined): SizeBucket {
    const v = Number.isFinite(bytes) ? Math.max(0, Number(bytes)) : 0
    if (v < 1_048_576) return 'lt1mb'
    if (v <= 5 * 1_048_576) return '1_5mb'
    return '5_plus'
}

export const ANALYTICS_SURFACES = [
    'extension',
    'welcome',
    'popup',
    'newtab',
    'web',
    'library',
    'navsite',
    'server',
    'api',
] as const
export type AnalyticsSurface = (typeof ANALYTICS_SURFACES)[number]

export const ANALYTICS_SOURCES = ['rule', 'user_rule', 'prototype', 'vector', 'model', 'mixed', 'unknown'] as const
export type AnalyticsSource = (typeof ANALYTICS_SOURCES)[number]

export const ANALYTICS_FEATURES = [
    'startpage',
    'nav_create',
    'nav_publish',
    'inbox_auto_sort',
    'reorganize',
    'material_convert',
    'material_read',
    'snapshot',
    'link_check',
    'link_process',
    'merge',
    'undo',
    'mcp_call',
    'webhook_config',
    'webhook_delivery',
] as const
export type AnalyticsFeature = (typeof ANALYTICS_FEATURES)[number]

export const ANALYTICS_ERROR_CODES = [
    'network',
    'timeout',
    'unauthorized',
    'forbidden',
    'not_found',
    'conflict',
    'invalid',
    'rate_limited',
    'server_error',
    'privacy_blocked',
    'offline',
    'other',
] as const
export type AnalyticsErrorCode = (typeof ANALYTICS_ERROR_CODES)[number]

export const ANALYTICS_ROUTE_TEMPLATES = [
    '/api/v1/bookmarks',
    '/api/v1/bookmarks/:id',
    '/api/v1/bookmarks/:id/click',
    '/api/v1/organize/sessions',
    '/api/v1/organize/tasks',
    '/api/v1/organize/rollback/:id',
    '/api/v1/search/unified',
    '/api/v1/inbox/process',
    '/api/v1/snapshots',
    '/api/v1/snapshots/:id/view',
    '/api/v1/sync/apply',
    '/api/v1/import',
    '/api/v1/nav/sites',
    '/api/v1/analytics/events',
    'other',
] as const
export type AnalyticsRouteTemplate = (typeof ANALYTICS_ROUTE_TEMPLATES)[number]

/** 禁止出现在任何分析载荷中的自由文本/标识字段名（用于给出可诊断的拒收原因） */
export const ANALYTICS_FORBIDDEN_KEYS = [
    'url',
    'urls',
    'url_raw',
    'url_canonical',
    'domain',
    'host',
    'hostname',
    'title',
    'folder',
    'folder_name',
    'folder_path',
    'path',
    'content',
    'body',
    'text',
    'snapshot',
    'query',
    'q',
    'search',
    'search_term',
    'prompt',
    'message',
    'model',
    'model_name',
    'api_key',
    'token',
    'secret',
    'password',
    'email',
    'ip',
    'user_agent',
    'ua',
    'error',
    'stack',
    'response',
    'raw',
] as const

const EVENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const VERSION_RE = /^[A-Za-z0-9._+-]{1,32}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

const eventIdSchema = z.string().regex(EVENT_ID_RE, 'invalid_event_id')
const occurredAtSchema = z.string().regex(ISO_RE, 'invalid_occurred_at')
const versionSchema = z.string().regex(VERSION_RE, 'invalid_version')
const surfaceSchema = z.enum(ANALYTICS_SURFACES)
const countBucketSchema = z.enum(ANALYTICS_COUNT_BUCKETS)
const durationBucketSchema = z.enum(ANALYTICS_DURATION_BUCKETS)
const sizeBucketSchema = z.enum(ANALYTICS_SIZE_BUCKETS)
const sourceSchema = z.enum(ANALYTICS_SOURCES)
const confidenceSchema = z.enum(['low', 'mid', 'high', 'unknown'])
const reasonSchema = z.enum(['ok', 'other'])
const nonNegInt = (max: number) => z.number().int().min(0).max(max)

const common = {
    schemaVersion: z.literal(ANALYTICS_SCHEMA_VERSION),
    eventId: eventIdSchema,
    occurredAt: occurredAtSchema,
    surface: surfaceSchema,
    appVersion: versionSchema,
}

/** 单一事件 props 严格 schema（.strict() 拒绝任何自由字段） */
const propsSchemas = {
    install: z.object({ source: z.enum(['store', 'sideload', 'unknown']).optional() }).strict(),
    onboarding_viewed: z.object({ step: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]) }).strict(),
    connection_result: z
        .object({
            ok: z.boolean(),
            method: z.enum(['popup', 'welcome', 'admin', 'auto', 'token', 'unknown']),
            reason: z
                .enum(['unauthorized', 'network', 'timeout', 'invalid_response', 'server_error', 'other'])
                .optional(),
        })
        .strict(),
    import_started: z
        .object({
            source: z.enum(['tree', 'file', 'api', 'other']),
            scope: z.enum(['all', 'bar', 'other', 'unknown']),
            scale: countBucketSchema,
        })
        .strict(),
    import_completed: z
        .object({
            importId: z.string().uuid().optional(),
            source: z.enum(['tree', 'file', 'api', 'other']),
            scale: countBucketSchema,
            imported: countBucketSchema,
            skipped: countBucketSchema,
            invalid: countBucketSchema,
            ok: z.boolean(),
            durationMs: nonNegInt(86_400_000),
            reason: z.enum(['unauthorized', 'invalid', 'network', 'partial', 'other']).optional(),
        })
        .strict(),
    organize_completed: z
        .object({
            trigger: z.enum(['welcome', 'manual', 'folder', 'library', 'inbox', 'other']),
            ok: z.boolean(),
            durationMs: nonNegInt(86_400_000),
            applied: countBucketSchema,
            moved: countBucketSchema,
            source: sourceSchema,
            strategyVersion: versionSchema.optional(),
            reason: z.enum(['no_llm', 'conflict', 'privacy', 'network', 'other']).optional(),
        })
        .strict(),
    result_viewed: z
        .object({
            importId: z.string().uuid().optional(),
            stage: z.enum(['import', 'organize', 'result']),
            visible: z.boolean(),
            first: z.boolean(),
            elapsedMs: nonNegInt(86_400_000).optional(),
            imported: z.boolean(),
            organized: z.boolean(),
        })
        .strict(),
    first_open: z.object({ surface: surfaceSchema }).strict(),
    placement_applied: z
        .object({
            placementId: eventIdSchema.optional(),
            source: sourceSchema,
            taskKind: z.enum(['organize', 'inbox']),
            createdFolder: z.boolean(),
            batchSize: countBucketSchema,
            strategyVersion: versionSchema.optional(),
            confidenceBand: confidenceSchema,
        })
        .strict(),
    placement_corrected: z
        .object({
            source: sourceSchema,
            taskKind: z.enum(['organize', 'inbox']),
            correctionKind: z.enum(['manual_move', 'manual_return']),
            within24h: z.boolean(),
            within7d: z.boolean(),
        })
        .strict(),
    version_reverted: z
        .object({
            kind: z.enum(['organize', 'inbox', 'other']),
            within7d: z.boolean(),
            ageHoursBucket: z.enum(['0_24', '24_168', 'gt168', 'unknown']),
        })
        .strict(),
    preview_rated: z
        .object({
            rating: z.enum(['agree', 'disagree']),
            source: sourceSchema,
            confidenceBand: confidenceSchema,
        })
        .strict(),
    folder_changed: z
        .object({
            action: z.enum(['renamed', 'merged', 'deleted']),
            trigger: z.enum(['manual', 'auto']),
            count: countBucketSchema,
        })
        .strict(),
    material_lifecycle: z
        .object({
            action: z.enum(['convert', 'restore', 'dismiss', 'read']),
            surface: z.enum(['web', 'extension', 'newtab', 'api', 'other']),
        })
        .strict(),
    search_completed: z
        .object({
            sessionId: eventIdSchema,
            entry: z.enum(['newtab', 'palette', 'library', 'popup', 'nav', 'web', 'other']),
            mode: z.enum(['keyword', 'semantic', 'hybrid']),
            resultCount: countBucketSchema,
            queryChanges: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
            elapsedMs: nonNegInt(600_000),
            outcome: z.enum(['ok', 'error', 'aborted']),
        })
        .strict(),
    search_opened: z
        .object({
            sessionId: eventIdSchema,
            rank: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
            rankBucket: z.enum(['1', '2_3', '4_10', '11_plus']),
            elapsedMs: nonNegInt(600_000),
            targetKind: z.enum(['bookmark', 'material', 'folder', 'snapshot', 'other']),
        })
        .strict(),
    search_ended: z
        .object({
            sessionId: eventIdSchema,
            outcome: z.enum(['opened', 'no_open', 'zero_result', 'error', 'aborted', 'unknown']),
            idleTimeout: z.boolean(),
        })
        .strict(),
    bookmark_saved: z
        .object({
            surface: z.enum(['popup', 'web', 'newtab', 'extension', 'api', 'other']),
            persisted: z.boolean(),
            duplicate: z.boolean(),
            durationMs: nonNegInt(600_000).optional(),
            reason: z.enum(['unauthorized', 'invalid', 'privacy', 'network', 'other']).optional(),
        })
        .strict(),
    bookmark_opened: z
        .object({
            surface: z.enum(['newtab', 'web', 'library', 'popup', 'nav', 'search', 'other']),
            source: z.enum(['top', 'search', 'library', 'nav', 'other']),
        })
        .strict(),
    snapshot_viewed: z
        .object({
            format: z.enum(['mhtml', 'html', 'other']),
            ok: z.boolean(),
            size: sizeBucketSchema,
        })
        .strict(),
    summary_viewed: z
        .object({
            expanded: z.boolean(),
            surface: z.enum(['library', 'materials', 'other']),
        })
        .strict(),
    feature_used: z
        .object({
            feature: z.enum(ANALYTICS_FEATURES),
            trigger: z.enum(['auto', 'manual', 'other']),
        })
        .strict(),
    operation_finished: z
        .object({
            kind: z.enum([
                'extension_start',
                'connect',
                'popup_save',
                'sync',
                'import',
                'organize',
                'extract',
                'snapshot',
                'favicon',
                'home_load',
                'library_load',
                'api',
            ]),
            ok: z.boolean(),
            durationMs: nonNegInt(600_000),
            errorCode: z.enum(ANALYTICS_ERROR_CODES).optional(),
            routeTemplate: z.enum(ANALYTICS_ROUTE_TEMPLATES).optional(),
            fallback: z.boolean().optional(),
        })
        .strict(),
    sync_converged: z
        .object({
            direction: z.enum(['push', 'pull', 'both']),
            opKind: z.enum(['create', 'update', 'move', 'delete', 'mixed', 'other']),
            ok: z.boolean(),
            durationMs: nonNegInt(600_000),
            backlog: countBucketSchema,
            errorCode: z.enum(ANALYTICS_ERROR_CODES).optional(),
        })
        .strict(),
    daily_queue_snapshot: z
        .object({
            pending: countBucketSchema,
            oldestAgeBucket: durationBucketSchema,
            failed: countBucketSchema,
        })
        .strict(),
    resource_daily: z
        .object({
            bookmarks: countBucketSchema,
            folders: countBucketSchema,
            depth: countBucketSchema,
            dailyNew: countBucketSchema,
            devices: countBucketSchema,
            snapshots: countBucketSchema,
            snapshotSize: sizeBucketSchema,
            dbSize: sizeBucketSchema,
            iconsSize: sizeBucketSchema,
            monthlyGrowth: countBucketSchema,
            inactiveAccounts: countBucketSchema,
        })
        .strict(),
} as const

export type AnalyticsEventName = keyof typeof propsSchemas
export const ANALYTICS_EVENT_NAMES = Object.keys(propsSchemas) as AnalyticsEventName[]

export const analyticsEventSchemas = Object.fromEntries(
    (Object.keys(propsSchemas) as AnalyticsEventName[]).map(name => [
        name,
        z
            .object({
                ...common,
                name: z.literal(name),
                props: propsSchemas[name],
            })
            .strict(),
    ]),
) as unknown as Record<AnalyticsEventName, z.ZodTypeAny>

export type AnalyticsEventOf<K extends AnalyticsEventName> = {
    schemaVersion: typeof ANALYTICS_SCHEMA_VERSION
    eventId: string
    name: K
    occurredAt: string
    surface: AnalyticsSurface
    appVersion: string
    props: z.infer<(typeof propsSchemas)[K]>
}
export type AnalyticsEvent = { [K in AnalyticsEventName]: AnalyticsEventOf<K> }[AnalyticsEventName]

export type AnalyticsEventValidationError =
    | 'invalid_envelope'
    | 'invalid_event_name'
    | 'forbidden_field'
    | 'invalid_fields'
    | 'invalid_timestamp'

export type AnalyticsEventValidationResult =
    | { ok: true; event: AnalyticsEvent }
    | { ok: false; code: AnalyticsEventValidationError; fields?: string[] }

function findForbiddenKey(value: unknown, depth = 0): string | null {
    if (depth > 6 || value === null || typeof value !== 'object') return null
    if (Array.isArray(value)) {
        for (const v of value) {
            const hit = findForbiddenKey(v, depth + 1)
            if (hit) return hit
        }
        return null
    }
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if ((ANALYTICS_FORBIDDEN_KEYS as readonly string[]).includes(k.toLowerCase())) return k
        const hit = findForbiddenKey(v, depth + 1)
        if (hit) return hit
    }
    return null
}

const LEGACY_EVENT_NAMES = [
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
    'browser_reordered',
] as const
export type LegacyEventName = (typeof LEGACY_EVENT_NAMES)[number]
export const ANALYTICS_LEGACY_EVENT_NAMES = LEGACY_EVENT_NAMES as readonly string[]

/**
 * 校验新契约事件或旧客户端事件。
 * 旧客户端（无 schemaVersion）只允许已知旧事件名，props 仅接受有限标量且执行同一禁传字段过滤；
 * 返回 `legacy` 标记，由服务端写入旧 `events` 表，与新指标隔离。
 */
export function validateAnalyticsEvent(raw: unknown): AnalyticsEventValidationResult | (
    | { ok: true; legacy: { name: LegacyEventName; props: Record<string, string | number | boolean | null> } }
    | { ok: false; code: AnalyticsEventValidationError; fields?: string[] }
) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, code: 'invalid_envelope' }
    }
    const obj = raw as Record<string, unknown>
    const forbidden = findForbiddenKey(obj)
    if (forbidden) return { ok: false, code: 'forbidden_field', fields: [forbidden] }

    if (!('schemaVersion' in obj)) {
        const name = obj.name
        if (typeof name !== 'string' || !ANALYTICS_LEGACY_EVENT_NAMES.includes(name)) {
            return { ok: false, code: 'invalid_event_name' }
        }
        const propsRaw = obj.props
        if (propsRaw !== undefined && (typeof propsRaw !== 'object' || propsRaw === null || Array.isArray(propsRaw))) {
            return { ok: false, code: 'invalid_fields', fields: ['props'] }
        }
        const props: Record<string, string | number | boolean | null> = {}
        for (const [k, v] of Object.entries((propsRaw as Record<string, unknown> | undefined) ?? {})) {
            if (v === undefined) continue
            if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                if (typeof v === 'string' && v.length > 80) {
                    return { ok: false, code: 'invalid_fields', fields: [k] }
                }
                props[k] = v as string | number | boolean | null
            } else {
                return { ok: false, code: 'invalid_fields', fields: [k] }
            }
        }
        return { ok: true, legacy: { name: name as LegacyEventName, props } }
    }

    const name = obj.name
    if (typeof name !== 'string' || !(name in propsSchemas)) {
        return { ok: false, code: 'invalid_event_name' }
    }
    if (typeof obj.occurredAt === 'string' && Number.isNaN(Date.parse(obj.occurredAt))) {
        return { ok: false, code: 'invalid_timestamp' }
    }
    const schema = analyticsEventSchemas[name as AnalyticsEventName]
    const parsed = schema.safeParse(obj)
    if (!parsed.success) {
        const fields = parsed.error.issues.map(i => i.path.join('.')).filter(Boolean)
        return { ok: false, code: 'invalid_fields', fields: [...new Set(fields)].slice(0, 8) }
    }
    return { ok: true, event: parsed.data as AnalyticsEvent }
}

/** 事件名称 → 是否内容相关（用于隐私策略前置判定的统一分类） */
export const ANALYTICS_CONTENT_EVENTS = new Set<AnalyticsEventName>([
    'placement_applied',
    'placement_corrected',
    'search_completed',
    'search_opened',
    'search_ended',
    'bookmark_saved',
    'bookmark_opened',
    'snapshot_viewed',
    'summary_viewed',
    'material_lifecycle',
])

export function isKnownAnalyticsEventName(name: string): name is AnalyticsEventName {
    return name in propsSchemas
}
