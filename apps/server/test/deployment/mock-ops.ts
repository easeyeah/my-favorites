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
        aiPoints: 1000,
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

    private balanceOf(userId: string): number {
        const existing = this.balances.get(userId)
        if (existing !== undefined) return existing
        const snap = this.snapshotFor(userId)
        this.balances.set(userId, snap.aiPoints)
        return snap.aiPoints
    }

    async getEntitlement(userId: string): Promise<OpsEntitlementResponse> {
        this.calls.push({ method: 'getEntitlement', arg: userId })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const snapshot = { ...this.snapshotFor(userId) }
        snapshot.aiPoints = this.balanceOf(userId)
        return { protocolVersion: OPS_PROTOCOL_VERSION, revision: this.revision, snapshot }
    }

    async reserveAi(req: OpsAiReserveRequest): Promise<OpsAiReserveResponse> {
        this.calls.push({ method: 'reserveAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        if (this.failFirstReserve && !this.failedOnce.has(req.requestId)) {
            this.failedOnce.add(req.requestId)
            throw new OpsError('timeout', 'mock timeout')
        }
        const existing = this.reservations.get(req.requestId)
        if (existing) {
            return {
                protocolVersion: OPS_PROTOCOL_VERSION,
                requestId: req.requestId,
                reservationId: `res-${req.requestId}`,
                status: 'reserved',
                balance: this.balanceOf(req.userId),
            }
        }
        const balance = this.balanceOf(req.userId)
        if (balance < req.estimatedPoints) {
            return {
                protocolVersion: OPS_PROTOCOL_VERSION,
                requestId: req.requestId,
                reservationId: `res-${req.requestId}`,
                status: 'insufficient',
                balance,
                reason: '官方 AI 点数不足',
            }
        }
        this.balances.set(req.userId, balance - req.estimatedPoints)
        this.reservations.set(req.requestId, {
            requestId: req.requestId,
            userId: req.userId,
            estimatedPoints: req.estimatedPoints,
            status: 'reserved',
        })
        if (this.dropFirstReserveResponse && !this.droppedOnce.has(req.requestId)) {
            this.droppedOnce.add(req.requestId)
            throw new OpsError('timeout', 'mock response lost')
        }
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            requestId: req.requestId,
            reservationId: `res-${req.requestId}`,
            status: 'reserved',
            balance: balance - req.estimatedPoints,
        }
    }

    async settleAi(req: OpsAiSettleRequest): Promise<{ balance?: number }> {
        this.calls.push({ method: 'settleAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(req.requestId)
        if (!row) throw new OpsError('reservation_not_found', 'no reservation', 404)
        if (row.status === 'settled') return { balance: this.balanceOf(row.userId) }
        if (row.status === 'released') throw new OpsError('reservation_released', 'already released', 409)
        row.status = 'settled'
        row.actualPoints = req.actualPoints
        const refund = row.estimatedPoints - req.actualPoints
        const next = this.balanceOf(row.userId) + refund
        this.balances.set(row.userId, next)
        return { balance: next }
    }

    async releaseAi(req: OpsAiReleaseRequest): Promise<{ balance?: number }> {
        this.calls.push({ method: 'releaseAi', arg: req })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(req.requestId)
        if (!row) throw new OpsError('reservation_not_found', 'no reservation', 404)
        if (row.status === 'released') return { balance: this.balanceOf(row.userId) }
        if (row.status === 'settled') throw new OpsError('reservation_settled', 'already settled', 409)
        row.status = 'released'
        const next = this.balanceOf(row.userId) + row.estimatedPoints
        this.balances.set(row.userId, next)
        return { balance: next }
    }

    async getAiReservationStatus(requestId: string): Promise<OpsAiReconcileResponse> {
        this.calls.push({ method: 'getAiReservationStatus', arg: requestId })
        if (this.unavailable) throw new OpsError('ops_unavailable', 'mock ops unavailable')
        const row = this.reservations.get(requestId)
        if (!row) return { protocolVersion: OPS_PROTOCOL_VERSION, requestId, status: 'unknown' }
        return {
            protocolVersion: OPS_PROTOCOL_VERSION,
            requestId,
            status: row.status,
            balance: this.balanceOf(row.userId),
        }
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
