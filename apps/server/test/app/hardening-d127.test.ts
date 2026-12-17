/** D127：认证门禁 / Webhook PATCH / 批量移动版本 / 导出与分页 / 存储统计 / 敏感闸 */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { runBackup } from '../../src/jobs/backup'
import { resetRateLimits } from '../../src/security/security'
import { MockOps } from '../deployment/mock-ops'

let env: TestEnv
beforeEach(() => resetRateLimits())
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }

async function seedBookmark(title: string, folderId: string): Promise<string> {
    const res = await env.app.request('/api/v1/bookmarks', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ url: `https://example.com/${encodeURIComponent(title)}`, title, folderId }),
    })
    return ((await res.json()) as { id: string }).id
}

describe('D127 认证与请求体门禁', () => {
    it('注册失败累计后触发限速（register:<ip> 不再永不累积）', async () => {
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
        for (let i = 0; i < 5; i++) {
            const res = await env.app.request('/auth/register', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ username: 'ab', password: 'password123' }),
            })
            expect(res.status).toBe(400)
        }
        const blocked = await env.app.request('/auth/register', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ username: 'valid_name', password: 'password123' }),
        })
        expect(blocked.status).toBe(429)
    })

    it('超过 256 字节的密码被拒绝', async () => {
        env = makeEnv(null, false, { deploymentKind: 'cloud', opsClient: new MockOps() })
        const res = await env.app.request('/auth/register', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ username: 'longpass', password: 'x'.repeat(300) }),
        })
        expect(res.status).toBe(400)
    })

    it('认证接口拒绝超大请求体（64KB 上限）', async () => {
        env = makeEnv()
        const res = await env.app.request('/auth/login', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ username: 'a', password: 'x'.repeat(70 * 1024) }),
        })
        expect(res.status).toBe(413)
    })
})

describe('D127 能力模块开关', () => {
    it('关闭 navsite / ai 后服务端拒绝对应入口，核心书签接口不受影响', async () => {
        env = makeEnv()
        const patched = await env.app.request('/api/v1/settings/prefs', {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({ modules: { navsite: false, ai: false } }),
        })
        expect(patched.status).toBe(200)
        expect((await env.app.request('/api/v1/nav/projection')).status).toBe(404)
        expect(
            (
                await env.app.request('/api/v1/bookmarks/suggest', {
                    method: 'POST',
                    headers: jsonHeaders,
                    body: JSON.stringify({ url: 'https://github.com/a/b', title: 'repo' }),
                })
            ).status,
        ).toBe(404)
        expect((await env.app.request('/api/v1/bookmarks')).status).toBe(200)
    })
})

describe('D127 Webhook 契约', () => {
    it('添加时 label 可省略；PATCH 可启停', async () => {
        env = makeEnv()
        const created = await env.app.request('/api/v1/settings/webhooks', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ url: 'https://hooks.example.com/a', events: ['bookmark.added'] }),
        })
        expect(created.status).toBe(201)
        const { id } = (await created.json()) as { id: string }
        const list = (await (await env.app.request('/api/v1/settings/webhooks')).json()) as {
            webhooks: Array<{ id: string; label: string; enabled: number }>
        }
        expect(list.webhooks.find(w => w.id === id)?.label).toBe('hooks.example.com')

        const patched = await env.app.request(`/api/v1/settings/webhooks/${id}`, {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({ enabled: false }),
        })
        expect(patched.status).toBe(200)
        const after = (await (await env.app.request('/api/v1/settings/webhooks')).json()) as {
            webhooks: Array<{ id: string; enabled: number }>
        }
        expect(after.webhooks.find(w => w.id === id)?.enabled).toBe(0)
    })
})

