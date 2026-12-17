/**
 * D68 多用户内核 + D214 部署策略回归：
 *  - 官方云自助注册只产生普通用户（无实例管理员）；账号/数据隔离、公开 slug、改密码、个人审计合并；
 *  - 自建保留旧密码兼容与管理员建号；公开注册在自建恒关闭；
 *  - setup 门槛：自建生产语义引导凭据原子初始化（仅一次）。
 */
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { MockOps } from '../deployment/mock-ops'

let env: TestEnv

afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

const CRED = 'cloud-fixture-pass-1'

function bearer(token: string): Record<string, string> {
    return { 'content-type': 'application/json', authorization: `Bearer ${token}` }
}

function makeCloud(): TestEnv {
    return makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
}

async function register(
    app: TestEnv['app'],
    username: string,
    password = CRED,
    bootstrap?: string,
): Promise<{ status: number; token?: string; username?: string; error?: string }> {
    const res = await app.request('/auth/register', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            ...(bootstrap ? { 'x-mf-setup-token': bootstrap } : {}),
        },
        body: JSON.stringify({ username, password, label: `device-${username}` }),
    })
    const body = (await res.json()) as { token?: string; username?: string; error?: string }
    return { status: res.status, token: body.token, username: body.username, error: body.error }
}

describe('D214 云端自助注册与登录', () => {
    it('healthz 报告部署形态与登录前能力；注册普通用户 → 201 + 令牌可用 + /auth/me 返回能力', async () => {
        env = makeCloud()
        const health = (await (await env.app.request('/healthz')).json()) as {
            deployMode: string
            deployment: string
            capabilities: { setup: boolean; register: boolean }
        }
        expect(health.deployMode).toBe('unified')
        expect(health.deployment).toBe('cloud')
        expect(health.capabilities).toEqual({ setup: false, register: true })

        const reg = await register(env.app, 'alice')
        expect(reg.status).toBe(201)
        expect(reg.token).toBeTruthy()
        expect(reg.username).toBe('alice')

        const me = (await (await env.app.request('/api/v1/auth/me', { headers: bearer(reg.token!) })).json()) as {
            username: string
            userId: string
            deployMode: string
            role: string
            isAdmin: boolean
            deployment: string
            capabilities: Record<string, boolean>
        }
        expect(me.username).toBe('alice')
        expect(me.deployMode).toBe('unified')
        expect(me.deployment).toBe('cloud')
        expect(me.userId).not.toBe('self')
        expect(me.role).toBe('user')
        expect(me.isAdmin).toBe(false)
        expect(me.capabilities).toMatchObject({
            manageInstance: false,
            viewSubscription: true,
            manageOwnAccount: true,
            exportOwnData: true,
        })
        expect((await env.app.request('/api/v1/admin/system', { headers: bearer(reg.token!) })).status).toBe(403)
        expect(
            (
                await env.app.request('/api/v1/admin/setup', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ password: CRED }),
                })
            ).status,
        ).toBe(401)
    })

    it('注册校验：重名 409（大小写不敏感）/ 非法用户名 / 弱密码', async () => {
        env = makeCloud()
        expect((await register(env.app, 'alice')).status).toBe(201)
        expect((await register(env.app, 'alice')).status).toBe(409)
        expect((await register(env.app, 'ALICE')).status).toBe(409)
        const bad = await register(env.app, 'ab')
        expect(bad.error).toBe('invalid_username')
        const short = await register(env.app, 'carol', 'tiny')
        expect(short.error).toBe('password_too_short_min_8')
    })

    it('MF_REGISTER_OPEN=0 关闭云端注册（已有用户登录不受影响）', async () => {
        env = makeCloud()
        await register(env.app, 'alice')
        const saved = process.env.MF_REGISTER_OPEN
        process.env.MF_REGISTER_OPEN = '0'
        try {
            const closed = await register(env.app, 'bob')
            expect(closed.status).toBe(403)
            expect(closed.error).toBe('register_closed')
            const health = (await (await env.app.request('/healthz')).json()) as {
                capabilities: { register: boolean }
            }
            expect(health.capabilities.register).toBe(false)
        } finally {
            if (saved === undefined) delete process.env.MF_REGISTER_OPEN
            else process.env.MF_REGISTER_OPEN = saved
        }
        const login = await env.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'alice', password: CRED }),
        })
        expect(login.status).toBe(200)
    })

    it('登录：正确凭据换新令牌；错误凭据 401（不区分账号是否存在）', async () => {
        env = makeCloud()
        await register(env.app, 'alice')
        const ok = (await (
            await env.app.request('/auth/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username: 'alice', password: CRED, label: 'web' }),
            })
        ).json()) as { token: string; username: string }
        expect(ok.token).toBeTruthy()
        expect(ok.username).toBe('alice')

        const noUser = await env.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'ghost', password: CRED }),
        })
        expect(noUser.status).toBe(401)
        expect(((await noUser.json()) as { error: string }).error).toBe('invalid_password')
    })
})

