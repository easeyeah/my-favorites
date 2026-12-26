import { defaultAuthCapabilities, type BillingOrderView, type EntitlementView, type PaymentRecordView } from '@mf/shared'
import { markMockBillingPaid, mockCloudExpired, mockDeploymentView, mockServerInfo } from '../../mock-mode'
import { db, type MockCtx } from '../db'

const MOCK_ORDERS_KEY = 'mf-mock-billing-orders'
const MOCK_ORDERS_SEEDED_KEY = 'mf-mock-billing-orders-seeded'

function demoOrders(): BillingOrderView[] {
    const now = Date.now()
    return [
        {
            protocolVersion: 1,
            orderId: 'mock-ord-demo-renew',
            userId: 'demo-cloud',
            kind: 'renew',
            cents: 3900,
            channel: 'mock',
            channelLabel: '预览支付',
            status: 'paid',
            createdAt: new Date(now - 2 * 86_400_000).toISOString(),
            paidAt: new Date(now - 2 * 86_400_000 + 120_000).toISOString(),
            providerRef: 'mock-pay-demo-renew',
        },
        {
            protocolVersion: 1,
            orderId: 'mock-ord-demo-purchase',
            userId: 'demo-cloud',
            kind: 'purchase',
            cents: 9900,
            channel: 'alipay',
            channelLabel: '支付宝',
            status: 'paid',
            createdAt: new Date(now - 40 * 86_400_000).toISOString(),
            paidAt: new Date(now - 40 * 86_400_000 + 180_000).toISOString(),
            providerRef: '202611150001',
        },
        {
            protocolVersion: 1,
            orderId: 'mock-ord-demo-pending',
            userId: 'demo-cloud',
            kind: 'renew',
            cents: 3900,
            channel: 'wechat',
            channelLabel: '微信支付',
            status: 'pending',
            createdAt: new Date(now - 20 * 60_000).toISOString(),
            payUrl: 'https://pay.example.test/mock-ord-demo-pending',
        },
        {
            protocolVersion: 1,
            orderId: 'mock-ord-demo-expired',
            userId: 'demo-cloud',
            kind: 'renew',
            cents: 3900,
            channel: 'alipay',
            channelLabel: '支付宝',
            status: 'expired',
            createdAt: new Date(now - 3 * 86_400_000).toISOString(),
        },
    ]
}

function loadOrders(): Map<string, BillingOrderView> {
    try {
        const raw = sessionStorage.getItem(MOCK_ORDERS_KEY)
        const rows = raw ? JSON.parse(raw) as BillingOrderView[] : []
        const orders = new Map(rows.map(row => [row.orderId, row]))
        if (orders.size === 0 && sessionStorage.getItem(MOCK_ORDERS_SEEDED_KEY) !== '1') {
            for (const order of demoOrders()) orders.set(order.orderId, order)
            saveOrders(orders)
            sessionStorage.setItem(MOCK_ORDERS_SEEDED_KEY, '1')
        }
        return orders
    } catch {
        return new Map()
    }
}

function saveOrders(orders: Map<string, BillingOrderView>) {
    sessionStorage.setItem(MOCK_ORDERS_KEY, JSON.stringify([...orders.values()]))
}

function shanghai(iso: string | undefined): string | null {
    if (!iso) return null
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return null
    return new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    }).format(date).replace('T', ' ')
}

function toRecord(order: BillingOrderView, hostingExpiresAt?: string | null): PaymentRecordView {
    const product = order.kind === 'renew' ? '续费托管' : '开通 Pro'
    const statusLabel = order.status === 'paid' ? '已支付' : order.status === 'expired' ? '已过期' : '待支付'
    const paymentMethod = order.channel === 'mock' ? '预览支付' : order.channel === 'wechat' ? '微信支付' : '支付宝'
    const time = order.status === 'paid' ? order.paidAt : order.createdAt
    const record: PaymentRecordView = {
        orderId: order.orderId,
        kind: order.kind,
        product,
        cents: order.cents,
        amount: `¥${(order.cents / 100).toFixed(2)}`,
        status: order.status,
        statusLabel,
        channel: order.channel,
        paymentMethod,
        preview: order.channel === 'mock',
        createdAt: order.createdAt ?? null,
        createdAtLabel: shanghai(order.createdAt),
        paidAt: order.status === 'paid' ? (order.paidAt ?? null) : null,
        paidAtLabel: order.status === 'paid' ? shanghai(order.paidAt) : null,
        providerRef: order.status === 'paid' ? (order.providerRef ?? null) : null,
        time: time ?? null,
        timeLabel: shanghai(time),
    }
    if (order.status === 'pending' && order.payUrl) record.payUrl = order.payUrl
    if (order.status === 'paid') {
        const expiry = shanghai(hostingExpiresAt ?? undefined)
        record.hostingResult = expiry
            ? `${product}后，托管已按该单处理。当前托管到期见云服务：${expiry}。`
            : `${product}后，托管已按该单处理。当前托管到期见云服务。`
        if (record.preview) record.previewNote = '本笔为预览支付，用于测试开通或续费。'
    }
    return record
}

