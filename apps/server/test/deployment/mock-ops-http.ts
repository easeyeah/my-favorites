/**
 * 运营协议模拟 HTTP 服务（公开 CI/云端集成测试用）：
 * 实现与 OpsClient 对应的 /internal/v1 端点，并按实例 ID + 时间戳 + nonce + HMAC 校验调用方身份。
 * 公开契约测试仅连接本地模拟器，私有联调在运营仓独立执行。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OPS_ENDPOINTS } from '@mf/shared'
import { OpsError, verifyInboundOpsRequest } from '../../src/deployment/ops-client'
import { MockOps, TESTS_INSTANCE_ID, TESTS_SERVICE_TOKEN } from './mock-ops'

export interface MockOpsServer {
    url: string
    close(): Promise<void>
    ops: MockOps
}

export async function startMockOpsServer(
    opts: {
        ops?: MockOps
        instanceId?: string
        serviceToken?: string
        rejectAuth?: boolean
    } = {},
): Promise<MockOpsServer> {
    const ops = opts.ops ?? new MockOps()
    const instanceId = opts.instanceId ?? TESTS_INSTANCE_ID
    const serviceToken = opts.serviceToken ?? TESTS_SERVICE_TOKEN

    const readBody = (req: IncomingMessage): Promise<string> =>
        new Promise((resolve, reject) => {
            const chunks: Buffer[] = []
            req.on('data', c => chunks.push(Buffer.from(c)))
            req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            req.on('error', reject)
        })

    const send = (res: ServerResponse, status: number, body: unknown) => {
        const text = JSON.stringify(body)
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
        res.end(text)
    }

    const server = createServer(async (req, res) => {
        try {
            const body = await readBody(req)
            const url = new URL(req.url ?? '/', 'http://127.0.0.1')
            const path = url.pathname + url.search
            if (!opts.rejectAuth) {
                const verdict = verifyInboundOpsRequest({
                    instanceId,
                    serviceToken,
                    method: req.method ?? 'GET',
                    path,
                    body,
                    headers: { get: name => req.headers[name] as string | undefined },
                })
                if (!verdict.ok) {
                    send(res, 401, { error: verdict.error, message: 'invalid service identity' })
                    return
                }
            }
            const method = req.method ?? 'GET'
            if (method === 'GET' && url.pathname === OPS_ENDPOINTS.entitlement('__probe__').replace('__probe__', '')) {
                // 未命中：正常走下面 pattern
            }
            const entMatch = /^\/internal\/v1\/entitlements\/([^/]+)$/.exec(url.pathname)
            if (method === 'GET' && entMatch) {
                const userId = decodeURIComponent(entMatch[1]!)
                send(res, 200, await ops.getEntitlement(userId))
                return
            }
            if (method === 'POST' && url.pathname === OPS_ENDPOINTS.aiReserve) {
                send(res, 200, await ops.reserveAi(JSON.parse(body || '{}')))
                return
            }
            const settleMatch = /^\/internal\/v1\/ai\/reservations\/([^/]+)\/settle$/.exec(url.pathname)
            if (method === 'POST' && settleMatch) {
                send(res, 200, await ops.settleAi(JSON.parse(body || '{}')))
                return
            }
            const releaseMatch = /^\/internal\/v1\/ai\/reservations\/([^/]+)\/release$/.exec(url.pathname)
            if (method === 'POST' && releaseMatch) {
                send(res, 200, await ops.releaseAi(JSON.parse(body || '{}')))
                return
            }
            const statusMatch = /^\/internal\/v1\/ai\/reservations\/([^/]+)$/.exec(url.pathname)
            if (method === 'GET' && statusMatch) {
                const requestId = decodeURIComponent(statusMatch[1]!)
                send(res, 200, await ops.getAiReservationStatus(requestId))
                return
            }
            if (method === 'POST' && url.pathname === OPS_ENDPOINTS.analyticsRollups) {
                send(res, 200, await ops.pushAnalyticsRollup(JSON.parse(body || '{}')))
                return
            }
            if (method === 'POST' && url.pathname === OPS_ENDPOINTS.baseUrlObserve) {
                send(res, 200, await ops.observeBaseUrl(JSON.parse(body || '{}')))
                return
            }
            if (method === 'GET' && url.pathname === OPS_ENDPOINTS.billingCatalog) {
                send(res, 200, await ops.billingCatalog())
                return
            }
            if (method === 'POST' && url.pathname === OPS_ENDPOINTS.billingCheckout) {
                send(res, 200, await ops.createCheckout(JSON.parse(body || '{}')))
                return
            }
            const userOrdersMatch = /^\/internal\/v1\/billing\/users\/([^/]+)\/orders(?:\/([^/]+))?$/.exec(url.pathname)
            if (userOrdersMatch && method === 'GET') {
                const userId = decodeURIComponent(userOrdersMatch[1]!)
                const orderId = userOrdersMatch[2] ? decodeURIComponent(userOrdersMatch[2]) : ''
                if (orderId) {
                    send(res, 200, await ops.getUserBillingOrder(userId, orderId))
                    return
                }
                const status = url.searchParams.get('status')
                if (status && status !== 'pending' && status !== 'paid' && status !== 'expired') {
                    send(res, 400, { error: 'ops_400', hint: 'status 无效', message: 'status 无效' })
                    return
                }
                send(res, 200, await ops.listUserBillingOrders(userId, {
                    ...(status ? { status: status as 'pending' | 'paid' | 'expired' } : {}),
                    page: Number(url.searchParams.get('page') ?? '1') || 1,
                    pageSize: Number(url.searchParams.get('pageSize') ?? '20') || 20,
                }))
                return
            }
            const orderMatch = /^\/internal\/v1\/billing\/orders\/([^/]+)(?:\/(mock-pay))?$/.exec(url.pathname)
            if (orderMatch) {
                const orderId = decodeURIComponent(orderMatch[1]!)
                if (method === 'GET' && !orderMatch[2]) {
                    send(res, 200, await ops.getBillingOrder(orderId))
                    return
                }
                if (method === 'POST' && orderMatch[2] === 'mock-pay') {
                    const payload = JSON.parse(body || '{}') as { userId?: string }
                    send(res, 200, await ops.mockPay(orderId, payload.userId ?? ''))
                    return
                }
            }
            send(res, 404, { error: 'not_found', message: `unknown ops endpoint ${method} ${url.pathname}` })
        } catch (err) {
            if (err instanceof OpsError) {
                const status = err.status ?? (err.code === 'timeout' ? 503 : 500)
                send(res, status, { error: err.code, message: err.message })
                return
            }
            send(res, 500, { error: 'mock_ops_error', message: err instanceof Error ? err.message : String(err) })
        }
    })

    await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => resolve())
    })
    const port = (server.address() as AddressInfo).port
    return {
        url: `http://127.0.0.1:${port}`,
        ops,
        close: () =>
            new Promise<void>(resolve => {
                server.close(() => resolve())
            }),
    }
}
