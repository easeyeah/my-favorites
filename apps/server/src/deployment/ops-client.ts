/**
 * D214 内部运营协议客户端（公开核心 → 私有运营服务）：
 * 版本化协议、工作负载身份（实例 ID + 服务凭据 HMAC 签名 + 时间戳 + nonce），
 * 绝不把运营密钥或私有规则编进公开镜像；POST 幂等端点支持同请求 ID 超时重试去重。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
    AUDIT_SIGNATURE_WINDOW_MS,
    OPS_ENDPOINTS,
    OPS_HEADERS,
    OPS_PROTOCOL_VERSION,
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

export class OpsError extends Error {
    constructor(
        public readonly code: string,
        message: string,
        public readonly status?: number,
    ) {
        super(message)
        this.name = 'OpsError'
    }
}

export function canonicalOpsRequest(
    method: string,
    path: string,
    timestamp: string,
    nonce: string,
    body: string,
): string {
    const bodyHash = createHash('sha256').update(body).digest('hex')
    return `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
}

export function signOpsRequest(input: {
    serviceToken: string
    method: string
    path: string
    timestamp: string
    nonce: string
    body: string
}): string {
    const canonical = canonicalOpsRequest(input.method, input.path, input.timestamp, input.nonce, input.body)
    return `sha256=${createHmac('sha256', input.serviceToken).update(canonical).digest('hex')}`
}

/** 服务端入站校验（运营系统调用公开核心内部接口）：缺失/伪造/过期/重放一律拒绝 */
export interface InboundOpsAuthOptions {
    instanceId: string
    serviceToken: string
    method: string
    /** pathname + search（与签名原文同口径） */
    path: string
    body: string
    headers: { get(name: string): string | null | undefined }
    nowMs?: number
    /** 测试可重置；默认模块级 nonce 去重表 */
    nonceGuard?: ReplayGuard
}

export class ReplayGuard {
    private seen = new Map<string, number>()
    checkAndConsume(nonce: string, nowMs: number, signedAt: number): boolean {
        for (const [k, ts] of this.seen) {
            if (nowMs - ts > AUDIT_SIGNATURE_WINDOW_MS) this.seen.delete(k)
        }
        if (this.seen.has(nonce)) return false
        // 对端时钟可能快于本机，nonce 必须保留到签名窗口结束。
        this.seen.set(nonce, signedAt)
        return true
    }
}

const defaultReplayGuard = new ReplayGuard()

export function verifyInboundOpsRequest(opts: InboundOpsAuthOptions): { ok: true } | { ok: false; error: string } {
    const instanceId = opts.headers.get(OPS_HEADERS.instanceId)
    const timestamp = opts.headers.get(OPS_HEADERS.timestamp)
    const nonce = opts.headers.get(OPS_HEADERS.nonce)
    const signature = opts.headers.get(OPS_HEADERS.signature)
    if (!instanceId || !timestamp || !nonce || !signature) {
        return { ok: false, error: 'ops_service_identity_required' }
    }
    if (instanceId !== opts.instanceId) return { ok: false, error: 'ops_instance_mismatch' }
    const ts = Number(timestamp)
    const now = opts.nowMs ?? Date.now()
    if (!Number.isFinite(ts) || Math.abs(now - ts) > AUDIT_SIGNATURE_WINDOW_MS) {
        return { ok: false, error: 'ops_signature_expired' }
    }
    const expected = signOpsRequest({
        serviceToken: opts.serviceToken,
        method: opts.method,
        path: opts.path,
        timestamp,
        nonce,
        body: opts.body,
    })
    const a = Buffer.from(signature)
    const b = Buffer.from(expected)
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
        return { ok: false, error: 'ops_signature_invalid' }
    }
    const guard = opts.nonceGuard ?? defaultReplayGuard
    if (!guard.checkAndConsume(nonce, now, ts)) return { ok: false, error: 'ops_signature_replayed' }
    return { ok: true }
}

