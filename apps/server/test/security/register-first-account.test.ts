/**
 * D214：自建取消公开注册后的首账号/初始化约定 + 云端注册人数闸 + 限速器内存保护。
 * 原则：自建第一个管理员只能由持有引导凭据的 setup 原子建立（并发只成功一次）；
 * 云端自助注册永远只产生普通用户（首位也无管理权）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { loginRateLimited, recordLoginFailure, resetRateLimits } from '../../src/security/security'
import { MockOps } from '../deployment/mock-ops'

let env: TestEnv | undefined
const savedEnv: Record<string, string | undefined> = {}

function setEnv(key: string, value: string | undefined) {
    if (!(key in savedEnv)) savedEnv[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
}

afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
    }
    for (const k of Object.keys(savedEnv)) delete savedEnv[k]
    env?.cleanup()
    env = undefined
    resetRateLimits()
})

const register = (body: Record<string, unknown>, token?: string) =>
    env!.app.request('/auth/register', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-mf-setup-token': token } : {}),
        },
        body: JSON.stringify(body),
    })

const setup = (password: string, token?: string) =>
    env!.app.request('/api/v1/admin/setup', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(token ? { 'x-mf-setup-token': token } : {}),
        },
        body: JSON.stringify({ password }),
    })

const bootstrapOf = () => fs.readFileSync(path.join(env!.dataDir, 'bootstrap-token.txt'), 'utf8').trim()

describe('D214 自建首启初始化（生产语义）', () => {
    it('公开注册在自建恒被拒绝（即使持引导凭据），不创建用户', async () => {
        setEnv('MF_ENV', 'production')
        env = makeEnv(null)
        expect(env.deployment!.kind).toBe('selfhosted')
        expect(env.deployment!.ops).toBeUndefined() // 自建不持有运营客户端/不调用运营系统
        const res = await register({ username: 'stranger', password: fixturePassword() })
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe('register_closed')
        expect(env.registry.countUsers()).toBe(0)
        // 触发引导凭据生成后带凭据注册同样被拒绝
        await setup(fixturePassword(), undefined)
        const bootstrap = bootstrapOf()
        const withToken = await register({ username: 'stranger', password: fixturePassword() }, bootstrap)
        expect(withToken.status).toBe(403)
        expect(env.registry.countUsers()).toBe(0)
        const health = (await (await env.app.request('/healthz')).json()) as {
            setupRequired?: boolean
            capabilities: { setup: boolean; register: boolean }
        }
        expect(health.setupRequired).toBe(true)
        expect(health.capabilities).toEqual({ setup: true, register: false })
    })

    it('setup 校验引导凭据、并发只成功一次（原子唯一首位管理员）', async () => {
        setEnv('MF_ENV', 'production')
        env = makeEnv(null)
        const denied = await setup(fixturePassword('a'))
        expect(denied.status).toBe(403)
        const bootstrap = bootstrapOf()
        expect(bootstrap.length).toBeGreaterThanOrEqual(24)
        const [r1, r2] = await Promise.all([
            setup(fixturePassword('a'), bootstrap),
            setup(fixturePassword('b'), bootstrap),
        ])
        expect([r1.status, r2.status].sort()).toEqual([200, 400])
        const admin = env.registry.findUserById('self')
        expect(admin).toMatchObject({ username: 'admin', role: 'admin' })
        expect(env.registry.listUsers().filter(u => u.role === 'admin')).toHaveLength(1)
        // 初始化完成后再 setup 一律拒绝
        const again = await setup(fixturePassword('new'), bootstrap)
        expect(again.status).toBe(400)
        expect(((await again.json()) as { error: string }).error).toBe('already_initialized')
        const health = (await (await env.app.request('/healthz')).json()) as {
            setupRequired?: boolean
            capabilities: { setup: boolean; register: boolean }
        }
        expect(health.setupRequired).toBe(false)
        expect(health.capabilities).toEqual({ setup: false, register: false })
    })

    it('云端首位注册者只是普通用户（无管理员/无引导凭据要求）', async () => {
        setEnv('MF_ENV', 'test')
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
        const res = await register({ username: 'first', password: fixturePassword() })
        expect(res.status).toBe(201)
        const user = env.registry.findUserByUsername('first')!
        expect(user.role).toBe('user')
        const me = (await (
            await env.app.request('/api/v1/auth/me', {
                headers: { authorization: `Bearer ${((await res.clone().json()) as { token: string }).token}` },
            })
        ).json()) as { isAdmin: boolean; role: string }
        expect(me).toMatchObject({ isAdmin: false, role: 'user' })
    })

    it('云端 MF_MAX_USERS 人数闸：达上限拒绝注册（防分布式批量注册耗尽磁盘）', async () => {
        setEnv('MF_ENV', 'test')
        setEnv('MF_MAX_USERS', '1')
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
        const first = await register({ username: 'owner', password: fixturePassword() })
        expect(first.status).toBe(201)
        const second = await register({ username: 'alice', password: fixturePassword() })
        expect(second.status).toBe(403)
        expect(((await second.json()) as { error: string }).error).toBe('user_limit_reached')
    })
})

describe('D134：限速器内存保护（海量唯一 key 不无界增长）', () => {
    it('洪水 key 全未过期时按最近尝试淘汰最旧，最新攻击 key 仍被限速', () => {
        for (let i = 0; i < 6; i++) recordLoginFailure('recent-attacker')
        expect(loginRateLimited('recent-attacker')).toBe(true)
        for (let i = 0; i < 10_001; i++) recordLoginFailure(`flood-${i}`)
        expect(loginRateLimited('recent-attacker')).toBe(true)
        expect(loginRateLimited('flood-10000')).toBe(false)
    })
})
