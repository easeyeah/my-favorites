#!/usr/bin/env node
/**
 * D214 公开 CI/本地协议模拟服务（私有运营系统的公开契约替身）：
 * 仅实现 /internal/v1 权益与 AI 预留/结算/释放/对账端点，内存状态、无真实计费与密钥。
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
const balances = new Map()
const analyticsRollups = new Map()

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
    aiPoints: balances.has(userId) ? balances.get(userId) : 1000,
    updatedAt: new Date().toISOString(),
    validUntil: new Date(Date.now() + 60_000).toISOString(),
})

function reserve(req) {
    if (reservations.has(req.requestId)) return { status: 'reserved', balance: balances.get(req.userId) ?? 1000 }
    const balance = balances.has(req.userId) ? balances.get(req.userId) : (snapshotFor(req.userId).aiPoints ?? 0)
    if (balance < req.estimatedPoints) return { status: 'insufficient', balance, reason: 'insufficient points' }
    balances.set(req.userId, balance - req.estimatedPoints)
    reservations.set(req.requestId, { userId: req.userId, estimated: req.estimatedPoints, status: 'reserved' })
    return { status: 'reserved', balance: balance - req.estimatedPoints }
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
            if (m[2] === 'settle' && row.status === 'reserved') {
                const b = JSON.parse(body || '{}')
                row.status = 'settled'
                const refund = row.estimated - (Number(b.actualPoints) || row.estimated)
                balances.set(row.userId, (balances.get(row.userId) ?? 0) + refund)
            }
            if (m[2] === 'release' && row.status === 'reserved') {
                row.status = 'released'
                balances.set(row.userId, (balances.get(row.userId) ?? 0) + row.estimated)
            }
            return send(200, { balance: balances.get(row.userId) ?? 0 })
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
                balance: balances.get(row.userId) ?? 0,
            })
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