export interface OpsClientOptions {
    baseUrl: string
    instanceId: string
    serviceToken: string
    timeoutMs?: number
    fetchImpl?: typeof fetch
}

export class OpsClient {
    private readonly timeoutMs: number
    private readonly fetchImpl: typeof fetch

    constructor(private readonly opts: OpsClientOptions) {
        this.timeoutMs = opts.timeoutMs ?? 5000
        this.fetchImpl = opts.fetchImpl ?? fetch
    }

    private async once<T>(method: string, path: string, body?: unknown): Promise<T> {
        const bodyText = body === undefined ? '' : JSON.stringify(body)
        const timestamp = String(Date.now())
        const nonce = randomBytes(16).toString('hex')
        const signature = signOpsRequest({
            serviceToken: this.opts.serviceToken,
            method,
            path,
            timestamp,
            nonce,
            body: bodyText,
        })
        const res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
            method,
            headers: {
                ...(body === undefined ? {} : { 'content-type': 'application/json' }),
                [OPS_HEADERS.instanceId]: this.opts.instanceId,
                [OPS_HEADERS.timestamp]: timestamp,
                [OPS_HEADERS.nonce]: nonce,
                [OPS_HEADERS.signature]: signature,
            },
            ...(body === undefined ? {} : { body: bodyText }),
            redirect: 'error',
            signal: AbortSignal.timeout(this.timeoutMs),
        })
        const text = await res.text()
        let parsed: Record<string, unknown> = {}
        try {
            parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
        } catch {
            if (res.ok) throw new OpsError('invalid_response', '运营服务返回了非 JSON 响应', res.status)
        }
        if (!res.ok) {
            throw new OpsError(
                typeof parsed.error === 'string' ? parsed.error : `http_${res.status}`,
                typeof parsed.message === 'string' ? parsed.message : `运营服务 HTTP ${res.status}`,
                res.status,
            )
        }
        return parsed as T
    }

    private async request<T>(
        method: string,
        path: string,
        body?: unknown,
        opts: { retry?: boolean } = {},
    ): Promise<T> {
        const attempts = opts.retry ? 2 : 1
        let last: unknown
        for (let i = 0; i < attempts; i++) {
            try {
                return await this.once<T>(method, path, body)
            } catch (err) {
                last = err
                // 明确的 4xx 业务拒绝不重试；超时/网络/5xx 用同一请求体（含 requestId）重试去重
                if (err instanceof OpsError && err.status !== undefined && err.status < 500) throw err
                if (i === attempts - 1) break
            }
        }
        if (last instanceof OpsError) throw last
        throw new OpsError('ops_unavailable', last instanceof Error ? last.message : String(last))
    }

    async getEntitlement(userId: string, account?: { username: string; firstImportAt?: string }): Promise<OpsEntitlementResponse> {
        const query = account ? '?' + new URLSearchParams(account).toString() : ''
        const res = await this.request<OpsEntitlementResponse>('GET', OPS_ENDPOINTS.entitlement(userId) + query)
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || !res.snapshot) {
            throw new OpsError('unsupported_protocol', '运营服务权益协议版本不兼容')
        }
        return res
    }

    async reserveAi(req: OpsAiReserveRequest): Promise<OpsAiReserveResponse> {
        const res = await this.request<OpsAiReserveResponse>('POST', OPS_ENDPOINTS.aiReserve, req, { retry: true })
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION) {
            throw new OpsError('unsupported_protocol', '运营服务 AI 预留协议版本不兼容')
        }
        return res
    }

    async settleAi(req: OpsAiSettleRequest): Promise<{ balance?: number }> {
        return this.request<{ balance?: number }>('POST', OPS_ENDPOINTS.aiSettle(req.requestId), req, { retry: true })
    }

    async releaseAi(req: OpsAiReleaseRequest): Promise<{ balance?: number }> {
        return this.request<{ balance?: number }>('POST', OPS_ENDPOINTS.aiRelease(req.requestId), req, { retry: true })
    }

    async getAiReservationStatus(requestId: string): Promise<OpsAiReconcileResponse> {
        const res = await this.request<OpsAiReconcileResponse>('GET', OPS_ENDPOINTS.aiStatus(requestId), undefined, {
            retry: true,
        })
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION) {
            throw new OpsError('unsupported_protocol', '运营服务 AI 对账协议版本不兼容')
        }
        return res
    }

    async pushAnalyticsRollup(payload: OpsAnalyticsRollupPayload): Promise<OpsAnalyticsRollupAck> {
        const res = await this.request<OpsAnalyticsRollupAck>('POST', OPS_ENDPOINTS.analyticsRollups, payload, {
            retry: true,
        })
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || res.ok !== true) {
            throw new OpsError('unsupported_protocol', '运营服务分析汇总协议版本不兼容')
        }
        return res
    }

    async observeBaseUrl(payload: OpsBaseUrlObserveRequest): Promise<OpsBaseUrlObserveAck> {
        const res = await this.request<OpsBaseUrlObserveAck>('POST', OPS_ENDPOINTS.baseUrlObserve, payload, {
            retry: true,
        })
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || res.ok !== true) {
            throw new OpsError('unsupported_protocol', '运营服务基础网址协议版本不兼容')
        }
        return res
    }

    async billingCatalog(): Promise<BillingCatalog> {
        const res = await this.request<BillingCatalog>('GET', OPS_ENDPOINTS.billingCatalog)
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION) {
            throw new OpsError('unsupported_protocol', '运营服务支付目录协议版本不兼容')
        }
        return res
    }

    async createCheckout(input: BillingCheckoutRequest): Promise<BillingOrderView> {
        const res = await this.request<BillingOrderView>('POST', OPS_ENDPOINTS.billingCheckout, input, { retry: true })
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || !res.orderId) {
            throw new OpsError('unsupported_protocol', '运营服务下单协议版本不兼容')
        }
        return res
    }

    async getBillingOrder(orderId: string): Promise<BillingOrderView> {
        const res = await this.request<BillingOrderView>('GET', OPS_ENDPOINTS.billingOrder(orderId))
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || res.orderId !== orderId) {
            throw new OpsError('unsupported_protocol', '运营服务查单协议版本不兼容')
        }
        return res
    }

    async listUserBillingOrders(userId: string, query: BillingOrderListQuery = {}): Promise<BillingOrderListResponse> {
        const params = new URLSearchParams()
        if (query.status) params.set('status', query.status)
        if (query.page) params.set('page', String(query.page))
        if (query.pageSize) params.set('pageSize', String(query.pageSize))
        const suffix = params.toString()
        const path = OPS_ENDPOINTS.billingUserOrders(userId) + (suffix ? `?${suffix}` : '')
        const res = await this.request<BillingOrderListResponse>('GET', path)
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || res.userId !== userId || !Array.isArray(res.orders)) {
            throw new OpsError('unsupported_protocol', '运营服务订单列表协议版本不兼容')
        }
        return res
    }

    async getUserBillingOrder(userId: string, orderId: string): Promise<BillingOrderView> {
        const res = await this.request<BillingOrderView>('GET', OPS_ENDPOINTS.billingUserOrder(userId, orderId))
        if (res?.protocolVersion !== OPS_PROTOCOL_VERSION || res.orderId !== orderId || res.userId !== userId) {
            throw new OpsError('unsupported_protocol', '运营服务订单详情协议版本不兼容')
        }
        return res
    }

    async mockPay(orderId: string, userId: string): Promise<BillingOrderView> {
        return this.request<BillingOrderView>('POST', OPS_ENDPOINTS.billingMockPay(orderId), { userId }, { retry: true })
    }
}
