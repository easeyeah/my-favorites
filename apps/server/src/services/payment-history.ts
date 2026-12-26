/**
 * 支付记录展示映射：把运营订单字段转成用户说法。
 * 时间按上海时区精确到秒；金额按人民币两位小数。
 */
import type {
    BillingChannel,
    BillingKind,
    BillingOrderStatus,
    BillingOrderView,
    PaymentRecordView,
} from '@mf/shared'

const PRODUCT_LABEL: Record<BillingKind, string> = {
    purchase: '开通 Pro',
    renew: '续费托管',
}

const STATUS_LABEL: Record<BillingOrderStatus, string> = {
    pending: '待支付',
    paid: '已支付',
    expired: '已过期',
}

const CHANNEL_LABEL: Record<BillingChannel, string> = {
    mock: '预览支付',
    alipay: '支付宝',
    wechat: '微信支付',
}

export function formatPaymentAmount(cents: number): string {
    return `¥${(cents / 100).toFixed(2)}`
}

export function formatShanghaiDateTime(iso: string | null | undefined): string | null {
    if (!iso) return null
    const date = new Date(iso)
    if (Number.isNaN(date.getTime())) return null
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date)
    const value = (type: Intl.DateTimeFormatPartTypes) => parts.find(part => part.type === type)?.value ?? ''
    return `${value('year')}-${value('month')}-${value('day')} ${value('hour')}:${value('minute')}:${value('second')}`
}

export function paymentMethodLabel(channel: BillingChannel, channelLabel?: string): string {
    if (channel === 'mock') return '预览支付'
    return channelLabel?.trim() || CHANNEL_LABEL[channel] || channel
}

export function toPaymentRecord(
    order: BillingOrderView,
    extras: { payUrl?: string; hostingExpiresAt?: string | null } = {},
): PaymentRecordView {
    const createdAt = order.createdAt ?? null
    const paidAt = order.status === 'paid' ? (order.paidAt ?? null) : null
    const createdAtLabel = formatShanghaiDateTime(createdAt)
    const paidAtLabel = formatShanghaiDateTime(paidAt)
    const time = order.status === 'paid' ? paidAt : createdAt
    const preview = order.channel === 'mock'
    const record: PaymentRecordView = {
        orderId: order.orderId,
        kind: order.kind,
        product: PRODUCT_LABEL[order.kind],
        cents: order.cents,
        amount: formatPaymentAmount(order.cents),
        status: order.status,
        statusLabel: STATUS_LABEL[order.status],
        channel: order.channel,
        paymentMethod: paymentMethodLabel(order.channel, order.channelLabel),
        preview,
        createdAt,
        createdAtLabel,
        paidAt,
        paidAtLabel,
        providerRef: order.status === 'paid' ? (order.providerRef ?? null) : null,
        time: time ?? null,
        timeLabel: formatShanghaiDateTime(time),
    }
    if (extras.payUrl && order.status === 'pending') record.payUrl = extras.payUrl
    if (order.status === 'paid') {
        const expiry = formatShanghaiDateTime(extras.hostingExpiresAt)
        record.hostingResult = expiry
            ? `${PRODUCT_LABEL[order.kind]}后，托管已按该单处理。当前托管到期见云服务：${expiry}。`
            : `${PRODUCT_LABEL[order.kind]}后，托管已按该单处理。当前托管到期见云服务。`
        if (preview) record.previewNote = '本笔为预览支付，用于测试开通或续费。'
    }
    return record
}
