/**
 * D214/D261 账号侧能力：云端订阅展示，以及开通/续费下单。
 * 自建返回 subscription=null；查看订阅失败不阻塞书签等读取能力。
 * 支付记录只按当前登录账号向运营侧查询，前端不能指定别人的账号。
 */
import type { Hono } from 'hono'
import type {
    BillingCatalog,
    BillingChannel,
    BillingKind,
    BillingOrderListQuery,
    BillingOrderStatus,
    EntitlementView,
    PaymentRecordListView,
} from '@mf/shared'
import { currentUserId } from '../db/tenancy'
import { entitlementJson } from '../deployment/guards'
import { OpsError } from '../deployment/ops-client'
import { toPaymentRecord } from '../services/payment-history'
import type { RouteContext } from './context'

const PAYMENT_HISTORY_PAGE_SIZE = 10

function publicPayUrl(payUrl: string | undefined): string | undefined {
    if (!payUrl) return undefined
    if (/^https?:\/\//.test(payUrl)) return payUrl
    const base = (process.env.MF_PAY_PUBLIC_URL ?? '').replace(/\/$/, '')
    return base ? base + payUrl : payUrl
}

function paymentUnavailable(c: { json: (body: unknown, status: number) => Response }, hint: string, status = 404) {
    return c.json({ error: 'payment_unavailable', hint }, status)
}

function orderNotFound(c: { json: (body: unknown, status: number) => Response }) {
    return c.json({ error: 'order_not_found', hint: '未找到该支付记录。' }, 404)
}

function parseListQuery(c: { req: { query: (name: string) => string | undefined } }): BillingOrderListQuery | { error: string } {
    const status = c.req.query('status')
    if (status && status !== 'pending' && status !== 'paid' && status !== 'expired') {
        return { error: 'invalid_status' }
    }
    const pageRaw = c.req.query('page')
    const pageSizeRaw = c.req.query('pageSize')
    const page = pageRaw ? Number(pageRaw) : 1
    const pageSize = pageSizeRaw ? Number(pageSizeRaw) : PAYMENT_HISTORY_PAGE_SIZE
    if (!Number.isInteger(page) || page < 1) return { error: 'invalid_page' }
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 50) return { error: 'invalid_page_size' }
    return {
        ...(status ? { status: status as BillingOrderStatus } : {}),
        page,
        pageSize,
    }
}

async function hostingExpiresAt(ctx: RouteContext, userId: string): Promise<string | null> {
    const snap = await ctx.entitlements.getSnapshot(userId)
    return snap.snapshot?.hostingExpiresAt ?? null
}

async function pendingPayUrl(ctx: RouteContext, orderId: string, userId: string): Promise<string | undefined> {
    if (!ctx.deployment.ops?.getBillingOrder) return undefined
    try {
        const raw = await ctx.deployment.ops.getBillingOrder(orderId)
        if (raw.userId !== userId || raw.status !== 'pending') return undefined
        return publicPayUrl(raw.payUrl)
    } catch {
        return undefined
    }
}

