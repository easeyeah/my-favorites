/** D214 内部运营协议客户端/服务端签名、重放防护与幂等重试 */
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { AUDIT_SIGNATURE_WINDOW_MS, OPS_ENDPOINTS, OPS_HEADERS, OPS_PROTOCOL_VERSION } from '@mf/shared'
import { OpsClient, OpsError, ReplayGuard, signOpsRequest } from '../../src/deployment/ops-client'
import { startMockOpsServer, type MockOpsServer } from './mock-ops-http'
import { MockOps, TESTS_INSTANCE_ID, TESTS_SERVICE_TOKEN } from './mock-ops'

let server: MockOpsServer | undefined
afterEach(async () => {
    await server?.close()
    server = undefined
})

describe('D214 运营协议签名与身份校验', () => {
    it('签名请求可访问权益接口；错误凭据/缺少签名/篡改/重放均被拒绝', async () => {
        server = await startMockOpsServer()
        const client = new OpsClient({
            baseUrl: server.url,
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: TESTS_SERVICE_TOKEN,
        })
        const ent = await client.getEntitlement('user-1')
        expect(ent.protocolVersion).toBe(OPS_PROTOCOL_VERSION)
        expect(ent.snapshot.userId).toBe('user-1')

        const badToken = new OpsClient({
            baseUrl: server.url,
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: 'wrong-service-token-123456',
        })
        await expect(badToken.getEntitlement('user-1')).rejects.toMatchObject({ status: 401 })

        const path = OPS_ENDPOINTS.entitlement('user-1')
        const noHeaders = await fetch(`${server.url}${path}`)
        expect(noHeaders.status).toBe(401)
        expect(((await noHeaders.json()) as { error: string }).error).toBe('ops_service_identity_required')

        const timestamp = String(Date.now())
        const nonce = randomBytes(12).toString('hex')
        const signature = signOpsRequest({
            serviceToken: TESTS_SERVICE_TOKEN,
            method: 'GET',
            path,
            timestamp,
            nonce,
            body: '',
        })
        const headers = {
            [OPS_HEADERS.instanceId]: TESTS_INSTANCE_ID,
            [OPS_HEADERS.timestamp]: timestamp,
            [OPS_HEADERS.nonce]: nonce,
            [OPS_HEADERS.signature]: signature,
        }
        expect((await fetch(`${server.url}${path}`, { headers })).status).toBe(200)
        // 重放同一 nonce 被拒绝
        const replay = await fetch(`${server.url}${path}`, { headers })
        expect(replay.status).toBe(401)
        expect(((await replay.json()) as { error: string }).error).toBe('ops_signature_replayed')
        // 篡改签名被拒绝
        const tampered = await fetch(`${server.url}${path}`, {
            headers: { ...headers, [OPS_HEADERS.nonce]: randomBytes(12).toString('hex') },
        })
        expect(tampered.status).toBe(401)
    })

    it('预留响应丢失时用同一 requestId 重试去重：运营侧只记一次', async () => {
        const ops = new MockOps()
        ops.dropFirstReserveResponse = true
        server = await startMockOpsServer({ ops })
        const client = new OpsClient({
            baseUrl: server.url,
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: TESTS_SERVICE_TOKEN,
        })
        const reserved = await client.reserveAi({
            requestId: 'req-retry-1',
            userId: 'user-2',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 1,
        })
        expect(reserved.status).toBe('reserved')
        expect(ops.calls.filter(c => c.method === 'reserveAi')).toHaveLength(2)
        expect(ops.reservations.size).toBe(1)
        await client.settleAi({ requestId: 'req-retry-1', userId: 'user-2', actualPoints: 0, outcome: 'success' })
        expect(ops.reservations.get('req-retry-1')?.status).toBe('settled')
        // 对账查询
        const status = await client.getAiReservationStatus('req-retry-1')
        expect(status.status).toBe('settled')
    })

    it('按账号列出和读取订单时查询串参与签名，别人的订单按找不到处理', async () => {
        server = await startMockOpsServer()
        const client = new OpsClient({
            baseUrl: server.url,
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: TESTS_SERVICE_TOKEN,
        })
        const created = await client.createCheckout({ userId: 'user-pay', kind: 'purchase', channel: 'mock' })
        await client.mockPay(created.orderId, 'user-pay')
        const listed = await client.listUserBillingOrders('user-pay', { status: 'paid', page: 1, pageSize: 10 })
        expect(listed.total).toBe(1)
        expect(listed.orders[0]?.orderId).toBe(created.orderId)
        const detail = await client.getUserBillingOrder('user-pay', created.orderId)
        expect(detail.status).toBe('paid')
        expect(detail.providerRef).toBe(created.orderId)
        await expect(client.getUserBillingOrder('other-user', created.orderId)).rejects.toMatchObject({ status: 404 })
        const empty = await client.listUserBillingOrders('other-user')
        expect(empty.total).toBe(0)
        expect(empty.orders).toEqual([])
    })

    it('运营不可达返回结构化错误，不泄露内部细节', async () => {
        const client = new OpsClient({
            baseUrl: 'http://127.0.0.1:1',
            instanceId: TESTS_INSTANCE_ID,
            serviceToken: TESTS_SERVICE_TOKEN,
            timeoutMs: 500,
        })
        await expect(client.getEntitlement('user-x')).rejects.toBeInstanceOf(OpsError)
    })
})

it('对端时钟超前时 nonce 保留至签名窗口结束', () => {
    const guard = new ReplayGuard()
    const ts = 1000
    expect(guard.checkAndConsume('once', ts - 100, ts)).toBe(true)
    expect(guard.checkAndConsume('once', ts + AUDIT_SIGNATURE_WINDOW_MS, ts)).toBe(false)
})
