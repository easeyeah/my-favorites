/**
 * D214 云端权益服务（公开核心侧）：
 *  - 自建实现恒放行、不调用运营系统；
 *  - 云端实现通过内部运营协议读取权益快照，缓存有效期内可抵御运营服务短暂不可用；
 *  - 写入/配额/官方 AI 预留的实际消耗点统一收口在这里（routes/services 只调用决策结果）；
 *  - 到期/超额不删除数据、不向浏览器传播删除，查看与导出永远放行。
 */
import { firstImportAt } from './import-trial'
import { randomUUID } from 'node:crypto'
import {
    ENTITLEMENT_ERROR_CODES,
    type DeploymentKind,
    type EntitlementSnapshot,
} from '@mf/shared'
import type { Registry } from '../db/registry'
import { OpsClient, OpsError } from './ops-client'
import type {
    OpsAiReconcileResponse,
    OpsAiReleaseRequest,
    OpsAiReserveRequest,
    OpsAiReserveResponse,
    OpsAiSettleRequest,
    OpsEntitlementResponse,
    OpsAnalyticsRollupAck,
    OpsAnalyticsRollupPayload,
    OpsBaseUrlObserveAck,
    OpsBaseUrlObserveRequest,
} from '@mf/shared'

/** 运营传输抽象：生产用 OpsClient（HTTP+签名）；测试可注入协议模拟实现 */
export interface OpsTransport {
    getEntitlement(userId: string, account?: { username: string; firstImportAt?: string }): Promise<OpsEntitlementResponse>
    reserveAi(req: OpsAiReserveRequest): Promise<OpsAiReserveResponse>
    settleAi(req: OpsAiSettleRequest): Promise<{ balance?: number }>
    releaseAi(req: OpsAiReleaseRequest): Promise<{ balance?: number }>
    getAiReservationStatus(requestId: string): Promise<OpsAiReconcileResponse>
    /** D217：推送产品分析周期聚合（可选：旧 mock 可不实现） */
    pushAnalyticsRollup?(payload: OpsAnalyticsRollupPayload): Promise<OpsAnalyticsRollupAck>
    /** D245：上报基础网址（可选：旧 mock 可不实现） */
    observeBaseUrl?(payload: OpsBaseUrlObserveRequest): Promise<OpsBaseUrlObserveAck>
    billingCatalog?(): Promise<import('@mf/shared').BillingCatalog>
    createCheckout?(input: import('@mf/shared').BillingCheckoutRequest): Promise<import('@mf/shared').BillingOrderView>
    getBillingOrder?(orderId: string): Promise<import('@mf/shared').BillingOrderView>
    listUserBillingOrders?(
        userId: string,
        query?: import('@mf/shared').BillingOrderListQuery,
    ): Promise<import('@mf/shared').BillingOrderListResponse>
    getUserBillingOrder?(userId: string, orderId: string): Promise<import('@mf/shared').BillingOrderView>
    mockPay?(orderId: string, userId: string): Promise<import('@mf/shared').BillingOrderView>
}
export class EntitlementDenied extends Error {
    constructor(readonly failure: EntitlementFailure) {
        super(failure.hint)
    }
}

export interface EntitlementFailure {
    code: string
    hint: string
    resource?: string
    used?: number
    limit?: number
}

export interface EntitlementDecision {
    allowed: boolean
    failure?: EntitlementFailure
    snapshot?: EntitlementSnapshot | null
    source?: 'live' | 'cached' | 'selfhosted'
}

export interface SnapshotResult {
    snapshot: EntitlementSnapshot | null
    source: 'live' | 'cached' | 'selfhosted'
    error?: EntitlementFailure
}

export interface AiReservationHandle {
    settle(actualPoints: number): Promise<void>
    release(reason: string): Promise<void>
    markUnknown(reason: string): Promise<void>
}

export type AiReserveResult =
    | { ok: true; reservation: AiReservationHandle }
    | { ok: false; failure: EntitlementFailure }

