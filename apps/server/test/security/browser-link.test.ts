import { it, expect, vi } from 'vitest'
import { makeEnv } from '../test-env'
import { MockOps } from '../deployment/mock-ops'
import { LINK_TTL_MS } from '../../src/routes/browser-link'

it('D195 登录只有一次，票据绑定用途、账号、时限和原会话', async () => {
    const env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
    try {
        const post = async (path: string, data: object, token = '', origin = 'https://example.org') =>
            env.app.request(path, {
                method: 'POST',
                headers: { origin, 'content-type': 'application/json', authorization: 'Bearer ' + token },
                body: JSON.stringify(data),
            })
        const register = async (username: string) =>
            (
                (await (
                    await post('/auth/register', { username, password: 'a-test-password', label: 'extension' })
                ).json()) as { token: string }
            ).token
        const a = await register('alice195'),
            b = await register('bob195')
        const issue = '/api/v1/auth/browser-ticket'
        const verify = '/api/v1/auth/browser-verify'
        const login = '/auth/browser-login'
        const ticket = async (action = 'login') =>
            (await post(issue, { action }, a, 'chrome-extension://' + 'a'.repeat(32))).json() as Promise<{
                code: string
            }>
        expect((await post(issue, { action: 'login' }, a)).status).toBe(403)
        expect((await post(issue, { action: 'unregistered' }, a)).status).toBe(400)
        const once = await ticket()
        const response = await post(login, once)
        expect(response.status).toBe(200)
        expect(((await response.json()) as { token: string }).token).not.toBe(a)
        expect((await post(login, once)).status).toBe(403)
        expect((await post(login, await ticket('enable'))).status).toBe(403)
        expect((await post(verify, { ...(await ticket('enable')), action: 'enable' }, b)).status).toBe(403)
        expect((await post(verify, { ...(await ticket('enable')), action: 'disable' }, a)).status).toBe(400)
        const logout = { ...(await ticket('logout')), action: 'logout' }
        expect((await post(verify, logout, b)).status).toBe(403)
        expect((await post(verify, logout, a)).status).toBe(400)
        const mine = { ...(await ticket('logout')), action: 'logout' }
        expect(await (await post(verify, mine, a)).json()).toMatchObject({ userId: env.registry.resolveToken(a)?.userId })
        expect((await post(verify, mine, a)).status).toBe(400)
        const expired = await ticket()
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + LINK_TTL_MS + 1)
        expect((await post(login, expired)).status).toBe(403)
        vi.restoreAllMocks()
        const revoked = await ticket()
        env.registry.revokeByRawToken(a)
        expect((await post(login, revoked)).status).toBe(403)
    } finally {
        vi.restoreAllMocks()
        env.cleanup()
    }
})

it('D202 网页授权仅指定插件可确认，拒绝错号、重放、过期与撤销，已有账号复用', async () => {
    const env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
    try {
        const { randomBytes, createHash } = await import('node:crypto')
        const extensionId = 'b'.repeat(32)
        const origin = 'chrome-extension://' + extensionId
        const post = (path: string, data: object, token = '', source = 'https://example.org') =>
            env.app.request(path, {
                method: 'POST',
                headers: {
                    origin: source,
                    'content-type': 'application/json',
                    ...(token ? { authorization: 'Bearer ' + token } : {}),
                },
                body: JSON.stringify(data),
            })
        const register = async (username: string) =>
            (
                (await (
                    await post('/auth/register', { username, password: 'test-password-201', label: 'web-admin' })
                ).json()) as { token: string }
            ).token
        const web = await register('alice201')
        const other = await register('bob201')
        const issue = async () => {
            const secret = randomBytes(32).toString('hex')
            const challenge = createHash('sha256').update(secret).digest('hex')
            const request = { action: 'pair', challenge, extensionId }
            expect(await (await post('/api/v1/auth/browser-ticket', request, web)).json()).toEqual({ ready: true })
            expect((await post('/api/v1/auth/browser-ticket', request, other)).status).toBe(409)
            return secret
        }
        const redeem = (secret: string, step = 'confirm', token = '', source = origin) =>
            post('/auth/browser-pair', { secret, step }, token, source)
        const secret = await issue()
        expect((await redeem(secret, 'confirm', '', 'chrome-extension://' + 'c'.repeat(32))).status).toBe(403)
        expect((await redeem(secret, 'preview', other)).status).toBe(403)
        expect((await redeem(secret, 'confirm', other)).status).toBe(403)
        expect(await (await redeem(secret, 'preview')).json()).toEqual({ username: 'alice201', userId: env.registry.resolveToken(web)?.userId })
        const { token } = (await (await redeem(secret)).json()) as { token: string }
        expect(token).not.toBe(web)
        expect(env.registry.resolveToken(token)?.label).toBe('extension')
        expect((await redeem(secret)).status).toBe(403)
        expect(await (await redeem(await issue(), 'confirm', token)).json()).toEqual({
            username: 'alice201',
            reused: true,
        })
        const expired = await issue()
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + LINK_TTL_MS + 1)
        expect((await redeem(expired)).status).toBe(403)
        vi.restoreAllMocks()
        const revoked = await issue()
        env.registry.revokeByRawToken(web)
        expect((await redeem(revoked)).status).toBe(403)
        expect(env.registry.resolveToken(token)?.label).toBe('extension')
    } finally {
        vi.restoreAllMocks()
        env.cleanup()
    }
})
