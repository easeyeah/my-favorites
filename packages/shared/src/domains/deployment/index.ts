/**
 * D214 公开契约：部署形态、登录前后能力、云端权益快照、审计范围与内部运营协议。
 * 这里只放公开可共享的纯类型与常量（服务端/管理台/扩展共用）；
 * 运营系统实现、密钥与计费规则留在私有仓库，不进入客户端或公开镜像。
 */

export const DEPLOYMENT_KINDS = ['selfhosted', 'cloud'] as const
export type DeploymentKind = (typeof DEPLOYMENT_KINDS)[number]

/** 登录前只返回初始化与注册能力（不暴露订阅、用户或运营信息） */
export interface PreLoginCapabilities {
    setup: boolean
    register: boolean
}

/** 登录后按身份返回能力；客户端只据此渲染，服务端仍逐请求授权 */
export interface AuthCapabilities {
    manageInstance: boolean
    viewSubscription: boolean
    manageOwnAccount: boolean
    exportOwnData: boolean
    officialAi: boolean
}

export function defaultAuthCapabilities(overrides: Partial<AuthCapabilities> = {}): AuthCapabilities {
    return {
        manageInstance: false,
        viewSubscription: false,
        manageOwnAccount: true,
        exportOwnData: true,
        officialAi: false,
        ...overrides,
    }
}

export const AUDIT_SCOPES = ['personal', 'instance', 'restricted'] as const
export type AuditScope = (typeof AUDIT_SCOPES)[number]

export interface AuditEventDto {
    id: number
    eventId: string
    kind: string
    detail: string | null
    source: string | null
    created_at: string
    scope: AuditScope
    actorUserId: string | null
    subjectUserId: string | null
    instanceId: string | null
}

export interface AuditPageDto {
    events: AuditEventDto[]
    total: number
    page: number
    pageSize: number
    totalPages: number
}

export type HostingState = 'active' | 'trial' | 'expired'

/** D261 云端权益快照：永久资格、托管有效期与首次体验分开判断 */
export interface EntitlementSnapshot {
    userId: string
    plan: 'free' | 'pro'
    /** 永久 Pro 资格（买断）：托管到期后仍保留，续费恢复写入 */
    pro: boolean
    hostingState: HostingState
    hostingExpiresAt: string | null
    /** 过期只读：允许查看、导出与主动迁移，不允许写入与同步 */
    readOnly: boolean
    /** Pro 且托管未到期时可使用官方模型 */
    officialAi?: boolean
    /** null = 不限 */
    bookmarkLimit: number | null
    /** D216 首次导入授权。书签条数上限已取消，该字段不再放宽写入。 */
    firstImportUnlimited?: boolean
    trialEndsAt?: string
    snapshotLimitBytes: number | null
    navSiteLimit: number | null
    /** 旧协议兼容字段；D261 起不再使用点数 */
    aiPoints?: number
    updatedAt: string
    /** 服务端缓存有效截止时间（运营服务不可用时按有效缓存执行普通写入） */
    validUntil: string
}

export interface EntitlementView {
    deployment: DeploymentKind
    subscription: EntitlementSnapshot | null
    /** cached = 运营服务暂不可用，使用尚未过期的本地缓存 */
    source?: 'live' | 'cached'
}

export const OPS_PROTOCOL_VERSION = 1 as const

/** D245：云端向运营目录服务上报基础网址。不含用户与原始收藏链接。 */
export interface OpsBaseUrlObserveRequest {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    host: string
    baseUrl: string
}

export interface OpsBaseUrlObserveAck {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    ok: true
    duplicate: boolean
}

export interface OpsBaseUrlRecord {
    host: string
    baseUrl: string
    name: string | null
    description: string | null
    lang: string | null
    status: 'pending' | 'ready' | 'failed'
    failReason: string | null
    fetchedAt: string | null
}

export interface OpsEntitlementResponse {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    revision: string
    snapshot: EntitlementSnapshot
}

export type BillingKind = 'purchase' | 'renew'
export type BillingChannel = 'mock' | 'alipay' | 'wechat'
export type BillingOrderStatus = 'pending' | 'paid' | 'expired'

export interface BillingCatalog {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    purchaseCents: number
    renewCents: number
    channels: Array<{ id: BillingChannel; label: string }>
    paymentReady: boolean
    hint?: string
}

export interface BillingCheckoutRequest {
    userId: string
    kind: BillingKind
    channel: BillingChannel
}

export interface BillingOrderView {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    orderId: string
    userId: string
    kind: BillingKind
    cents: number
    channel: BillingChannel
    status: BillingOrderStatus
    payUrl?: string
    paidAt?: string
    createdAt?: string
    providerRef?: string
    channelLabel?: string
}

/** 运营侧按账号列出订单。产品核心只把当前登录账号 ID 传给该接口。 */
export interface BillingOrderListResponse {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    userId: string
    orders: BillingOrderView[]
    page: number
    pageSize: number
    pages: number
    total: number
}

