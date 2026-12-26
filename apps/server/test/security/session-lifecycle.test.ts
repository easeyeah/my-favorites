import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import {
    SESSION_ABANDONED_ACTIVE_MS,
    SESSION_ABANDONED_GRACE_MS,
    SESSION_IDLE_DAYS,
} from '../../src/db/registry'

let env: TestEnv
afterEach(() => env?.cleanup())

const login = (body: object, headers: Record<string, string> = {}) =>
    env.app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
    })

describe('登录会话自动收口', () => {
    it('同一客户端再次登录会替换旧会话，其他客户端保留', async () => {
        env = makeEnv(null, false, { adminPassword: 'session-pass' })
        const first = (await (
            await login({ password: 'session-pass', label: 'web-admin', clientId: 'browser-aaaa' })
        ).json()) as { token: string }
        const other = (await (
            await login({ password: 'session-pass', label: 'web-admin', clientId: 'browser-bbbb' })
        ).json()) as { token: string }
        const second = (await (
            await login({ password: 'session-pass', label: 'web-admin', clientId: 'browser-aaaa' })
        ).json()) as { token: string; tokenId: string }

        expect(env.registry.hasToken(first.token)).toBe(false)
        expect(env.registry.hasToken(other.token)).toBe(true)
        expect(env.registry.hasToken(second.token)).toBe(true)

        const list = (await (
            await env.app.request('/api/v1/auth/tokens', {
                headers: { authorization: `Bearer ${second.token}`, 'x-mf-device': 'browser-aaaa' },
            })
        ).json()) as { tokens: Array<{ token_id: string; revoked_at: string | null; current?: boolean }> }
        const active = list.tokens.filter(t => !t.revoked_at)
        expect(active).toHaveLength(2)
        expect(active.some(t => t.current && t.token_id === second.tokenId)).toBe(true)
    })

    it('未带客户端标识的重复登录仍各自保留，避免误踢其他设备', async () => {
        env = makeEnv(null, false, { adminPassword: 'session-pass' })
        const a = (await (await login({ password: 'session-pass', label: 'device' })).json()) as { token: string }
        const b = (await (await login({ password: 'session-pass', label: 'device' })).json()) as { token: string }
        expect(env.registry.hasToken(a.token)).toBe(true)
        expect(env.registry.hasToken(b.token)).toBe(true)
    })

    it('签发后很快丢弃的会话过保护窗后失效，持续使用的会话保留', async () => {
        env = makeEnv()
        const abandoned = env.registry.createToken('self', 'web-admin')
        const active = env.registry.createToken('self', 'web-admin')
        const mcp = env.registry.createToken('self', 'mcp', null)
        const created = Date.now() - SESSION_ABANDONED_GRACE_MS - 1_000
        const usedSoon = created + Math.min(2_000, SESSION_ABANDONED_ACTIVE_MS)
        env.registry.db
            .prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_id = ?')
            .run(new Date(created).toISOString(), new Date(usedSoon).toISOString(), abandoned.tokenId)
        env.registry.db
            .prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_id = ?')
            .run(new Date(created).toISOString(), new Date().toISOString(), active.tokenId)
        env.registry.db
            .prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_id = ?')
            .run(new Date(created).toISOString(), new Date(usedSoon).toISOString(), mcp.tokenId)

        expect(env.registry.sweepStaleLoginSessions()).toBe(1)
        expect(env.registry.hasToken(abandoned.token)).toBe(false)
        expect(env.registry.hasToken(active.token)).toBe(true)
        expect(env.registry.hasToken(mcp.token)).toBe(true)
        expect(
            (
                await env.app.request('/api/v1/auth/tokens', {
                    headers: { authorization: `Bearer ${abandoned.token}` },
                })
            ).status,
        ).toBe(401)
        const listed = (await (
            await env.app.request('/api/v1/auth/tokens', {
                headers: { authorization: `Bearer ${active.token}` },
            })
        ).json()) as { tokens: Array<{ token_id: string; revoked_at: string | null }> }
        expect(listed.tokens.find(t => t.token_id === abandoned.tokenId)?.revoked_at).toBeTruthy()
    })

    it('闲置满 7 天的登录会话失效，MCP 令牌不受影响', async () => {
        env = makeEnv()
        const idle = env.registry.createToken('self', 'extension')
        const mcp = env.registry.createToken('self', 'mcp', null)
        const stale = new Date(Date.now() - (SESSION_IDLE_DAYS * 86400_000 + 1_000)).toISOString()
        env.registry.db.prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_id = ?').run(stale, stale, idle.tokenId)
        env.registry.db.prepare('UPDATE tokens SET created_at = ?, last_used_at = ? WHERE token_id = ?').run(stale, stale, mcp.tokenId)

        expect(env.registry.resolveToken(idle.token)).toBeUndefined()
        expect(env.registry.resolveToken(mcp.token)?.label).toBe('mcp')
    })

    it('已有会话带客户端标识请求后，下次同客户端登录会替换它', async () => {
        env = makeEnv(null, false, { adminPassword: 'session-pass' })
        const current = (await (await login({ password: 'session-pass', label: 'web-admin' })).json()) as {
            token: string
        }
        expect(
            (
                await env.app.request('/api/v1/stats', {
                    headers: { authorization: `Bearer ${current.token}`, 'x-mf-device': 'browser-cccc' },
                })
            ).status,
        ).toBe(200)
        const next = (await (
            await login({ password: 'session-pass', label: 'web-admin', clientId: 'browser-cccc' })
        ).json()) as { token: string }
        expect(env.registry.hasToken(current.token)).toBe(false)
        expect(env.registry.hasToken(next.token)).toBe(true)
    })
})