export interface EntitlementService {
    readonly kind: DeploymentKind
    getSnapshot(userId: string, opts?: { forceRefresh?: boolean }): Promise<SnapshotResult>
    checkWrite(userId: string, action: string): Promise<EntitlementDecision>
    checkQuota(
        userId: string,
        resource: 'bookmarks' | 'snapshots' | 'navSites',
        current: number,
        delta: number,
        action?: string,
    ): EntitlementDecision
    canPropagateDelete(userId: string, currentBookmarks?: number): Promise<boolean>
    reserveOfficialAi(
        userId: string,
        input: { requestId: string; action: string; model: string; estimatedPoints: number },
    ): Promise<AiReserveResult>
    reconcilePending(): Promise<number>
}

const READ_ONLY_HINT = '托管已到期，当前为只读模式；可完整导出数据或续费后恢复写入。已有数据不会被自动删除。'
const UNAVAILABLE_HINT = '订阅服务暂时不可用；查看、导出与自建不受影响。请稍后重试受限写入或官方 AI 调用。'
const UNAVAILABLE_AI_HINT = '订阅服务暂时不可用，已暂停官方模型调用。请稍后重试，或改用自备模型。'
const OFFICIAL_AI_HINT = '官方模型仅对 Pro 且托管有效的账号开放；可改用规则整理或配置自备模型。'

function unavailable(resource?: string): EntitlementDecision {
    return {
        allowed: false,
        failure: {
            code: ENTITLEMENT_ERROR_CODES.unavailable,
            hint: UNAVAILABLE_HINT,
            ...(resource ? { resource } : {}),
        },
    }
}

function normalizeSnapshot(raw: unknown, expectedUserId: string): EntitlementSnapshot {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new OpsError('invalid_entitlement_snapshot', '运营服务返回的权益快照格式非法')
    }
    const r = raw as Record<string, unknown>
    if (r.userId !== expectedUserId) {
        throw new OpsError('invalid_entitlement_snapshot', '权益快照归属账号与请求账号不一致')
    }
    const plan = r.plan
    if (plan !== 'free' && plan !== 'pro') throw new OpsError('invalid_entitlement_snapshot', 'plan 非法')
    const hostingState = r.hostingState
    if (hostingState !== 'active' && hostingState !== 'trial' && hostingState !== 'expired') {
        throw new OpsError('invalid_entitlement_snapshot', 'hostingState 非法')
    }
    const limitOf = (v: unknown, name: string): number | null => {
        if (v === null) return null
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.floor(v)
        throw new OpsError('invalid_entitlement_snapshot', `${name} 非法`)
    }
    const validUntil = typeof r.validUntil === 'string' && Number.isFinite(Date.parse(r.validUntil)) ? r.validUntil : null
    if (!validUntil) throw new OpsError('invalid_entitlement_snapshot', 'validUntil 非法')
    const updatedAt =
        typeof r.updatedAt === 'string' && Number.isFinite(Date.parse(r.updatedAt)) ? r.updatedAt : new Date().toISOString()
    const hostingExpiresAt = r.hostingExpiresAt
    if (hostingExpiresAt !== null && (typeof hostingExpiresAt !== 'string' || !Number.isFinite(Date.parse(hostingExpiresAt)))) {
        throw new OpsError('invalid_entitlement_snapshot', 'hostingExpiresAt 非法')
    }
    if (typeof r.readOnly !== 'boolean') throw new OpsError('invalid_entitlement_snapshot', 'readOnly 非法')
    // 协议仍校验运营快照里的 bookmarkLimit；书签条数不再作为套餐上限，执行与对外展示一律不限。
    limitOf(r.bookmarkLimit, 'bookmarkLimit')
    return {
        userId: expectedUserId,
        plan,
        pro: r.pro === true || plan === 'pro',
        hostingState,
        hostingExpiresAt,
        readOnly: r.readOnly || hostingState === 'expired',
        ...(r.firstImportUnlimited === true ? { firstImportUnlimited: true } : {}),
        ...(hostingState === 'trial' && typeof r.trialEndsAt === 'string' && Number.isFinite(Date.parse(r.trialEndsAt))
            ? { trialEndsAt: r.trialEndsAt } : {}),
        bookmarkLimit: null,
        snapshotLimitBytes: limitOf(r.snapshotLimitBytes, 'snapshotLimitBytes'),
        navSiteLimit: limitOf(r.navSiteLimit, 'navSiteLimit'),
        officialAi: typeof r.officialAi === 'boolean'
            ? r.officialAi
            : ((r.pro === true || plan === 'pro') && !(r.readOnly || hostingState === 'expired')),
        updatedAt,
        validUntil,
    }
}

