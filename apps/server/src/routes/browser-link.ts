import { isBrowserAction } from '@mf/shared'
import { normalizeClientId } from '../db/registry'
import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { clientKeyOf, type RouteContext } from './context'

// 短期票据只覆盖一次页面握手或一次本机操作。进程重启后重新申请。
export const LINK_TTL_MS = 30_000
export const MAX_LINKS = 512 // NAS 单进程限制未消费票据的内存占用
export function mountBrowserLink(root: Hono, api: Hono, ctx: RouteContext) {
    const { registry, instanceId } = ctx
    type Ticket = { userId: string; tokenId: string; action: string; expires: number; extensionId?: string }
    const pending = new Map<string, Ticket>()
    const identity = (c: Context) =>
        registry.resolveToken((c.req.header('authorization') ?? '').replace(/^Bearer /, ''))
    function consume(code: unknown, action: string) {
        if (typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return
        const ticket = pending.get(code)
        pending.delete(code)
        if (!ticket || ticket.action !== action || ticket.expires <= Date.now()) return
        if (!registry.activeSession(ticket.userId, ticket.tokenId)) return
        return ticket
    }
    api.post('/auth/browser-ticket', async c => {
        const body = await c.req.json().catch(() => null)
        const action = body?.action
        const session = identity(c)
        if (!session || (action !== 'login' && action !== 'pair' && !isBrowserAction(action)))
            return c.json({ error: 'invalid_request' }, 400)
        if (
            action === 'login' &&
            (session.label !== 'extension' || !/^chrome-extension:\/\/[a-p]{32}$/.test(c.req.header('origin') ?? ''))
        )
            return c.json({ error: 'extension_required' }, 403)
        const now = Date.now()
        for (const [key, t] of pending) if (t.expires <= now) pending.delete(key)
        if (pending.size >= MAX_LINKS) return c.json({ error: 'busy', hint: '请稍后重试' }, 429)
        if (action === 'pair') {
            const { challenge, extensionId } = body
            if (
                typeof challenge !== 'string' ||
                !/^[a-f0-9]{64}$/.test(challenge) ||
                typeof extensionId !== 'string' ||
                !/^[a-p]{32}$/.test(extensionId)
            )
                return c.json({ error: 'invalid_request' }, 400)
            const key = 'pair:' + challenge
            if (pending.has(key)) return c.json({ error: 'duplicate' }, 409)
            pending.set(key, {
                userId: session.userId,
                tokenId: session.tokenId,
                action,
                extensionId,
                expires: now + LINK_TTL_MS,
            })
            return c.json({ ready: true })
        }
        const code = randomBytes(32).toString('hex')
        pending.set(code, { userId: session.userId, tokenId: session.tokenId, action, expires: now + LINK_TTL_MS })
        c.header('Cache-Control', 'no-store')
        return c.json({ code })
    })
    api.post('/auth/browser-verify', async c => {
        const body = await c.req.json().catch(() => null)
        const session = identity(c)
        const ticket = consume(body?.code, body?.action)
        if (!ticket || !isBrowserAction(ticket.action))
            return c.json({ error: 'expired', hint: '操作授权失效，请重新操作' }, 400)
        if (!session || session.userId !== ticket.userId)
            return c.json({ error: 'identity_mismatch', hint: '请确认插件和管理台登录同一账号' }, 403)
        return c.json({ username: registry.findUserById(session.userId)?.username ?? '管理员', userId: session.userId })
    })
    // 网页只收到随机秘密的摘要。预览及确认都由插件证明持有原文，网页无法读取扩展令牌。
    root.post('/auth/browser-pair', async c => {
        const body = await c.req.json().catch(() => null)
        const { secret, step } = body ?? {}
        if (typeof secret !== 'string' || !/^[a-f0-9]{64}$/.test(secret) || !['preview', 'confirm'].includes(step))
            return c.json({ error: 'invalid_request' }, 400)
        const key = 'pair:' + createHash('sha256').update(secret).digest('hex')
        const ticket = pending.get(key)
        if (
            !ticket ||
            ticket.action !== 'pair' ||
            ticket.expires <= Date.now() ||
            c.req.header('origin') !== 'chrome-extension://' + ticket.extensionId ||
            !registry.activeSession(ticket.userId, ticket.tokenId)
        )
            return c.json({ error: 'expired', hint: '请回到管理台重新打开插件' }, 403)
        const existing = c.req.header('authorization') ? identity(c) : undefined
        if (c.req.header('authorization') && existing?.userId !== ticket.userId)
            return c.json(
                {
                    error: 'identity_mismatch',
                    hint: existing ? '账号不一致，请在插件账号菜单中断开原连接。' : '连接已过期，请在插件账号菜单中断开后重新连接。',
                },
                403,
            )
        const username = registry.findUserById(ticket.userId)?.username ?? '管理员'
        c.header('Cache-Control', 'no-store')
        if (step === 'preview') return c.json({ username, userId: ticket.userId })
        pending.delete(key)
        if (existing) return c.json({ username, reused: true })
        const created = registry.createToken(
            ticket.userId,
            'extension',
            undefined,
            normalizeClientId(body?.clientId) ?? normalizeClientId(c.req.header('x-mf-device')),
        )
        registry.audit('auth.login', '通过管理台授权连接浏览器', clientKeyOf(c), {
            scope: 'personal',
            actorUserId: ticket.userId,
            subjectUserId: ticket.userId,
            instanceId,
        })
        return c.json({ username, token: created.token })
    })
    root.post('/auth/browser-login', async c => {
        const payload = (await c.req.json().catch(() => null)) as { code?: unknown; clientId?: unknown } | null
        const ticket = consume(payload?.code, 'login')
        if (!ticket) return c.json({ error: 'expired', hint: '请从插件重新打开管理台' }, 403)
        c.header('Cache-Control', 'no-store')
        const created = registry.createToken(
            ticket.userId,
            'web-admin',
            undefined,
            normalizeClientId(payload?.clientId) ?? normalizeClientId(c.req.header('x-mf-device')),
        )
        registry.audit('auth.login', '通过插件授权登录管理台', clientKeyOf(c), {
            scope: 'personal',
            actorUserId: ticket.userId,
            subjectUserId: ticket.userId,
            instanceId,
        })
        return c.json({ token: created.token })
    })
}