export interface BillingOrderListQuery {
    status?: BillingOrderStatus
    page?: number
    pageSize?: number
}

/** 管理台支付记录：商品、状态、渠道已转成用户说法，时间为上海时区。 */
export interface PaymentRecordView {
    orderId: string
    kind: BillingKind
    product: string
    cents: number
    amount: string
    status: BillingOrderStatus
    statusLabel: string
    channel: BillingChannel
    paymentMethod: string
    preview: boolean
    createdAt: string | null
    createdAtLabel: string | null
    paidAt: string | null
    paidAtLabel: string | null
    providerRef: string | null
    time: string | null
    timeLabel: string | null
    payUrl?: string
    hostingResult?: string
    previewNote?: string
}

export interface PaymentRecordListView {
    records: PaymentRecordView[]
    total: number
    page: number
    pageSize: number
    pages: number
}

export interface OpsAiReserveRequest {
    requestId: string
    userId: string
    action: string
    model: string
    estimatedPoints: number
}

export interface OpsAiReserveResponse {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    requestId: string
    reservationId: string
    status: 'reserved' | 'insufficient' | 'denied'
    balance: number
    reason?: string
}

export interface OpsAiSettleRequest {
    requestId: string
    userId: string
    actualPoints: number
    outcome: 'success'
}

export interface OpsAiReleaseRequest {
    requestId: string
    userId: string
    reason: string
}

export interface OpsAiReconcileResponse {
    protocolVersion: typeof OPS_PROTOCOL_VERSION
    requestId: string
    status: 'reserved' | 'settled' | 'released' | 'unknown'
    balance?: number
}

export const OPS_ENDPOINTS = {
    entitlement: (userId: string) => `/internal/v1/entitlements/${encodeURIComponent(userId)}`,
    aiReserve: '/internal/v1/ai/reservations',
    aiSettle: (requestId: string) => `/internal/v1/ai/reservations/${encodeURIComponent(requestId)}/settle`,
    aiRelease: (requestId: string) => `/internal/v1/ai/reservations/${encodeURIComponent(requestId)}/release`,
    aiStatus: (requestId: string) => `/internal/v1/ai/reservations/${encodeURIComponent(requestId)}`,
    audit: '/internal/v1/audit',
    auditDetail: (eventId: string) => `/internal/v1/audit/${encodeURIComponent(eventId)}`,
    /** D217：云核心推送产品分析周期聚合 */
    analyticsRollups: '/internal/v1/analytics/rollups',
    /** D245：云核心上报基础网址 */
    baseUrlObserve: '/internal/v1/base-urls/observe',
    baseUrlLookup: (host: string) => `/internal/v1/base-urls/${encodeURIComponent(host)}`,
    /** D261：云端用户发起开通或续费 */
    billingCheckout: '/internal/v1/billing/checkout',
    billingOrder: (orderId: string) => `/internal/v1/billing/orders/${encodeURIComponent(orderId)}`,
    billingUserOrders: (userId: string) => `/internal/v1/billing/users/${encodeURIComponent(userId)}/orders`,
    billingUserOrder: (userId: string, orderId: string) =>
        `/internal/v1/billing/users/${encodeURIComponent(userId)}/orders/${encodeURIComponent(orderId)}`,
    billingCatalog: '/internal/v1/billing/catalog',
    billingMockPay: (orderId: string) => `/internal/v1/billing/orders/${encodeURIComponent(orderId)}/mock-pay`,
} as const

export const OPS_HEADERS = {
    instanceId: 'x-mf-instance-id',
    timestamp: 'x-mf-timestamp',
    nonce: 'x-mf-nonce',
    signature: 'x-mf-signature',
} as const

export const AUDIT_SIGNATURE_WINDOW_MS = 5 * 60_000

/** 权益错误码（D102⑤：结构化原因 + 人话 hint，前端可直接映射下一步动作） */
export const ENTITLEMENT_ERROR_CODES = {
    readOnly: 'subscription_read_only',
    quotaExceeded: 'quota_exceeded',
    unavailable: 'entitlement_unavailable',
    insufficientPoints: 'ai_points_insufficient',
    officialAiDenied: 'official_ai_denied',
    paymentUnavailable: 'payment_unavailable',
} as const

export type EntitlementErrorCode = (typeof ENTITLEMENT_ERROR_CODES)[keyof typeof ENTITLEMENT_ERROR_CODES]

export { DEPLOYMENT_PRESENTATION, deploymentLabel, reportedDeployment } from './presentation'

/** 保留旧版客户端的数值字段。云端只返回当前账号计入配额的快照用量。 */
export interface StorageStats {
    sqliteMb: number
    snapshotsMb: number
    iconsMb: number
    backupsMb: number
    totalMb: number
    scope?: 'instance' | 'account'
    snapshotBytes?: number
}
