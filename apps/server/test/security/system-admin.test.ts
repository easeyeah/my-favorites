/** D218：自建单用户——实例管理面拆除；manageInstance 恒 false；用户管理 API 410（test 夹具除外）。 */
import { afterEach, describe, expect, it } from 'vitest'
import { fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { provisionUser } from '../helpers/provision-user'

let env: TestEnv

afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

function bearer(token: string): Record<string, string> {
    return { 'content-type': 'application/json', authorization: `Bearer ${token}` }
}

async function loginAdmin() {
    env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
    const res = await env.app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: fixturePassword('main'), label: 'd218' }),
    })
    expect(res.status).toBe(200)
    return ((await res.json()) as { token: string }).token
}

describe('D218 自建单用户与实例管理拆除', () => {
    it('manageInstance 恒 false；系统面板与用户管理 HTTP 410', async () => {
        const token = await loginAdmin()
        const me = (await (
            await env.app.request('/api/v1/auth/me', { headers: bearer(token) })
        ).json()) as { capabilities: { manageInstance: boolean }; isAdmin: boolean; role: string }
        expect(me.role).toBe('admin')
        expect(me.isAdmin).toBe(false)
        expect(me.capabilities.manageInstance).toBe(false)

        for (const path of ['/api/v1/admin/system', '/api/v1/admin/users/self/export'] as const) {
            const res = await env.app.request(path, {
                method: path.includes('export') ? 'GET' : 'GET',
                headers: bearer(token),
            })
            expect(res.status, path).toBe(410)
            expect(((await res.json()) as { error: string }).error).toBe('instance_management_gone')
        }

        const patch = await env.app.request('/api/v1/admin/users/self', {
            method: 'PATCH',
            headers: bearer(token),
            body: JSON.stringify({ role: 'user' }),
        })
        expect(patch.status).toBe(410)
    })

    it('用户面实例审计 410；个人审计仍可用', async () => {
        const token = await loginAdmin()
        const instance = await env.app.request('/api/v1/audit?scope=instance', { headers: bearer(token) })
        expect(instance.status).toBe(410)
        const personal = await env.app.request('/api/v1/audit?scope=personal', { headers: bearer(token) })
        expect(personal.status).toBe(200)
    })

    it('MF_ENV=test 下 POST /admin/users 仍可供夹具建号；库内可直接 provision', async () => {
        const token = await loginAdmin()
        expect(process.env.MF_ENV).toBe('test')
        const created = await env.app.request('/api/v1/admin/users', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({ username: 'fixture_u', password: fixturePassword('b') }),
        })
        expect(created.status).toBe(201)

        const direct = await provisionUser(env, 'direct_u', fixturePassword('b'))
        expect(direct.username).toBe('direct_u')
        expect(env.registry.findUserByUsername('direct_u')).toBeTruthy()
    })

    it('公开注册恒关闭', async () => {
        await loginAdmin()
        const health = (await (await env.app.request('/healthz')).json()) as {
            capabilities: { register: boolean }
        }
        expect(health.capabilities.register).toBe(false)
        const reg = await env.app.request('/auth/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'nope', password: fixturePassword('x') }),
        })
        expect([403, 400, 404]).toContain(reg.status)
    })
})
