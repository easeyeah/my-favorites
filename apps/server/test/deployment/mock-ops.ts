/**
 * D214 运营协议模拟服务（内存实现）：供云端集成测试注入或作为 HTTP mock 后端状态源。
 * 公开 CI 不依赖私有运营仓库；真实契约验证在独立运营仓执行。
 */
import {
    OPS_PROTOCOL_VERSION,
    type EntitlementSnapshot,
    type OpsAiReconcileResponse,
    type OpsAiReleaseRequest,
    type OpsAiReserveRequest,
    type OpsAiReserveResponse,
    type OpsAiSettleRequest,
    type OpsAnalyticsRollupAck,
    type OpsAnalyticsRollupPayload,
    type OpsBaseUrlObserveAck,
    type OpsBaseUrlObserveRequest,
    type OpsEntitlementResponse,
    type BillingCatalog,
    type BillingCheckoutRequest,
    type BillingOrderListQuery,
    type BillingOrderListResponse,
    type BillingOrderView,
} from '@mf/shared'
import { OpsError } from '../../src/deployment/ops-client'
import type { OpsTransport } from '../../src/deployment/entitlements'

export const TESTS_INSTANCE_ID = 'test-instance-1'
export const TESTS_SERVICE_TOKEN = 'test-ops-service-token-123'

export function activeSnapshot(userId: string, overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
    return {
        userId,
        plan: 'pro',
        pro: true,
        hostingState: 'active',
        hostingExpiresAt: null,
        readOnly: false,
        bookmarkLimit: null,
        snapshotLimitBytes: null,
        navSiteLimit: null,
        officialAi: true,
        updatedAt: new Date().toISOString(),
        validUntil: new Date(Date.now() + 60_000).toISOString(),
        ...overrides,
    }
}

interface MockReservation {
    requestId: string
    userId: string
    estimatedPoints: number
    actualPoints?: number
    status: 'reserved' | 'settled' | 'released'
}

export class MockOps implements OpsTransport {
    unavailable = false
    revision = '1'
    calls: Array<{ method: string; arg: unknown }> = []
    reservations = new Map<string, MockReservation>()
    balances = new Map<string, number>()
    /** 可按用户覆盖权益快照；缺省 activeSnapshot（云端基础能力测试用） */
    snapshotFor: (userId: string) => EntitlementSnapshot = userId => activeSnapshot(userId)
    /** 预留请求第一次抛超时（未记录，验证客户端同请求 ID 重试） */
    failFirstReserve = false
    /** 首次预留成功后模拟响应丢失（验证服务端幂等去重，不重复扣点） */
    dropFirstReserveResponse = false
    private failedOnce = new Set<string>()
    private droppedOnce = new Set<string>()

    async getEntitlement(userId: string): Promise<OpsEntitlementResponse> {
        this.calls.push({ method: 'getEntitlement', arg: userId })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const snapshot = { ...this.snapshotFor(userId) }
        snapshot.officialAi = snapshot.officialAi ?? (snapshot.pro && !snapshot.readOnly)
        return { protocolVersion: OPS_PROTOCOL_VERSION, revision: this.revision, snapshot }
    }

    async reserveAi(req: OpsAiReserveRequest): Promise<OpsAiReserveResponse> {
        this.calls.push({ method: 'reserveAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        if (this.failFirstReserve && !this.failedOnce.has(req.requestId)) {
            this.failedOnce.add(req.requestId)
            throw new OpsError('ops_unavailable', 'mock reserve timeout')
        }
        const existing = this.reservations.get(req.requestId)
        if (!existing) {
            const snap = this.snapshotFor(req.userId)
            const allowed = (snap.officialAi ?? (snap.pro && !snap.readOnly)) === true
            this.reservations.set(req.requestId, {
                requestId: req.requestId,
                userId: req.userId,
                estimatedPoints: req.estimatedPoints,
                status: allowed ? 'reserved' : 'released',
            })
            if (!allowed) {
                return {
                    protocolVersion: OPS_PROTOCOL_VERSION,
                    requestId: req.requestId,
                    reservationId: '',
                    status: 'denied',
                    balance: 0,
                    reason: '官方模型仅对 Pro 且托管有效的账号开放',
                }
            }
        }
        if (this.dropFirstReserveResponse && !this.droppedOnce.has(req.requestId)) {
            this.droppedOnce.add(req.requestId)
            throw new OpsError('ops_unavailable', 'mock reserve response dropped')
        }
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            requestId: req.requestId,
            reservationId: `res-${req.requestId}`,
            status: 'reserved',
            balance: 0,
        }
    }