describe('D214 自建（selfhosted）策略', () => {
    it('旧单管理员 {password} 无用户名登录仍可用（env 密码模式）', async () => {
        env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
        const res = await env.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: fixturePassword('main'), label: 'legacy-ext' }),
        })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { token: string }
        expect(body.token).toBeTruthy()
        const ok = await env.app.request('/api/v1/bookmarks', { headers: bearer(body.token) })
        expect(ok.status).toBe(200)
    })

    it('owner 自动 provisioning：username=admin + 旧管理员密码 → 登录到 owner 数据（主库）', async () => {
        env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
        const owner = env.registry.findUserById('self')
        expect(owner?.username).toBe('admin')
        const res = (await (
            await env.app.request('/auth/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username: 'admin', password: fixturePassword('main'), label: 'web' }),
            })
        ).json()) as { token: string; username: string }
        expect(res.username).toBe('admin')
        const me = (await (await env.app.request('/api/v1/auth/me', { headers: bearer(res.token) })).json()) as {
            userId: string
            isAdmin: boolean
            capabilities: Record<string, boolean>
        }
        expect(me.userId).toBe('self')
        expect(me.isAdmin).toBe(false)
        expect(me.capabilities.manageInstance).toBe(false)
        expect(me.capabilities.viewSubscription).toBe(false)
    })

    it('自建取消公开注册；test 夹具建号后数据仍隔离（产品面无系统管理）', async () => {
        env = makeEnv(null, false, { adminPassword: fixturePassword('main') })
        const reg = await register(env.app, 'family')
        expect(reg.status).toBe(403)
        expect(reg.error).toBe('register_closed')
        const health = (await (await env.app.request('/healthz')).json()) as {
            deployment: string
            capabilities: { setup: boolean; register: boolean }
        }
        expect(health.deployment).toBe('selfhosted')
        expect(health.capabilities.register).toBe(false)

        const ownerLogin = (await (
            await env.app.request('/auth/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username: 'admin', password: fixturePassword('main') }),
            })
        ).json()) as { token: string }
        expect(
            (await env.app.request('/api/v1/admin/system', { headers: bearer(ownerLogin.token) })).status,
        ).toBe(410)
        const created = await env.app.request('/api/v1/admin/users', {
            method: 'POST',
            headers: bearer(ownerLogin.token),
            body: JSON.stringify({ username: 'family', password: fixturePassword('b') }),
        })
        expect(created.status).toBe(201)
        const userLogin = (await (
            await env.app.request('/auth/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username: 'family', password: fixturePassword('b') }),
            })
        ).json()) as { token: string }
        const res = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: bearer(userLogin.token),
            body: JSON.stringify({ url: 'https://example.com/family-item', title: 'family独有' }),
        })
        expect(res.status).toBeLessThan(300)
        const ownerList = (await (
            await env.app.request('/api/v1/bookmarks', { headers: bearer(ownerLogin.token) })
        ).json()) as Array<{ title: string }>
        expect(ownerList.some(b => b.title === 'family独有')).toBe(false)
        const me = (await (
            await env.app.request('/api/v1/auth/me', { headers: bearer(userLogin.token) })
        ).json()) as { userId: string }
        expect(existsSync(path.join(env.dataDir, 'users', me.userId, 'my-favorites.db'))).toBe(true)
    })
})

