import { describe, expect, it } from 'vitest'
import { OPS_PROTOCOL_VERSION, type BillingOrderView } from '@mf/shared'
import { formatPaymentAmount, formatShanghaiDateTime, toPaymentRecord } from './payment-history'

const paid: BillingOrderView = {
    protocolVersion: OPS_PROTOCOL_VERSION,
    orderId: 'ord_f8235384556b4456a0f3',
    userId: 'f0b0afb9-1fdd-44a8-abc4-7ecdfd83dacd',
    kind: 'purchase',
    cents: 9900,
    channel: 'mock',
    channelLabel: '预览支付',
    status: 'paid',
    createdAt: '2026-12-25T04:38:39.304Z',
    paidAt: '2026-12-25T04:54:56.398Z',
    providerRef: 'ord_f8235384556b4456a0f3',
}

describe('支付记录展示映射', () => {
    it('金额固定两位小数，支付时间转到上海时区', () => {
        expect(formatPaymentAmount(9900)).toBe('¥99.00')
        expect(formatShanghaiDateTime('2026-12-25T04:54:56.398Z')).toBe('2026-12-25 12:54:56')
        expect(formatShanghaiDateTime('2026-12-25T04:38:39.304Z')).toBe('2026-12-25 12:38:39')
    })

    it('已支付预览单显示开通 Pro、预览支付和托管结果', () => {
        const record = toPaymentRecord(paid, { hostingExpiresAt: '2027-12-25T04:54:56.398Z' })
        expect(record).toMatchObject({
            product: '开通 Pro',
            amount: '¥99.00',
            statusLabel: '已支付',
            paymentMethod: '预览支付',
            preview: true,
            paidAtLabel: '2026-12-25 12:54:56',
            createdAtLabel: '2026-12-25 12:38:39',
            timeLabel: '2026-12-25 12:54:56',
            providerRef: 'ord_f8235384556b4456a0f3',
            previewNote: '本笔为预览支付，用于测试开通或续费。',
        })
        expect(record.hostingResult).toContain('2027-12-25 12:54:56')
        expect(record.payUrl).toBeUndefined()
    })

    it('待支付用下单时间，过期单不给支付地址以外的已支付字段', () => {
        const pending = toPaymentRecord({
            ...paid,
            status: 'pending',
            paidAt: undefined,
            providerRef: undefined,
        }, { payUrl: 'http://127.0.0.1:4301/pay/mock/ord_pending' })
        expect(pending.statusLabel).toBe('待支付')
        expect(pending.timeLabel).toBe('2026-12-25 12:38:39')
        expect(pending.payUrl).toBe('http://127.0.0.1:4301/pay/mock/ord_pending')
        expect(pending.providerRef).toBeNull()
        expect(pending.hostingResult).toBeUndefined()

        const expired = toPaymentRecord({ ...paid, status: 'expired', paidAt: undefined, providerRef: undefined })
        expect(expired.statusLabel).toBe('已过期')
        expect(expired.payUrl).toBeUndefined()
        expect(expired.timeLabel).toBe('2026-12-25 12:38:39')
    })
})