export function handleAuth(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/auth/tokens') return { tokens: db.tokens }

    if (method === 'GET' && path === '/auth/mcp-token') {
        const active = db.tokens.find(t => t.label === 'mcp' && !t.revoked_at)
        return {
            active: !!active,
            token_id: active?.token_id ?? null,
            created_at: active?.created_at ?? null,
            last_used_at: active?.last_used_at ?? null,
        }
    }
    if (method === 'POST' && path === '/auth/mcp-token') {
        db.tokens = db.tokens.map(t => (t.label === 'mcp' ? { ...t, revoked_at: new Date().toISOString() } : t))
        const row = {
            token_id: `mcp-${Date.now()}`,
            label: 'mcp',
            created_at: new Date().toISOString(),
            expires_at: null,
            revoked_at: null,
            last_used_at: null,
        }
        db.tokens = [row, ...db.tokens]
        return { token: 'mock-mcp-token', tokenId: row.token_id, expires_at: null }
    }
    if (method === 'DELETE' && path === '/auth/mcp-token') {
        db.tokens = db.tokens.map(t => (t.label === 'mcp' ? { ...t, revoked_at: new Date().toISOString() } : t))
        return { revoked: true }
    }

    if (method === 'GET' && path === '/auth/me') {
        const health = mockServerInfo()
        const cloud = health.deployment === 'cloud'
        const expired = mockCloudExpired()
        return {
            userId: cloud ? 'demo-cloud' : 'self',
            username: 'demo',
            displayName: '演示账号',
            role: 'user',
            isAdmin: false,
            registrationOpen: health.registrationOpen,
            deployMode: health.deployMode,
            deployment: health.deployment,
            capabilities: defaultAuthCapabilities({ viewSubscription: cloud, officialAi: cloud && !expired }),
        }
    }

    if (method === 'GET' && path === '/account/billing') {
        return {
            protocolVersion: 1,
            purchaseCents: 9900,
            renewCents: 3900,
            channels: [{ id: 'mock', label: '预览支付' }],
            paymentReady: true,
        }
    }

    if (method === 'POST' && path === '/account/billing/checkout') {
        const body = (ctx.body ?? {}) as { kind?: 'purchase' | 'renew'; channel?: 'mock' | 'alipay' | 'wechat' }
        const kind = body.kind === 'renew' ? 'renew' : 'purchase'
        const order: BillingOrderView = {
            protocolVersion: 1,
            orderId: `mock-ord-${Date.now()}`,
            userId: 'demo-cloud',
            kind,
            cents: kind === 'purchase' ? 9900 : 3900,
            channel: body.channel ?? 'mock',
            channelLabel: '预览支付',
            status: 'pending',
            createdAt: new Date().toISOString(),
        }
        const orders = loadOrders()
        orders.set(order.orderId, order)
        saveOrders(orders)
        return order
    }

    if (method === 'GET' && path === '/account/billing/orders') {
        const query = new URLSearchParams(rawPath.split('?')[1] ?? '')
        const status = query.get('status')
        const pageSize = Number(query.get('pageSize') ?? '10') || 10
        const orders = [...loadOrders().values()]
            .filter(order => !status || order.status === status)
            .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))
        const pages = Math.max(1, Math.ceil(orders.length / pageSize) || 1)
        const page = Math.min(Math.max(Number(query.get('page') ?? '1') || 1, 1), pages)
        const start = (page - 1) * pageSize
        return {
            records: orders.slice(start, start + pageSize).map(order => toRecord(order)),
            total: orders.length,
            page,
            pageSize,
            pages: orders.length === 0 ? 1 : pages,
        }
    }

    if (method === 'GET' && seg[0] === 'account' && seg[1] === 'billing' && seg[2] === 'orders' && seg[3] && !seg[4]) {
        const order = loadOrders().get(seg[3])
        if (!order) return { error: 'order_not_found', hint: '未找到该支付记录。' }
        return toRecord(order, new Date(Date.now() + 30 * 86_400_000).toISOString())
    }

    if (method === 'POST' && seg[0] === 'account' && seg[1] === 'billing' && seg[2] === 'orders' && seg[4] === 'mock-pay') {
        const orders = loadOrders()
        const order = orders.get(seg[3] ?? '')
        if (!order) return { error: 'order_not_found' }
        const paid = {
            ...order,
            status: 'paid' as const,
            paidAt: new Date().toISOString(),
            providerRef: order.orderId,
        }
        orders.set(paid.orderId, paid)
        saveOrders(orders)
        markMockBillingPaid()
        return paid
    }

    if (method === 'GET' && path === '/account/entitlement') {
        const mode = mockDeploymentView()
        if (mode === 'selfhosted') return { deployment: 'selfhosted', subscription: null } satisfies EntitlementView
        const expired = mockCloudExpired()
        const pro = true
        return {
            deployment: 'cloud',
            source: 'live',
            subscription: {
                userId: 'demo-cloud', plan: pro ? 'pro' : 'free', pro,
                hostingState: expired ? 'expired' : 'active', readOnly: expired,
                hostingExpiresAt: new Date(Date.now() + (expired ? -30 : 30) * 86_400_000).toISOString(),
                bookmarkLimit: null, snapshotLimitBytes: 1_000_000_000, navSiteLimit: 5, officialAi: !expired,
                updatedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString(),
            },
        } satisfies EntitlementView
    }

    // ---------- 认证 / 导入 ----------
    if (method === 'POST' && path === '/auth/logout') return { ok: true }

    if (method === 'POST' && path === '/auth/password') {
        const body = (ctx.body ?? {}) as { oldPassword?: string; newPassword?: string }
        if (!body.oldPassword || !body.newPassword) return { error: 'old_new_password_required' }
        if (body.newPassword.length < 8) return { error: 'password_too_short_min_8' }
        return { changed: true }
    }

    if (method === 'DELETE' && seg[0] === 'auth' && seg[1] === 'tokens' && seg.length === 3) {
        db.tokens = db.tokens.filter(t => t.token_id !== seg[2])
        return { ok: true }
    }
    return undefined
}