export function mountAccount(api: Hono, ctx: RouteContext): void {
    api.get('/account/entitlement', async c => {
        if (ctx.deployment.kind !== 'cloud') {
            const body: EntitlementView = { deployment: 'selfhosted', subscription: null }
            return c.json(body)
        }
        const res = await ctx.entitlements.getSnapshot(currentUserId())
        if (res.error || !res.snapshot) {
            return entitlementJson(c, res.error ?? { code: 'entitlement_unavailable', hint: '订阅信息暂不可用' })
        }
        const body: EntitlementView = {
            deployment: 'cloud',
            subscription: res.snapshot,
            source: res.source === 'cached' ? 'cached' : 'live',
        }
        return c.json(body)
    })

    api.get('/account/billing', async c => {
        if (ctx.deployment.kind !== 'cloud' || !ctx.deployment.ops?.billingCatalog) {
            return paymentUnavailable(c, '当前服务不提供云端支付。')
        }
        try {
            const catalog = await ctx.deployment.ops.billingCatalog()
            const body: BillingCatalog = {
                ...catalog,
                hint: catalog.paymentReady ? catalog.hint : (catalog.hint ?? '支付尚未开通，请稍后再试或联系运营开通。'),
            }
            return c.json(body)
        } catch (err) {
            const hint = err instanceof OpsError ? err.message : '支付信息暂不可用'
            return paymentUnavailable(c, hint, 503)
        }
    })

    api.post('/account/billing/checkout', async c => {
        if (ctx.deployment.kind !== 'cloud' || !ctx.deployment.ops?.createCheckout) {
            return paymentUnavailable(c, '当前服务不提供云端支付。')
        }
        const body = await c.req.json().catch(() => ({})) as { kind?: BillingKind; channel?: BillingChannel }
        if (body.kind !== 'purchase' && body.kind !== 'renew') {
            return c.json({ error: 'invalid_billing_kind', hint: '请选择开通或续费。' }, 400)
        }
        if (body.channel !== 'mock' && body.channel !== 'alipay' && body.channel !== 'wechat') {
            return c.json({ error: 'invalid_billing_channel', hint: '请选择可用的支付方式。' }, 400)
        }
        try {
            const order = await ctx.deployment.ops.createCheckout({
                userId: currentUserId(),
                kind: body.kind,
                channel: body.channel,
            })
            return c.json({ ...order, payUrl: publicPayUrl(order.payUrl) })
        } catch (err) {
            const status = err instanceof OpsError && err.status ? err.status : 503
            const hint = err instanceof OpsError ? err.message : '暂时无法创建支付订单'
            return c.json({ error: 'payment_unavailable', hint }, status as 400)
        }
    })

    api.get('/account/billing/orders', async c => {
        if (ctx.deployment.kind !== 'cloud' || !ctx.deployment.ops?.listUserBillingOrders) {
            return paymentUnavailable(c, '当前服务不提供云端支付。')
        }
        const query = parseListQuery(c)
        if ('error' in query) {
            return c.json({ error: query.error, hint: '请检查筛选条件后重试。' }, 400)
        }
        const userId = currentUserId()
        try {
            const listed = await ctx.deployment.ops.listUserBillingOrders(userId, query)
            const body: PaymentRecordListView = {
                records: listed.orders
                    .filter(order => order.userId === userId)
                    .map(order => toPaymentRecord(order)),
                total: listed.total,
                page: listed.page,
                pageSize: listed.pageSize,
                pages: listed.pages,
            }
            return c.json(body)
        } catch (err) {
            const hint = '支付记录暂时无法读取，请稍后重试。当前套餐和托管状态仍以云服务页为准。'
            const status = err instanceof OpsError && err.status && err.status < 500 ? err.status : 503
            return c.json({ error: 'payment_history_unavailable', hint }, status === 400 ? 400 : 503)
        }
    })

    api.get('/account/billing/orders/:id', async c => {
        if (ctx.deployment.kind !== 'cloud') {
            return paymentUnavailable(c, '当前服务不提供云端支付。')
        }
        const userId = currentUserId()
        const orderId = c.req.param('id')
        try {
            const order = ctx.deployment.ops?.getUserBillingOrder
                ? await ctx.deployment.ops.getUserBillingOrder(userId, orderId)
                : ctx.deployment.ops?.getBillingOrder
                  ? await ctx.deployment.ops.getBillingOrder(orderId)
                  : null
            if (!order) return paymentUnavailable(c, '当前服务不提供云端支付。')
            if (order.userId !== userId) return orderNotFound(c)
            if (order.status === 'paid') {
                await ctx.entitlements.getSnapshot(userId, { forceRefresh: true })
            }
            const payUrl = order.status === 'pending' ? await pendingPayUrl(ctx, orderId, userId) : undefined
            const expires = order.status === 'paid' ? await hostingExpiresAt(ctx, userId) : null
            return c.json(toPaymentRecord(order, { payUrl, hostingExpiresAt: expires }))
        } catch (err) {
            if (err instanceof OpsError && (err.status === 404 || err.code === 'order_not_found')) {
                return orderNotFound(c)
            }
            const status = err instanceof OpsError && err.status ? err.status : 503
            const hint = err instanceof OpsError ? err.message : '订单暂不可用'
            return c.json({ error: 'payment_unavailable', hint }, status as 400)
        }
    })

    api.post('/account/billing/orders/:id/mock-pay', async c => {
        if (ctx.deployment.kind !== 'cloud' || !ctx.deployment.ops?.mockPay) {
            return c.json({ error: 'payment_unavailable', hint: '当前服务不提供预览支付。' }, 404)
        }
        try {
            const order = await ctx.deployment.ops.mockPay(c.req.param('id'), currentUserId())
            await ctx.entitlements.getSnapshot(currentUserId(), { forceRefresh: true })
            return c.json(order)
        } catch (err) {
            const status = err instanceof OpsError && err.status ? err.status : 503
            const hint = err instanceof OpsError ? err.message : '预览支付失败'
            return c.json({ error: 'payment_unavailable', hint }, status as 400)
        }
    })
}