describe('D214 自建首启 setup（生产语义，引导凭据 + 原子唯一管理员）', () => {
    it('生产语义 + 无管理员 + 无用户 → 503；公开注册一律拒绝；setup 后放行', async () => {
        const saved = process.env.MF_ENV
        process.env.MF_ENV = 'production'
        try {
            env = makeEnv()
            const blocked = await env.app.request('/api/v1/bookmarks')
            expect(blocked.status).toBe(503)
            const health = (await (await env.app.request('/healthz')).json()) as {
                capabilities: { setup: boolean; register: boolean }
                setupRequired: boolean
            }
            expect(health.capabilities).toEqual({ setup: true, register: false })
            expect(health.setupRequired).toBe(true)
            const denied = await register(env.app, 'first')
            expect(denied.status).toBe(403)
            expect(denied.error).toBe('register_closed')
            const noToken = await env.app.request('/api/v1/admin/setup', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ password: fixturePassword('a') }),
            })
            expect(noToken.status).toBe(403)
            const bootstrap = readFileSync(path.join(env.dataDir, 'bootstrap-token.txt'), 'utf8').trim()
            const setup = await env.app.request('/api/v1/admin/setup', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-mf-setup-token': bootstrap },
                body: JSON.stringify({ password: fixturePassword('a') }),
            })
            expect(setup.status).toBe(200)
            const login = await env.app.request('/auth/login', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ username: 'admin', password: fixturePassword('a') }),
            })
            expect(login.status).toBe(200)
            const { token } = (await login.json()) as { token: string }
            const ok = await env.app.request('/api/v1/bookmarks', { headers: bearer(token) })
            expect(ok.status).toBe(200)
        } finally {
            if (saved === undefined) delete process.env.MF_ENV
            else process.env.MF_ENV = saved
        }
    })
})

describe('D68 数据隔离与公开站路由', () => {
    async function seedForUser(app: TestEnv['app'], token: string, title: string): Promise<string> {
        const folder = (await (
            await app.request('/api/v1/folders', {
                method: 'POST',
                headers: bearer(token),
                body: JSON.stringify({ name: `目录-${title}` }),
            })
        ).json()) as { id: string }
        const res = await app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({ url: `https://example.com/${title}`, title, folderId: folder.id }),
        })
        expect(res.status).toBeLessThan(300)
        const bm = (await res.json()) as { id: string }
        return bm.id
    }

    it('A/B 两用户：书签互不可见；令牌列表隔离；各自独立数据文件', async () => {
        env = makeCloud()
        const a = await register(env.app, 'alice')
        const b = await register(env.app, 'bob')
        const bmA = await seedForUser(env.app, a.token!, 'alice-bookmark')
        const bmB = await seedForUser(env.app, b.token!, 'bob-bookmark')

        const listA = (await (
            await env.app.request('/api/v1/bookmarks', { headers: bearer(a.token!) })
        ).json()) as Array<{ id: string; title: string }>
        const listB = (await (
            await env.app.request('/api/v1/bookmarks', { headers: bearer(b.token!) })
        ).json()) as Array<{ id: string; title: string }>
        expect(listA.map(x => x.title)).toEqual(['alice-bookmark'])
        expect(listB.map(x => x.title)).toEqual(['bob-bookmark'])
        expect(listB.some(x => x.id === bmA)).toBe(false)
        expect(listA.some(x => x.id === bmB)).toBe(false)

        const tokensA = (await (
            await env.app.request('/api/v1/auth/tokens', { headers: bearer(a.token!) })
        ).json()) as { tokens: Array<{ label: string | null }> }
        expect(tokensA.tokens.every(t => t.label === 'device-alice')).toBe(true)

        const meA = (await (await env.app.request('/api/v1/auth/me', { headers: bearer(a.token!) })).json()) as {
            userId: string
        }
        expect(existsSync(path.join(env.dataDir, 'users', meA.userId, 'my-favorites.db'))).toBe(true)
        void bmB
    })

    it('公开站点 slug 路由：A/B 各发布一站，公开页各渲染各的数据', async () => {
        env = makeCloud()
        const a = await register(env.app, 'alice')
        const b = await register(env.app, 'bob')
        const seedPub = async (token: string, title: string, folderName: string, bmTitle: string) => {
            const folder = (await (
                await env.app.request('/api/v1/folders', {
                    method: 'POST',
                    headers: bearer(token),
                    body: JSON.stringify({ name: folderName }),
                })
            ).json()) as { id: string }
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: bearer(token),
                body: JSON.stringify({
                    url: `https://example.com/${bmTitle}`,
                    title: bmTitle,
                    folderId: folder.id,
                }),
            })
            return ((await (
                await env.app.request('/api/v1/nav/publish', {
                    method: 'POST',
                    headers: bearer(token),
                    body: JSON.stringify({ title, folderIds: [folder.id] }),
                })
            ).json()) as { slug: string }).slug
        }
        const slugA = await seedPub(a.token!, 'Alice 站', 'Alice公开', 'alice-bookmark')
        const slugB = await seedPub(b.token!, 'Bob 站', 'Bob公开', 'bob-bookmark')

        const htmlA = await (await env.app.request(`/s/${slugA}`)).text()
        const htmlB = await (await env.app.request(`/s/${slugB}`)).text()
        expect(htmlA).toContain('Alice 站')
        expect(htmlA).toContain('alice-bookmark')
        expect(htmlB).toContain('Bob 站')
        expect(htmlB).toContain('bob-bookmark')
        expect(htmlA).not.toContain('bob-bookmark')
        expect(htmlB).not.toContain('alice-bookmark')

        await env.app.request(`/api/v1/nav/sites/${slugA}/unpublish`, {
            method: 'POST',
            headers: bearer(a.token!),
        })
        const after = await (await env.app.request(`/s/${slugA}`)).text()
        expect(after).not.toContain('alice-bookmark')
    })
})