    async settleAi(req: OpsAiSettleRequest): Promise<{ balance?: number }> {
        this.calls.push({ method: 'settleAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(req.requestId)
        if (row) row.status = 'settled'
        return { balance: 0 }
    }

    async releaseAi(req: OpsAiReleaseRequest): Promise<{ balance?: number }> {
        this.calls.push({ method: 'releaseAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(req.requestId)
        if (row) row.status = 'released'
        return { balance: 0 }
    }

    async getAiReservationStatus(requestId: string): Promise<OpsAiReconcileResponse> {
        this.calls.push({ method: 'getAiReservationStatus', arg: requestId })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(requestId)
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            requestId,
            status: row?.status ?? 'unknown',
            balance: 0,
        }
    }

    orders = new Map<string, BillingOrderView>()
    paid = new Set<string>()

    async billingCatalog(): Promise<BillingCatalog> {
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            purchaseCents: 9900,
            renewCents: 3900,
            channels: [{ id: 'mock', label: '预览支付' }],
            paymentReady: true,
        }
    }

    async createCheckout(input: BillingCheckoutRequest): Promise<BillingOrderView> {
        const order: BillingOrderView = {
            protocolVersion: OPS_PROTOCOL_VERSION,
            orderId: `ord_${this.orders.size + 1}`,
            userId: input.userId,
            kind: input.kind,
            cents: input.kind === 'purchase' ? 9900 : 3900,
            channel: input.channel,
            channelLabel: input.channel === 'mock' ? '预览支付' : input.channel === 'wechat' ? '微信支付' : '支付宝',
            status: 'pending',
            createdAt: new Date().toISOString(),
            payUrl: `/mock-pay/${this.orders.size + 1}`,
        }
        this.orders.set(order.orderId, order)
        return order
    }

    async getBillingOrder(orderId: string): Promise<BillingOrderView> {
        const order = this.orders.get(orderId)
        if (!order) throw new OpsError('order_not_found', '未找到订单', 404)
        return order
    }

    async listUserBillingOrders(userId: string, query: BillingOrderListQuery = {}): Promise<BillingOrderListResponse> {
        const pageSize = query.pageSize ?? 20
        const filtered = [...this.orders.values()]
            .filter(order => order.userId === userId && (!query.status || order.status === query.status))
            .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))
        const pages = Math.max(1, Math.ceil(filtered.length / pageSize) || 1)
        const page = Math.min(Math.max(query.page ?? 1, 1), pages)
        const start = (page - 1) * pageSize
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            userId,
            orders: filtered.slice(start, start + pageSize),
            page,
            pageSize,
            pages: filtered.length === 0 ? 1 : pages,
            total: filtered.length,
        }
    }

    async getUserBillingOrder(userId: string, orderId: string): Promise<BillingOrderView> {
        const order = this.orders.get(orderId)
        if (!order || order.userId !== userId) throw new OpsError('order_not_found', '未找到订单', 404)
        return order
    }

    async mockPay(orderId: string, userId: string): Promise<BillingOrderView> {
        const order = await this.getBillingOrder(orderId)
        if (order.userId !== userId) throw new OpsError('order_mismatch', '订单与账号不匹配', 403)
        const paid = {
            ...order,
            status: 'paid' as const,
            paidAt: new Date().toISOString(),
            providerRef: order.channel === 'mock' ? order.orderId : order.providerRef,
        }
        this.orders.set(orderId, paid)
        const snap = this.snapshotFor(userId)
        this.snapshotFor = id => id === userId
            ? { ...snap, plan: 'pro', pro: true, hostingState: 'active', readOnly: false, officialAi: true }
            : snap
        return paid
    }

    rollups = new Map<string, OpsAnalyticsRollupPayload>()

    async pushAnalyticsRollup(payload: OpsAnalyticsRollupPayload): Promise<OpsAnalyticsRollupAck> {
        this.calls.push({ method: 'pushAnalyticsRollup', arg: payload })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const duplicate = this.rollups.has(payload.rollupId)
        this.rollups.set(payload.rollupId, payload)
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            ok: true,
            rollupId: payload.rollupId,
            stored: true,
            duplicate,
        }
    }

    observedHosts = new Map<string, OpsBaseUrlObserveRequest>()

    async observeBaseUrl(payload: OpsBaseUrlObserveRequest): Promise<OpsBaseUrlObserveAck> {
        this.calls.push({ method: 'observeBaseUrl', arg: payload })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const duplicate = this.observedHosts.has(payload.host)
        this.observedHosts.set(payload.host, payload)
        return { protocolVersion: OPS_PROTOCOL_VERSION, ok: true, duplicate }
    }
}