export class SelfhostedEntitlements implements EntitlementService {
    readonly kind = 'selfhosted' as const

    async getSnapshot(): Promise<SnapshotResult> {
        return { snapshot: null, source: 'selfhosted' }
    }

    async checkWrite(): Promise<EntitlementDecision> {
        return { allowed: true, snapshot: null, source: 'selfhosted' }
    }

    checkQuota(): EntitlementDecision {
        return { allowed: true, snapshot: null, source: 'selfhosted' }
    }

    async canPropagateDelete(): Promise<boolean> {
        return true
    }

    async reserveOfficialAi(): Promise<AiReserveResult> {
        // 自建官方 env 模型不属于云端计费；不调用运营
        return {
            ok: true,
            reservation: { settle: async () => {}, release: async () => {}, markUnknown: async () => {} },
        }
    }

    async reconcilePending(): Promise<number> {
        return 0
    }
}

export interface CloudEntitlementsOptions {
    refreshMs?: number
    nowMs?: () => number
    /** 供测试注入协议模拟实现（生产默认按配置新建 OpsClient） */
    client?: OpsTransport
}

export class CloudEntitlements implements EntitlementService {
    readonly kind = 'cloud' as const
    private readonly client: OpsTransport
    private readonly inFlight = new Set<string>()
    private reconciling = false
    private readonly refreshMs: number
    private readonly nowMs: () => number

    constructor(
        private readonly registry: Registry,
        private readonly instanceId: string,
        private readonly opts: CloudEntitlementsOptions & {
            ops: { baseUrl: string; serviceToken: string }
        },
    ) {
        this.client =
            opts.client ??
            new OpsClient({
                baseUrl: opts.ops.baseUrl,
                instanceId,
                serviceToken: opts.ops.serviceToken,
            })
        this.refreshMs = opts.refreshMs ?? 30_000
        this.nowMs = opts.nowMs ?? (() => Date.now())
    }

    // 快照有效期与托管到期时间独立，网络等待期间也可能跨过任一截止点。
    private usable(snapshot: EntitlementSnapshot, source: 'live' | 'cached'): SnapshotResult | null {
        const ts = this.nowMs()
        if (Date.parse(snapshot.validUntil) <= ts) return null
        if (snapshot.hostingExpiresAt && Date.parse(snapshot.hostingExpiresAt) <= ts) {
            return { snapshot: { ...snapshot, hostingState: 'expired', readOnly: true }, source }
        }
        return { snapshot, source }
    }

    private fromCache(userId: string, cached = this.registry.getEntitlementCache(userId)): SnapshotResult | null {
        if (!cached || cached.instance_id !== this.instanceId || !(Date.parse(cached.valid_until) > this.nowMs())) {
            return null
        }
        try {
            return this.usable(normalizeSnapshot(JSON.parse(cached.payload), userId), 'cached')
        } catch {
            return null
        }
    }

    async getSnapshot(userId: string, opts: { forceRefresh?: boolean } = {}): Promise<SnapshotResult> {
        if (!opts.forceRefresh) {
            const cached = this.registry.getEntitlementCache(userId)
            if (cached && this.nowMs() - Date.parse(cached.fetched_at) < this.refreshMs) {
                const hit = this.fromCache(userId, cached)
                if (hit && !(hit.snapshot?.firstImportUnlimited && firstImportAt(this.registry, userId))) return hit
            }
        }
        try {
            const username = this.registry.findUserById(userId)?.username
            const imported = firstImportAt(this.registry, userId)
            const res = await this.client.getEntitlement(userId, username
                ? { username, ...(imported ? { firstImportAt: imported } : {}) }
                : undefined)
            const snapshot = normalizeSnapshot(res.snapshot, userId)
            const live = this.usable(snapshot, 'live')
            if (live) {
                this.registry.saveEntitlementCache(userId, snapshot, new Date(this.nowMs()).toISOString(), this.instanceId)
                return live
            }
        } catch {
            // 请求失败时重新读取，不能使用请求开始时已检查过的旧缓存。
        }
        return this.fromCache(userId) ?? {
            snapshot: null,
            source: 'cached',
            error: { code: ENTITLEMENT_ERROR_CODES.unavailable, hint: UNAVAILABLE_HINT },
        }
    }

