/**
 * D214 账号侧只读能力：云端订阅/余额/到期状态展示（viewSubscription 能力）。
 * 自建返回 subscription=null；查看订阅失败不阻塞书签等读取能力。
 */
import type { Hono } from 'hono'
import type { EntitlementView } from '@mf/shared'
import { currentUserId } from '../db/tenancy'
import { entitlementJson } from '../deployment/guards'
import type { RouteContext } from './context'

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
}
