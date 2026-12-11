/**
 * D134 安全批回归：首账号引导凭据保护（注册抢注面收口）+ 注册人数闸 + 限速器内存保护。
 * 原则：「全新生产实例的第一个管理员身份只能由持有引导凭据者建立」——setup 与 register 同等保护。
 */
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { loginRateLimited, recordLoginFailure, resetRateLimits } from '../../src/security/security'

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

const bootstrapOf = () => fs.readFileSync(path.join(env!.dataDir, 'bootstrap-token.txt'), 'utf8').trim()

describe('D134：首账号注册抢注面收口（生产语义）', () => {
    it('全新实例无凭据注册首账号 → 403 setup_token_required，不建用户', async () => {
        setEnv('MF_ENV', 'production')
        env = makeEnv(null)
        const res = await register({ username: 'stranger', password: fixturePassword() })
        expect(res.status).toBe(403)
        expect(((await res.json()) as { error: string }).error).toBe('setup_token_required')
        expect(env.registry.countUsers()).toBe(0)
        // healthz 如实上报 setupRequired（登录/注册页据此显示凭据输入）
        const health = (await (await env.app.request('/healthz')).json()) as { setupRequired?: boolean }
        expect(health.setupRequired).toBe(true)
    })

    it('错误凭据 → 403；正确凭据（header）→ 201 admin，凭据用后即焚', async () => {
        setEnv('MF_ENV', 'production')
        env = makeEnv(null)
        // 先触发凭据生成（setup 通道 503 门槛外的 healthz 不生成；用错误凭据注册触发 ensure）
        await register({ username: 'stranger', password: fixturePassword() }, 'wrong-token')
        const bootstrap = bootstrapOf()
        const bad = await register({ username: 'stranger', password: fixturePassword() }, 'still-wrong')
        expect(bad.status).toBe(403)
        const ok = await register({ username: 'owner', password: fixturePassword() }, bootstrap)
        expect(ok.status).toBe(201)
        const user = env.registry.findUserByUsername('owner')!
        expect(user.role).toBe('admin')
        // 用后即焚：settings 内凭据已删（与 setup 同口径）
        expect(env.registry.getSetting('setup_bootstrap_token')).toBeNull()
        const health = (await (await env.app.request('/healthz')).json()) as { setupRequired?: boolean }
        expect(health.setupRequired).toBe(false)
    })

    it('body.bootstrapToken 通道等价；首账号之后注册普通用户免凭据', async () => {
        setEnv('MF_ENV', 'production')
        env = makeEnv(null)
        await register({ username: 'probe', password: fixturePassword() }) // 触发凭据生成
        const bootstrap = bootstrapOf()
        const ok = await register({ username: 'owner', password: fixturePassword(), bootstrapToken: bootstrap })
        expect(ok.status).toBe(201)
        const second = await register({ username: 'alice', password: fixturePassword() })
        expect(second.status).toBe(201)
        expect(env.registry.findUserByUsername('alice')!.role).toBe('user')
    })

    it('dev/test 语义首账号免凭据（本地开发体验不回归）', async () => {
        setEnv('MF_ENV', 'test')
        env = makeEnv(null)
        const res = await register({ username: 'devowner', password: fixturePassword() })
        expect(res.status).toBe(201)
        expect(env.registry.findUserByUsername('devowner')!.role).toBe('admin')
    })

    it('MF_MAX_USERS 人数闸：达上限拒绝注册（防分布式批量注册耗尽磁盘）', async () => {
        setEnv('MF_ENV', 'test')
        setEnv('MF_MAX_USERS', '1')
        env = makeEnv(null)
        const first = await register({ username: 'owner', password: fixturePassword() })
        expect(first.status).toBe(201)
        const second = await register({ username: 'alice', password: fixturePassword() })
        expect(second.status).toBe(403)
        expect(((await second.json()) as { error: string }).error).toBe('user_limit_reached')
    })
})

describe('D134：限速器内存保护（海量唯一 key 不无界增长）', () => {
    it('洪水 key 全未过期时按最近尝试淘汰最旧，最新攻击 key 仍被限速', () => {
        // 最近的关键 key：6 次失败 → 应被限速
        for (let i = 0; i < 6; i++) recordLoginFailure('recent-attacker')
        expect(loginRateLimited('recent-attacker')).toBe(true)
        // 10001 个唯一 key 各 1 次失败（全部未过期，旧清理路径挡不住）
        for (let i = 0; i < 10_001; i++) recordLoginFailure(`flood-${i}`)
        // 触发清理后：最新 key 不被误淘汰（淘汰最旧），限速仍生效
        expect(loginRateLimited('recent-attacker')).toBe(true)
        // 洪水中的新 key 仍可正常计数（map 未被整体清空）
        expect(loginRateLimited('flood-10000')).toBe(false)
    })
})