    async checkWrite(userId: string): Promise<EntitlementDecision> {
        const res = await this.getSnapshot(userId)
        if (res.error || !res.snapshot) return unavailable()
        if (res.snapshot.readOnly) {
            return {
                allowed: false,
                snapshot: res.snapshot,
                source: res.source,
                failure: { code: ENTITLEMENT_ERROR_CODES.readOnly, hint: READ_ONLY_HINT },
            }
        }
        return { allowed: true, snapshot: res.snapshot, source: res.source }
    }

    checkQuota(
        userId: string,
        resource: 'bookmarks' | 'snapshots' | 'navSites',
        current: number,
        delta: number,
        _action?: string,
    ): EntitlementDecision {
        // 写入闸已刷新权益。从读取用量到同步 SQLite 写入之间不能 await。
        const res = this.fromCache(userId)
        if (!res?.snapshot) return unavailable(resource)
        const snapshot = res.snapshot
        if (snapshot.readOnly) {
            return {
                allowed: false,
                snapshot,
                source: res.source,
                failure: { code: ENTITLEMENT_ERROR_CODES.readOnly, hint: READ_ONLY_HINT, resource },
            }
        }
        if (resource === 'bookmarks') return { allowed: true, snapshot, source: res.source }
        const limit = resource === 'snapshots' ? snapshot.snapshotLimitBytes : snapshot.navSiteLimit
        if (limit !== null && delta > 0 && current + delta > limit) {
            const label = resource === 'snapshots' ? '快照存储' : '公开导航站'
            return {
                allowed: false,
                snapshot,
                source: res.source,
                failure: {
                    code: ENTITLEMENT_ERROR_CODES.quotaExceeded,
                    hint: `已达当前套餐${label}上限（${current} + ${delta} > ${limit}）。可查看、导出或主动精简，暂停新增；不会自动删除已有数据。`,
                    resource,
                    used: current,
                    limit,
                },
            }
        }
        return { allowed: true, snapshot, source: res.source }
    }

    async canPropagateDelete(userId: string, _currentBookmarks?: number): Promise<boolean> {
        const res = await this.getSnapshot(userId)
        if (res.error || !res.snapshot) return false
        if (res.snapshot.readOnly) return false
        return true
    }

    async reserveOfficialAi(
        userId: string,
        _input?: { requestId: string; action: string; model: string; estimatedPoints: number },
    ): Promise<AiReserveResult> {
        const res = await this.getSnapshot(userId)
        if (res.error || !res.snapshot) {
            return {
                ok: false,
                failure: { code: ENTITLEMENT_ERROR_CODES.unavailable, hint: UNAVAILABLE_AI_HINT },
            }
        }
        const snapshot = res.snapshot
        if (snapshot.readOnly) {
            return {
                ok: false,
                failure: { code: ENTITLEMENT_ERROR_CODES.readOnly, hint: READ_ONLY_HINT },
            }
        }
        if (!snapshot.officialAi) {
            return {
                ok: false,
                failure: { code: ENTITLEMENT_ERROR_CODES.officialAiDenied, hint: OFFICIAL_AI_HINT },
            }
        }
        return {
            ok: true,
            reservation: { settle: async () => {}, release: async () => {}, markUnknown: async () => {} },
        }
    }

    async reconcilePending(): Promise<number> {
        return 0
    }
}

export function createEntitlements(input: {
    kind: DeploymentKind
    registry: Registry
    instanceId: string
    ops?: { baseUrl: string; serviceToken: string }
    opts?: CloudEntitlementsOptions
}): EntitlementService {
    if (input.kind === 'selfhosted') return new SelfhostedEntitlements()
    if (!input.ops) {
        throw new Error('cloud deployment requires ops service configuration')
    }
    return new CloudEntitlements(input.registry, input.instanceId, { ...input.opts, ops: input.ops })
}

export { randomUUID }
