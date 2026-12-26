/**
 * D237：专用 MCP 令牌——不过期、仅能访问 /mcp、轮换即失效；登录会话仍可调 MCP。
 */
import { randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { clearLoginFailures } from '../../src/security/security'

let env: TestEnv
afterEach(() => env?.cleanup())

const pass = (): string => randomBytes(12).toString('hex')

async function login(adminPassword: string): Promise<string> {
    clearLoginFailures('admin-env:local')
    const res = await env.app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: adminPassword, label: 'web-admin' }),
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { token: string }).token
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })

describe('D237 MCP 专用令牌', () => {
    it('签发后可调 MCP，不能调其他 API；登录令牌仍可调 MCP', async () => {
        const adminPassword = pass()
        env = makeEnv(null, false, { adminPassword })
        const session = await login(adminPassword)

        const issued = await env.app.request('/api/v1/auth/mcp-token', {
            method: 'POST',
            headers: bearer(session),
        })
        expect(issued.status).toBe(200)
        const { token: mcpToken } = (await issued.json()) as { token: string }
        expect(mcpToken.length).toBeGreaterThan(10)

        const mcp = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: bearer(mcpToken),
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
        expect(mcp.status).toBe(200)

        const blocked = await env.app.request('/api/v1/bookmarks', { headers: bearer(mcpToken) })
        expect(blocked.status).toBe(403)
        expect(((await blocked.json()) as { error: string }).error).toBe('mcp_token_scope')

        const pendingGone = await env.app.request('/api/v1/mcp/pending-deletes', { headers: bearer(mcpToken) })
        expect(pendingGone.status).toBe(403)
        expect(((await pendingGone.json()) as { error: string }).error).toBe('mcp_token_scope')

        const confirmViaMcp = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: { ...bearer(mcpToken), 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'deletes_pending', arguments: {} } }),
        })
        expect(confirmViaMcp.status).toBe(200)

        const sessionMcp = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: bearer(session),
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        })
        expect(sessionMcp.status).toBe(200)
    })

    it('重新签发使旧令牌失效；撤销其他会话不影响 MCP 令牌', async () => {
        const adminPassword = pass()
        env = makeEnv(null, false, { adminPassword })
        const session = await login(adminPassword)
        const first = (await (
            await env.app.request('/api/v1/auth/mcp-token', { method: 'POST', headers: bearer(session) })
        ).json()) as { token: string }
        const second = (await (
            await env.app.request('/api/v1/auth/mcp-token', { method: 'POST', headers: bearer(session) })
        ).json()) as { token: string }

        const stale = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: bearer(first.token),
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        })
        expect(stale.status).toBe(401)

        const other = env.registry.createToken('self', 'other-session')
        const revoked = await env.app.request('/api/v1/auth/tokens/revoke-others', {
            method: 'POST',
            headers: bearer(session),
        })
        expect(((await revoked.json()) as { revoked: number }).revoked).toBe(1)
        expect(env.registry.hasToken(other.token)).toBe(false)

        const still = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: bearer(second.token),
            body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        })
        expect(still.status).toBe(200)

        const gone = await env.app.request('/api/v1/auth/mcp-token', {
            method: 'DELETE',
            headers: bearer(session),
        })
        expect(((await gone.json()) as { revoked: boolean }).revoked).toBe(true)
        const after = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: bearer(second.token),
            body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        })
        expect(after.status).toBe(401)
    })
})
