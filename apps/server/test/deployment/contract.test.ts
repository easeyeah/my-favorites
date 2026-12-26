/** D215 公开契约测试只访问本地模拟服务，真实联调在独立运营仓运行。 */
import { describe, expect, it } from 'vitest'
import { OPS_PROTOCOL_VERSION } from '@mf/shared'
import { OpsClient } from '../../src/deployment/ops-client'

const port = Number(process.env.OPS_MOCK_PORT)
const enabled = Number.isInteger(port) && port > 0 && port <= 65535
const userId = 'ci-user'

describe.skipIf(!enabled)('D214 内部运营协议契约（本地模拟服务）', () => {
    it('权益读取协议版本与快照字段兼容', async () => {
        const client = new OpsClient({
            baseUrl: `http://127.0.0.1:${port}`,
            instanceId: 'ci-instance',
            serviceToken: 'ci-ops-service-token-123',
        })
        const response = await client.getEntitlement(userId)
        expect(response.protocolVersion).toBe(OPS_PROTOCOL_VERSION)
        expect(response.snapshot.userId).toBe(userId)
        expect(['free', 'pro']).toContain(response.snapshot.plan)
        expect(['active', 'trial', 'expired']).toContain(response.snapshot.hostingState)
        expect(typeof response.snapshot.readOnly).toBe('boolean')
        expect(response.snapshot.officialAi === true || response.snapshot.officialAi === false).toBe(true)
        expect(Number.isFinite(Date.parse(response.snapshot.validUntil))).toBe(true)
    })

    it('支付目录与下单协议兼容', async () => {
        const client = new OpsClient({
            baseUrl: `http://127.0.0.1:${port}`,
            instanceId: 'ci-instance',
            serviceToken: 'ci-ops-service-token-123',
        })
        const catalog = await client.billingCatalog()
        expect(catalog.purchaseCents).toBe(9900)
        expect(catalog.renewCents).toBe(3900)
        expect(catalog.paymentReady).toBe(true)
        const order = await client.createCheckout({ userId, kind: 'renew', channel: 'mock' })
        expect(order.cents).toBe(3900)
        expect(order.status).toBe('pending')
        const paid = await client.mockPay(order.orderId, userId)
        expect(paid.status).toBe('paid')
    })
})
