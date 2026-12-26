#!/usr/bin/env node
/**
 * D214 公开 CI/本地协议模拟服务（私有运营系统的公开契约替身）：
 * 仅实现 /internal/v1 权益、官方模型授权与支付目录/下单端点，内存状态、无真实计费与密钥。
 * 用法：OPS_MOCK_PORT=4100 node scripts/ops-mock.mjs
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const PORT = Number(process.env.OPS_MOCK_PORT ?? process.env.PORT ?? 4100)
const INSTANCE_ID = 'ci-instance'
const SERVICE_TOKEN = 'ci-ops-service-token-123'
const WINDOW_MS = 5 * 60_000
const seenNonces = new Map()
const reservations = new Map()
const analyticsRollups = new Map()
const orders = new Map()

function sign(method, path, timestamp, nonce, body) {
    const bodyHash = createHash('sha256').update(body).digest('hex')
    const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
    return `sha256=${createHmac('sha256', SERVICE_TOKEN).update(canonical).digest('hex')}`
}

function authorized(req, path, body) {
    const instanceId = req.headers['x-mf-instance-id']
    const timestamp = req.headers['x-mf-timestamp']
    const nonce = req.headers['x-mf-nonce']
    const signature = req.headers['x-mf-signature']
    if (!instanceId || !timestamp || !nonce || !signature) return { ok: false, error: 'ops_service_identity_required' }
    if (instanceId !== INSTANCE_ID) return { ok: false, error: 'ops_instance_mismatch' }
    const ts = Number(timestamp)
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > WINDOW_MS) return { ok: false, error: 'ops_signature_expired' }
    const expected = sign(req.method, path, timestamp, nonce, body)
    const a = Buffer.from(String(signature))
    const b = Buffer.from(expected)
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, error: 'ops_signature_invalid' }
    for (const [k, v] of seenNonces) if (Date.now() - v > WINDOW_MS) seenNonces.delete(k)
    if (seenNonces.has(nonce)) return { ok: false, error: 'ops_signature_replayed' }
    seenNonces.set(nonce, ts)
    return { ok: true }
}

const snapshotFor = userId => ({
    userId,
    plan: process.env.MF_OPS_PLAN === 'free' ? 'free' : 'pro',
    pro: process.env.MF_OPS_PLAN !== 'free',
    hostingState: process.env.MF_OPS_STATE === 'expired' ? 'expired' : 'active',
    hostingExpiresAt: null,
    readOnly: process.env.MF_OPS_STATE === 'expired',
    bookmarkLimit: process.env.MF_OPS_BOOKMARK_LIMIT ? Number(process.env.MF_OPS_BOOKMARK_LIMIT) : null,
    snapshotLimitBytes: null,
    navSiteLimit: null,
    officialAi: process.env.MF_OPS_PLAN !== 'free' && process.env.MF_OPS_STATE !== 'expired',
    aiPoints: 0,
    updatedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 60_000).toISOString(),
})

function reserve(req) {
    const allowed = snapshotFor(req.userId).officialAi === true
    reservations.set(req.requestId, { userId: req.userId, status: allowed ? 'reserved' : 'denied' })
    return {
        status: allowed ? 'reserved' : 'denied',
        balance: 0,
        ...(allowed ? {} : { reason: '官方模型仅对 Pro 且托管有效的账号开放' }),
    }
}

const server = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8')
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const path = url.pathname + url.search
        const send = (status, payload) => {
            const text = JSON.stringify(payload)
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
            res.end(text)
        }
        const auth = authorized(req, path, body)
        if (!auth.ok) return send(401, { error: auth.error, message: 'invalid service identity' })
        let m = /^\/internal\/v1\/entitlements\/([^/]+)$/.exec(url.pathname)
        if (req.method === 'GET' && m) {
            const userId = decodeURIComponent(m[1])
            return send(200, { protocolVersion: 1, revision: '1', snapshot: snapshotFor(userId) })
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/ai/reservations') {
            const b = JSON.parse(body || '{}')
            const r = reserve(b)
            return send(200, {
                protocolVersion: 1,
                requestId: b.requestId,
                reservationId: `res-${b.requestId}`,
                status: r.status,
                balance: r.balance,
                ...(r.reason ? { reason: r.reason } : {}),
            })
        }
        m = /^\/internal\/v1\/ai\/reservations\/([^/]+)\/(settle|release)$/.exec(url.pathname)
        if (req.method === 'POST' && m) {
            const requestId = decodeURIComponent(m[1])
            const row = reservations.get(requestId)
            if (!row) return send(404, { error: 'reservation_not_found', message: 'reservation not found' })
            if (m[2] === 'settle' && row.status === 'reserved') row.status = 'settled'
            if (m[2] === 'release' && row.status === 'reserved') row.status = 'released'
            return send(200, { balance: 0 })
        }
        m = /^\/internal\/v1\/ai\/reservations\/([^/]+)$/.exec(url.pathname)
        if (req.method === 'GET' && m) {
            const requestId = decodeURIComponent(m[1])
            const row = reservations.get(requestId)
            if (!row) return send(200, { protocolVersion: 1, requestId, status: 'unknown' })
            return send(200, {
                protocolVersion: 1,
                requestId,
                status: row.status,
                balance: 0,
            })
        }
        if (req.method === 'GET' && url.pathname === '/internal/v1/billing/catalog') {
            return send(200, {
                protocolVersion: 1,
                purchaseCents: 9900,
                renewCents: 3900,
                channels: [{ id: 'mock', label: '预览支付' }],
                paymentReady: true,
            })
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/billing/checkout') {
            const b = JSON.parse(body || '{}')
            const order = {
                protocolVersion: 1,
                orderId: `ord_${orders.size + 1}`,
                userId: b.userId,
                kind: b.kind,
                cents: b.kind === 'purchase' ? 9900 : 3900,
                channel: b.channel,
                channelLabel: b.channel === 'mock' ? '预览支付' : b.channel === 'wechat' ? '微信支付' : '支付宝',
                status: 'pending',
                createdAt: new Date().toISOString(),
                payUrl: `/pay/mock/ord_${orders.size + 1}`,
            }
            orders.set(order.orderId, order)
            return send(200, order)
        }
        m = /^\/internal\/v1\/billing\/users\/([^/]+)\/orders(?:\/([^/]+))?$/.exec(url.pathname)
        if (req.method === 'GET' && m) {
            const userId = decodeURIComponent(m[1])
            const orderId = m[2] ? decodeURIComponent(m[2]) : ''
            if (orderId) {
                const order = orders.get(orderId)
                if (!order || order.userId !== userId) {
                    return send(404, { error: 'ops_404', hint: '未找到订单', message: '未找到订单' })
                }
                return send(200, order)
            }
            const status = url.searchParams.get('status')
            if (status && status !== 'pending' && status !== 'paid' && status !== 'expired') {
                return send(400, { error: 'ops_400', hint: 'status 无效', message: 'status 无效' })
            }
            const pageSize = Math.min(50, Math.max(1, Number(url.searchParams.get('pageSize') ?? '20') || 20))
            const filtered = [...orders.values()]
                .filter(order => order.userId === userId && (!status || order.status === status))
                .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))
            const pages = Math.max(1, Math.ceil(filtered.length / pageSize) || 1)
            const page = Math.min(Math.max(Number(url.searchParams.get('page') ?? '1') || 1, 1), pages)
            const start = (page - 1) * pageSize
            return send(200, {
                protocolVersion: 1,
                userId,
                orders: filtered.slice(start, start + pageSize),
                page,
                pageSize,
                pages: filtered.length === 0 ? 1 : pages,
                total: filtered.length,
            })
        }
        m = /^\/internal\/v1\/billing\/orders\/([^/]+)(?:\/(mock-pay))?$/.exec(url.pathname)
        if (m) {
            const orderId = decodeURIComponent(m[1])
            const order = orders.get(orderId)
            if (!order) return send(404, { error: 'order_not_found', message: 'order not found' })
            if (req.method === 'GET' && !m[2]) return send(200, order)
            if (req.method === 'POST' && m[2] === 'mock-pay') {
                const paid = { ...order, status: 'paid', paidAt: new Date().toISOString(), providerRef: order.orderId }
                orders.set(orderId, paid)
                return send(200, paid)
            }
        }
        if (req.method === 'POST' && url.pathname === '/internal/v1/analytics/rollups') {
            const b = JSON.parse(body || '{}')
            const duplicate = analyticsRollups.has(b.rollupId)
            analyticsRollups.set(b.rollupId, b)
            return send(200, {
                protocolVersion: 1,
                ok: true,
                rollupId: b.rollupId,
                stored: true,
                duplicate,
            })
        }
        send(404, { error: 'not_found', message: `unknown ops endpoint ${req.method} ${url.pathname}` })
    })
})
server.listen(PORT, '127.0.0.1', () => {
    console.log(`[ops-mock] listening on http://127.0.0.1:${PORT} (instance=${INSTANCE_ID})`)
})