describe('D127 批量移动与版本', () => {
    it('一次事务写一条可撤销版本', async () => {
        env = makeEnv()
        const target = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ name: '目标' }),
            })
        ).json()) as { id: string }
        const a = await seedBookmark('a', 'unfiled')
        const b = await seedBookmark('b', 'unfiled')
        const res = await env.app.request('/api/v1/bookmarks/batch-move', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ ids: [a, b], folderId: target.id }),
        })
        const body = (await res.json()) as { moved: number; versionId: string | null; movedIds: string[] }
        expect(body.moved).toBe(2)
        expect(body.versionId).toBeTruthy()
        expect(body.movedIds).toEqual(expect.arrayContaining([a, b]))
        const versions = env.store.listVersions(5)
        expect(versions[0]?.label).toBe('批量移动 2 条')
        expect((env.store.getBookmark(a) as { folder_id: string }).folder_id).toBe(target.id)
    })

    it('批量移入收纳盒成功并标 pending（重新分类）', async () => {
        env = makeEnv()
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        const dest = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ name: '已归位' }),
            })
        ).json()) as { id: string }
        const id = await seedBookmark('reclass-me', dest.id)
        const res = await env.app.request('/api/v1/bookmarks/batch-move', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ ids: [id], folderId: inbox.id }),
        })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { moved: number; movedIds: string[] }
        expect(body.moved).toBe(1)
        expect(body.movedIds).toEqual([id])
        expect(env.store.getBookmark(id)?.folder_id).toBe(inbox.id)
        // 异步 enqueue 可能已把 pending 推到 retry/ambiguous；关键是有状态（旧实现 400 或 D77 清掉）
        const state = await waitInboxState(id)
        expect(['pending', 'retry', 'classifying', 'ambiguous', 'placed', 'privacy_hold']).toContain(state.state)
    })

    it('单条 PATCH 移入收纳盒保留归位状态，不因 D77 清状态', async () => {
        env = makeEnv()
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        const dest = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: jsonHeaders,
                body: JSON.stringify({ name: '开发' }),
            })
        ).json()) as { id: string }
        const id = await seedBookmark('patch-to-inbox', dest.id)
        const res = await env.app.request(`/api/v1/bookmarks/${id}`, {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({ folderId: inbox.id }),
        })
        expect(res.status).toBe(200)
        expect(env.store.getBookmark(id)?.folder_id).toBe(inbox.id)
        const state = await waitInboxState(id)
        expect(['pending', 'retry', 'classifying', 'ambiguous', 'placed', 'privacy_hold']).toContain(state.state)
    })
})

async function waitInboxState(id: string): Promise<{ state: string }> {
    const deadline = Date.now() + 2000
    for (;;) {
        const state = env.store.getInboxState(id)
        if (state) return state
        if (Date.now() > deadline) throw new Error('inbox state missing')
        await new Promise(r => setTimeout(r, 15))
    }
}

describe('D127 分页 / 导出 / 存储统计', () => {
    it('/bookmarks/page 返回全量总数与当前页', async () => {
        env = makeEnv()
        for (let i = 0; i < 12; i++) await seedBookmark(`p${i}`, 'unfiled')
        const res = await env.app.request('/api/v1/bookmarks/page?limit=10&offset=10')
        const body = (await res.json()) as { items: unknown[]; total: number }
        expect(body.total).toBe(12)
        expect(body.items).toHaveLength(2)
    })

    it('/export/json 不再有 10000 条窗口（此处验证契约含全量）', async () => {
        env = makeEnv()
        await seedBookmark('exp', 'unfiled')
        const body = (await (await env.app.request('/api/v1/export/json')).json()) as {
            bookmarks: unknown[]
        }
        expect(body.bookmarks).toHaveLength(1)
    })

    it('/stats/storage 返回数值口径', async () => {
        env = makeEnv()
        const body = (await (await env.app.request('/api/v1/stats/storage')).json()) as {
            sqliteMb: number
            totalMb: number
        }
        expect(typeof body.sqliteMb).toBe('number')
        expect(body.totalMb).toBeGreaterThanOrEqual(body.sqliteMb)
    })
})

describe('D127 敏感闸接入收纳盒', () => {
    it('命中用户敏感词时不送模型、留 privacy_hold', async () => {
        env = makeEnv()
        env.store.addSensitiveWord('绝密项目')
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        await seedBookmark('绝密项目 计划', inbox.id)
        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: jsonHeaders,
            body: '{}',
        })
        const body = (await res.json()) as { left: Array<{ reason: string }>; moved: unknown[] }
        expect(body.moved).toHaveLength(0)
        expect(body.left.some(x => x.reason === 'sensitive_content')).toBe(true)
    })
})

describe('D127 备份服务', () => {
    it('生成 gzip、通过完整性校验并按天归档', async () => {
        env = makeEnv()
        await seedBookmark('backup', 'unfiled')
        const result = await runBackup({
            dataDir: env.dataDir,
            userIds: () => [],
            dbFor: () => env.store.db,
            now: () => new Date('2026-12-06T03:00:00Z'),
        })
        expect(result.failed).toHaveLength(0)
        expect(result.files.length).toBeGreaterThan(0)
        const gz = join(env.dataDir, 'backups', 'daily', '2026-12-06', 'main.db.gz')
        expect(existsSync(gz)).toBe(true)
    })
})