describe('D68 连接池（1000 用户容量口径）', () => {
    it('打开句柄数受上限约束；回收后重开数据完好', async () => {
        env = makeCloud()
        const { UserDbManager } = await import('../../src/db/tenancy')
        const pool = new UserDbManager(env.dataDir, env.registry.db, 8, 60_000)
        const ids = Array.from({ length: 20 }, () => crypto.randomUUID())
        for (const id of ids) pool.dbFor(id).prepare('SELECT 1').get()
        expect(pool.openCount).toBeLessThanOrEqual(8)
        const first = ids[0]!
        const db1 = pool.dbFor(first)
        db1.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('pool-probe', 'v1')
        for (let i = 6; i < 20; i++) pool.dbFor(ids[i]!)
        expect(pool.openCount).toBeLessThanOrEqual(8)
        const reopened = pool.dbFor(first)
        const row = reopened.prepare("SELECT value FROM settings WHERE key = 'pool-probe'").get() as { value: string }
        expect(row.value).toBe('v1')
        pool.closeAll()
    })

    it('sweepIdle：闲置连接回收、当前上下文用户跳过', async () => {
        env = makeCloud()
        const { UserDbManager, runAsUser } = await import('../../src/db/tenancy')
        const pool = new UserDbManager(env.dataDir, env.registry.db, 64, 0)
        const a = crypto.randomUUID()
        const b = crypto.randomUUID()
        pool.dbFor(a)
        pool.dbFor(b)
        expect(pool.openCount).toBe(2)
        expect(pool.sweepIdle()).toBe(2)
        expect(pool.openCount).toBe(0)
        pool.dbFor(a)
        const closed = runAsUser(a, () => pool.sweepIdle())
        expect(closed).toBe(0)
        expect(pool.openCount).toBe(1)
        pool.closeAll()
    })
})

describe('D68 账号安全与审计', () => {
    it('改密码：旧密码 401 → 新密码登录成功；错误旧密码 401', async () => {
        env = makeCloud()
        const a = await register(env.app, 'alice')
        const wrong = await env.app.request('/api/v1/auth/password', {
            method: 'POST',
            headers: bearer(a.token!),
            body: JSON.stringify({ oldPassword: 'wrong-old-pass', newPassword: 'brand-new-pass-2' }),
        })
        expect(wrong.status).toBe(401)

        const changed = await env.app.request('/api/v1/auth/password', {
            method: 'POST',
            headers: bearer(a.token!),
            body: JSON.stringify({ oldPassword: CRED, newPassword: 'brand-new-pass-2' }),
        })
        expect(changed.status).toBe(200)

        const oldLogin = await env.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'alice', password: CRED }),
        })
        expect(oldLogin.status).toBe(401)
        const newLogin = await env.app.request('/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'alice', password: 'brand-new-pass-2' }),
        })
        expect(newLogin.status).toBe(200)
    })

    it('个人审计合并：注册（主库认证事件）+ 发布站点（用户库数据事件）都可在 /audit 看到', async () => {
        env = makeCloud()
        const a = await register(env.app, 'alice')
        const folder = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: bearer(a.token!),
                body: JSON.stringify({ name: '审计目录' }),
            })
        ).json()) as { id: string }
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: bearer(a.token!),
            body: JSON.stringify({ url: 'https://example.com/audit-seed', title: 'audit-seed', folderId: folder.id }),
        })
        await env.app.request('/api/v1/nav/publish', {
            method: 'POST',
            headers: bearer(a.token!),
            body: JSON.stringify({ title: 'A 站', folderIds: [folder.id] }),
        })
        const audit = (await (await env.app.request('/api/v1/audit', { headers: bearer(a.token!) })).json()) as {
            events: Array<{ kind: string }>
        }
        const kinds = audit.events.map(e => e.kind)
        expect(kinds).toContain('user.registered')
        expect(kinds).toContain('nav.published')
    })
})
