/** D214 云端权益：到期只读、配额暂停新增、缓存降级、不删除/不传播删除、AI 预留结算对账 */
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { MockOps, activeSnapshot } from './mock-ops'
import { createOfficialAiBilling } from '../../src/deployment/ai-billing'
import { LlmClient, LlmUnavailableError } from '@mf/ai/llm-client'
import { runAsUser } from '../../src/db/tenancy'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

function bearer(token: string): Record<string, string> {
    return { 'content-type': 'application/json', authorization: `Bearer ${token}` }
}

async function startCloud(opts: { ops?: MockOps; refreshMs?: number; nowMs?: () => number } = {}) {
    const ops = opts.ops ?? new MockOps()
    env = makeEnv(null, false, {
        deploymentKind: 'cloud',
        opsClient: ops,
        cloudEntitlements: { refreshMs: opts.refreshMs ?? 0, ...(opts.nowMs ? { nowMs: opts.nowMs } : {}) },
    })
    const reg = await env.app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: 'cloud-pass-12345', label: 'device-alice' }),
    })
    expect(reg.status).toBe(201)
    const body = (await reg.json()) as { token: string }
    const user = env.registry.findUserByUsername('alice')!
    return { env, ops, token: body.token, userId: user.id }
}

async function addBookmark(token: string, url: string, title: string): Promise<Response> {
    return env!.app.request('/api/v1/bookmarks', {
        method: 'POST',
        headers: bearer(token),
        body: JSON.stringify({ url, title }),
    })
}

describe('D214 到期只读与导出/查看不受影响', () => {
    it('到期写操作被拒（同步/新增），查看与导出仍可用；不自动删除且不向浏览器传播删除', async () => {
        const { env: e, ops, token, userId } = await startCloud()
        const created = await addBookmark(token, 'https://example.com/keep', '保留书签')
        expect(created.status).toBe(201)
        const kept = (await created.json()) as { id: string }
        const deleted = await addBookmark(token, 'https://example.com/delete-me', '待删书签')
        const deletedBm = (await deleted.json()) as { id: string }
        const survivor = await addBookmark(token, 'https://example.com/survivor', '幸存书签')
        expect(survivor.status).toBe(201)

        // 建立浏览器身份映射与一条 remove 镜像操作（到期前产生的待执行删除）
        const deviceId = 'device-d214-expired'
        runAsUser(userId, () => {
            e.store.ensureDevice(deviceId)
            e.store.upsertIdentity({ deviceId, browserBookmarkId: 'browser-b1', appBookmarkId: deletedBm.id })
            e.store.deleteBookmark(deletedBm.id)
            const pendingRemove = e.store.pendingBrowserOps(deviceId)
            expect(pendingRemove.some(o => o.op === 'remove')).toBe(true)
        })
        void kept

        ops.snapshotFor = uid =>
            activeSnapshot(uid, { hostingState: 'expired', readOnly: true, hostingExpiresAt: '2026-01-01T00:00:00.000Z' })

        const write = await addBookmark(token, 'https://example.com/blocked', '被拒')
        expect(write.status).toBe(403)
        const err = (await write.json()) as { error: string; hint: string }
        expect(err).toMatchObject({ error: 'subscription_read_only' })
        expect(err.hint).toMatch(/只读|导出/)

        // 同步写入（含删除）被拒
        const syncApply = await e.app.request('/api/v1/sync/apply', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({
                deviceId,
                mutations: [{ kind: 'bookmark.delete', browserId: 'browser-b1' }],
            }),
        })
        expect(syncApply.status).toBe(403)
        expect(((await syncApply.json()) as { error: string }).error).toBe('subscription_read_only')

        // 查看、列表与导出不受影响；既有数据仍在
        const list = await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })
        expect(list.status).toBe(200)
        const listBody = (await list.json()) as Array<{ title: string }>
        expect(listBody.some(b => b.title === '幸存书签')).toBe(true)
        expect(listBody.some(b => b.title === '保留书签')).toBe(true)
        const exported = await e.app.request('/api/v1/export/user', { headers: bearer(token) })
        expect(exported.status).toBe(200)
        expect(await exported.text()).toContain('幸存书签')
        const sub = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(sub.status).toBe(200)
        expect(((await sub.json()) as { subscription: { readOnly: boolean } }).subscription.readOnly).toBe(true)

        // 不向浏览器传播删除：镜像 remove 操作被就地取消；sync pull 过滤 delete 变更
        const opsRes = await e.app.request(`/api/v1/browser/ops?deviceId=${deviceId}`, { headers: bearer(token) })
        expect(opsRes.status).toBe(200)
        expect(((await opsRes.json()) as { ops: Array<{ op: string }> }).ops.some(o => o.op === 'remove')).toBe(false)
        expect(runAsUser(userId, () => e.store.pendingBrowserOps(deviceId).length)).toBe(0)
        const pull = await e.app.request('/api/v1/sync/pull?cursor=0&device=other-device', {
            headers: bearer(token),
        })
        expect(pull.status).toBe(200)
        const pulled = (await pull.json()) as { items: Array<{ op: string }> }
        expect(pulled.items.some(i => i.op.includes('delete'))).toBe(false)
        void userId
    })
})

describe('D214 配额：暂停新增、允许查看/导出/主动精简、不自动删除', () => {
    it('书签达上限后新增/导入/同步创建被拒（402 quota_exceeded），删除后可继续', async () => {
        const { env: e, ops, token, userId } = await startCloud()
        ops.snapshotFor = uid =>
            activeSnapshot(uid, { bookmarkLimit: 1 })
        const first = await addBookmark(token, 'https://example.com/one', '第一条')
        expect(first.status).toBe(201)
        const firstId = ((await first.json()) as { id: string }).id

        const second = await addBookmark(token, 'https://example.com/two', '第二条')
        expect(second.status).toBe(402)
        const err = (await second.json()) as { error: string; resource: string; hint: string }
        expect(err).toMatchObject({ error: 'quota_exceeded', resource: 'bookmarks' })
        expect(err.hint).toMatch(/不会自动删除/)

        const ingest = await e.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({
                idempotencyKey: 'quota-import-1',
                items: [{ url: 'https://example.com/three', title: '第三条', folderPath: ['导入'] }],
            }),
        })
        expect(ingest.status).toBe(402)
        expect(((await ingest.json()) as { error: string }).error).toBe('quota_exceeded')

        const syncCreate = await e.app.request('/api/v1/sync/apply', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({
                deviceId: 'device-quota',
                mutations: [
                    {
                        kind: 'bookmark.create',
                        browserId: 'b2',
                        url: 'https://example.com/sync-new',
                        title: '同步新增',
                        folderPath: ['工作'],
                    },
                ],
            }),
        })
        expect(syncCreate.status).toBe(402)

        // 超额仍可查看/导出/主动精简（删除）
        expect((await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })).status).toBe(200)
        expect((await e.app.request('/api/v1/export/user', { headers: bearer(token) })).status).toBe(200)
        const del = await e.app.request(`/api/v1/bookmarks/${firstId}`, {
            method: 'DELETE',
            headers: bearer(token),
        })
        expect(del.status).toBeLessThan(300)
        const after = await addBookmark(token, 'https://example.com/two', '第二条')
        expect(after.status).toBe(201)

        // 超额（降额后现有条数 > 上限）时禁止向浏览器传播删除，但仍允许主动精简
        ops.snapshotFor = uid => activeSnapshot(uid)
        const third = await addBookmark(token, 'https://example.com/three-back', '第三条保留')
        expect(third.status).toBe(201)
        ops.snapshotFor = uid => activeSnapshot(uid, { bookmarkLimit: 1 })
        const deviceId = 'device-quota-2'
        runAsUser(userId, () => e.store.ensureDevice(deviceId))
        const current = (await (await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })).json()) as Array<{
            id: string
        }>
        expect(current.length).toBe(2)
        runAsUser(userId, () =>
            e.store.upsertIdentity({ deviceId, browserBookmarkId: 'browser-q', appBookmarkId: current[0]!.id }),
        )
        const del2 = await e.app.request(`/api/v1/bookmarks/${current[0]!.id}`, {
            method: 'DELETE',
            headers: bearer(token),
        })
        expect(del2.status).toBeLessThan(300)
        const opsRes = await e.app.request(`/api/v1/browser/ops?deviceId=${deviceId}`, { headers: bearer(token) })
        expect(((await opsRes.json()) as { ops: Array<{ op: string }> }).ops.some(o => o.op === 'remove')).toBe(false)
        void userId
    })

    it('云端存储统计仅返回本人快照用量，运营中断时仍可查询', async () => {
        const { env: e, ops, token } = await startCloud()
        const register = await e.app.request('/auth/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ username: 'bob', password: 'cloud-pass-bob-example' }),
        })
        expect(register.status).toBe(201)
        const { token: other } = (await register.json()) as { token: string }

        const snapshot = 'MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=x\r\n\r\n--x--\r\n'
        const saveSnapshot = async (owner: string, handle: string, content: string) => {
            const bm = await addBookmark(owner, `https://example.com/${handle}`, handle)
            expect(bm.status).toBe(201)
            const { id } = (await bm.json()) as { id: string }
            const res = await e.app.request(`/api/v1/snapshots?bookmarkId=${id}`, {
                method: 'POST',
                headers: { ...bearer(owner), 'content-type': 'application/octet-stream' },
                body: content,
            })
            expect(res.ok).toBe(true)
        }
        await saveSnapshot(token, 'alice-snapshot', snapshot)
        await saveSnapshot(other, 'bob-snapshot', snapshot + 'extra bytes')
        const before = ops.calls.length
        ops.unavailable = true
        for (const [owner, bytes] of [[token, snapshot.length], [other, snapshot.length + 'extra bytes'.length]] as const) {
            const storage = await e.app.request('/api/v1/stats/storage', { headers: bearer(owner) })
            expect(storage.status).toBe(200)
            expect(await storage.json()).toMatchObject({
                scope: 'account', snapshotBytes: bytes, sqliteMb: 0, iconsMb: 0, backupsMb: 0,
            })
        }
        expect(ops.calls).toHaveLength(before)
    })

    it('快照配额按字节校验（超额暂停新增）', async () => {
        const { ops, token } = await startCloud()
        ops.snapshotFor = uid => activeSnapshot(uid, { snapshotLimitBytes: 10 })
        const bm = await addBookmark(token, 'https://example.com/snap', '快照源')
        const id = ((await bm.json()) as { id: string }).id
        const mhtml = 'MIME-Version: 1.0\r\nContent-Type: multipart/related; boundary=x\r\n\r\n--x--\r\n'
        const res = await env!.app.request(`/api/v1/snapshots?bookmarkId=${id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/octet-stream', authorization: `Bearer ${token}` },
            body: mhtml,
        })
        expect(res.status).toBe(402)
        expect(((await res.json()) as { error: string }).error).toBe('quota_exceeded')
    })
})

describe('D214 运营服务中断：有效缓存允许普通写入；无有效权益暂停受限写入', () => {
    it('缓存在有效期内放行写入；缓存失效且运营不可用返回可解释 503；查看/导出不受影响', async () => {
        const { env: e, ops, token } = await startCloud({ refreshMs: 0 })
        const first = await addBookmark(token, 'https://example.com/cache-1', '缓存内')
        expect(first.status).toBe(201)

        ops.unavailable = true
        // 缓存仍有效（validUntil 60s）→ 普通写入照常
        const cachedWrite = await addBookmark(token, 'https://example.com/cache-2', '缓存期内写入')
        expect(cachedWrite.status).toBe(201)
        const sub = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(sub.status).toBe(200)
        expect(((await sub.json()) as { source: string }).source).toBe('cached')

        // 令缓存过期 → 无法获得有效权益，暂停受限写入
        e.registry.db
            .prepare("UPDATE ops_entitlement_cache SET valid_until = '2000-01-01T00:00:00.000Z'")
            .run()
        const blocked = await addBookmark(token, 'https://example.com/cache-3', '无权益写入')
        expect(blocked.status).toBe(503)
        const err = (await blocked.json()) as { error: string; hint: string }
        expect(err.error).toBe('entitlement_unavailable')
        expect(err.hint).toMatch(/查看|导出/)
        // 查看与导出不受影响
        expect((await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })).status).toBe(200)
        expect((await e.app.request('/api/v1/export/user', { headers: bearer(token) })).status).toBe(200)
    })
})

describe('D214 官方 AI 点数：预留、结算、释放与对账', () => {
    it('成功调用预留+结算；点数不足不调用模型；无法预留返回可解释原因', async () => {
        const { env: e, ops, token, userId } = await startCloud({ refreshMs: 0 })
        const ents = e.deployment!.entitlements
        const ok = await ents.reserveOfficialAi(userId, {
            requestId: 'req-ok-1',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 1,
        })
        expect(ok.ok).toBe(true)
        if (ok.ok) await ok.reservation.settle(1)
        expect(ops.reservations.get('req-ok-1')?.status).toBe('settled')
        expect(ops.balances.get(userId)).toBe(999)

        // 点数不足：不预留、不发起调用
        ops.snapshotFor = uid => activeSnapshot(uid, { aiPoints: 0 })
        ops.balances.set(userId, 0)
        const before = ops.calls.filter(c => c.method === 'reserveAi').length
        const denied = await ents.reserveOfficialAi(userId, {
            requestId: 'req-no-points',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 1,
        })
        expect(denied.ok).toBe(false)
        if (!denied.ok) expect(denied.failure.code).toBe('ai_points_insufficient')
        expect(ops.calls.filter(c => c.method === 'reserveAi').length).toBe(before)

        // 运营不可用且无有效缓存 → 暂停官方付费调用
        ops.snapshotFor = uid => activeSnapshot(uid, { aiPoints: 100 })
        ops.balances.set(userId, 100)
        ops.unavailable = true
        e.registry.db
            .prepare("UPDATE ops_entitlement_cache SET valid_until = '2000-01-01T00:00:00.000Z'")
            .run()
        const unavailable = await ents.reserveOfficialAi(userId, {
            requestId: 'req-unavailable',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 1,
        })
        expect(unavailable.ok).toBe(false)
        if (!unavailable.ok) expect(unavailable.failure.code).toBe('entitlement_unavailable')
        void token
    })

    it('响应丢失后对账：未调用模型 → 释放预留；个人 BYOK 不触发扣点', async () => {
        const ops = new MockOps()
        const { env: e, token, userId } = await startCloud({ ops, refreshMs: 0 })
        const ents = e.deployment!.entitlements
        ops.dropFirstReserveResponse = true
        const r = await ents.reserveOfficialAi(userId, {
            requestId: 'req-drop-1',
            action: 'summarize',
            model: 'mock-chat',
            estimatedPoints: 1,
        })
        expect(r.ok).toBe(false) // 模拟实现不重试，直接视为结果不明
        expect(e.registry.getAiReservation('req-drop-1')?.status).toBe('releasing')
        // 运营侧实际已预留
        expect(ops.reservations.get('req-drop-1')?.status).toBe('reserved')
        const reconciled = await ents.reconcilePending()
        expect(reconciled).toBe(1)
        expect(e.registry.getAiReservation('req-drop-1')?.status).toBe('released')
        expect(ops.reservations.get('req-drop-1')?.status).toBe('released')
        expect(ops.balances.get(userId)).toBe(1000)
        ops.dropFirstReserveResponse = false

        // LlmClient 计费钩子：官方路径预留+结算；不挂 billing（个人 BYOK）零扣点
        const calls: string[] = []
        const llmServer = createServer((req, res) => {
            calls.push(req.url ?? '')
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
                JSON.stringify({
                    choices: [{ message: { content: 'ok' } }],
                    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
                }),
            )
        })
        await new Promise<void>(resolve => llmServer.listen(0, '127.0.0.1', () => resolve()))
        const llmUrl = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}`
        try {
            const beforeReserve = ops.calls.filter(c => c.method === 'reserveAi').length
            const official = new LlmClient({
                baseUrl: llmUrl,
                apiKey: 'k',
                model: 'mock-chat',
                billing: createOfficialAiBilling(ents, 'summarize'),
            })
            const answer = await runAsUser(userId, () => official.chat([{ role: 'user', content: 'hi' }]))
            expect(answer).toBe('ok')
            expect(ops.calls.filter(c => c.method === 'reserveAi').length).toBe(beforeReserve + 1)
            expect(ops.calls.filter(c => c.method === 'settleAi').length).toBeGreaterThan(0)

            const beforeByok = ops.calls.filter(c => c.method === 'reserveAi').length
            const byok = new LlmClient({ baseUrl: llmUrl, apiKey: 'k', model: 'mock-chat' })
            await runAsUser(userId, () => byok.chat([{ role: 'user', content: 'hi' }]))
            expect(ops.calls.filter(c => c.method === 'reserveAi').length).toBe(beforeByok)

            // 点数不足时 billing.reserve 抛可解释错误，且不调用模型
            ops.snapshotFor = uid => activeSnapshot(uid, { aiPoints: 0 })
            ops.balances.set(userId, 0)
            const callsBefore = calls.length
            await expect(
                runAsUser(userId, () =>
                    new LlmClient({
                        baseUrl: llmUrl,
                        apiKey: 'k',
                        model: 'mock-chat',
                        billing: createOfficialAiBilling(ents, 'summarize'),
                    }).chat([{ role: 'user', content: 'blocked' }]),
                ),
            ).rejects.toBeInstanceOf(LlmUnavailableError)
            expect(calls.length).toBe(callsBefore)
        } finally {
            await new Promise<void>(resolve => llmServer.close(() => resolve()))
        }
        void token
    })
})


it('实时快照已失效或归属不符时不授权，等待运营响应期间过期的缓存不能兜底', async () => {
    let ts = Date.now()
    const { env: e, ops, userId } = await startCloud({ nowMs: () => ts })
    const service = e.deployment!.entitlements
    ops.snapshotFor = uid => activeSnapshot(uid, { validUntil: new Date(ts).toISOString() })
    expect((await service.checkWrite(userId, 'add')).allowed).toBe(false)
    ops.snapshotFor = uid => activeSnapshot(uid, { userId: '' })
    expect((await service.checkWrite(userId, 'add')).allowed).toBe(false)
    ops.snapshotFor = uid => activeSnapshot(uid, { validUntil: new Date(ts + 100).toISOString() })
    expect((await service.checkWrite(userId, 'add')).allowed).toBe(true)
    ops.getEntitlement = async () => {
        ts += 100
        throw new Error('timeout')
    }
    expect((await service.checkWrite(userId, 'add')).allowed).toBe(false)
})

it('缓存仍有效但托管已到期时只读，停止删除传播和官方预留', async () => {
    let ts = Date.now()
    const { env: e, ops, userId } = await startCloud({ nowMs: () => ts, refreshMs: 30000 })
    const service = e.deployment!.entitlements
    ops.snapshotFor = uid => activeSnapshot(uid, { hostingExpiresAt: new Date(ts + 100).toISOString() })
    expect((await service.checkWrite(userId, 'add')).allowed).toBe(true)
    ts += 100
    expect((await service.getSnapshot(userId)).snapshot).toMatchObject({ hostingState: 'expired', readOnly: true })
    expect(await service.canPropagateDelete(userId)).toBe(false)
    expect((await service.checkQuota(userId, 'bookmarks', 0, 1)).allowed).toBe(false)
    expect((await service.reserveOfficialAi(userId, {
        requestId: 'expired', action: 'summary', model: 'mock', estimatedPoints: 1,
    })).ok).toBe(false)
    expect(ops.calls.map(c => c.method)).toEqual(['getEntitlement'])
})

it('对账不抢先结算进行中或结果未知的调用，网络恢复后按原操作重试', async () => {
    const { env: e, ops, userId } = await startCloud()
    const service = e.deployment!.entitlements
    const reserve = (requestId: string) => service.reserveOfficialAi(userId, {
        requestId, action: 'summary', model: 'mock', estimatedPoints: 1,
    })
    const a = await reserve('release')
    const b = await reserve('settle')
    const c = await reserve('timeout')
    if (!a.ok || !b.ok || !c.ok) throw new Error('reserve failed')
    expect((await reserve('release')).ok).toBe(false)
    await c.reservation.markUnknown('timeout')
    expect(await service.reconcilePending()).toBe(0)
    expect(ops.calls.some(call => call.method === 'settleAi')).toBe(false)
    ops.unavailable = true
    await a.reservation.release('error')
    await b.reservation.settle(1)
    ops.unavailable = false
    expect(await Promise.all([service.reconcilePending(), service.reconcilePending()])).toEqual([2, 0])
    expect(ops.reservations.get('release')?.status).toBe('released')
    expect(ops.reservations.get('settle')?.status).toBe('settled')
    expect(ops.balances.get(userId)).toBe(998)
    await ops.releaseAi({ requestId: 'timeout', userId, reason: 'expired' })
    expect(await service.reconcilePending()).toBe(1)
    expect(e.registry.getAiReservation('timeout')?.status).toBe('released')
})

it('并发争用最后一个名额，收纳盒、MCP、同步重放共用同一配额', async () => {
    const { env: e, ops, token } = await startCloud()
    ops.snapshotFor = uid => activeSnapshot(uid, { bookmarkLimit: 1 })
    const post = (path: string, input: unknown) => e.app.request('/api/v1/' + path, {
        method: 'POST', headers: bearer(token), body: JSON.stringify(input),
    })
    const urls = ['https://example.com/a', 'https://example.com/b']
    const results = await Promise.all(urls.map(url => addBookmark(token, url, 'test')))
    expect(results.map(r => r.status).sort()).toEqual([201, 402])
    const url = urls[results.findIndex(r => r.status === 201)]
    const deviceId = 'device-214'
    const duplicate = { kind: 'bookmark.create', browserId: 'b1', url, title: 'test', folderPath: [] }
    expect((await post('sync/apply', { deviceId, mutations: [duplicate] })).status).toBe(200)
    const next = 'https://example.com/c'
    expect((await post('inbox/map', { deviceId, browserBookmarkId: 'b2', url: next })).status).toBe(402)
    const rpc = (name: string) => post('mcp', {
        id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: { url: next } },
    })
    expect((await rpc('bookmarks_add')).status).toBe(402)
    ops.snapshotFor = uid => activeSnapshot(uid, { readOnly: true })
    expect((await rpc('bookmarks_add')).status).toBe(403)
    expect((await rpc('bookmarks_search')).status).toBe(200)
    expect((await e.app.request('/api/v1/materials/scan/stream', { headers: bearer(token) })).status).toBe(403)
})

it('整库重导按替换后唯一 URL 计数，超额拒绝时原库保持不变', async () => {
    const { env: e, ops, token } = await startCloud()
    ops.snapshotFor = uid => activeSnapshot(uid, { bookmarkLimit: 1 })
    expect((await addBookmark(token, 'https://example.com/old', '保留')).status).toBe(201)
    const root = '/api/v1/bookmarks/reimport'
    const post = (path: string, input: unknown) => e.app.request(root + path, {
        method: 'POST', headers: bearer(token), body: JSON.stringify(input),
    })
    const pre = await e.app.request(root + '/preflight', { headers: bearer(token) })
    const { revision } = await pre.json() as { revision: string }
    const task = await post('/tasks', {
        confirm: true, deviceId: 'device-214', scope: 'all', total: 3, revision, idempotencyKey: 'replace-214',
    })
    expect(task.status).toBe(201)
    const { id } = await task.json() as { id: string }
    const path = '/tasks/' + id
    const items = ['one', 'two', 'one'].map(title => ({ title, url: 'https://example.com/' + title, folderPath: [] }))
    expect((await post(path + '/batches', { offset: 0, items })).status).toBe(200)
    expect((await post(path + '/commit', { confirm: true })).status).toBe(402)
    const kept = await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })
    expect(await kept.json()).toMatchObject([{ title: '保留' }])
    ops.snapshotFor = uid => activeSnapshot(uid, { bookmarkLimit: 2 })
    expect((await post(path + '/commit', { confirm: true })).status).toBe(200)
})

it('D216 首次全量导入仅放宽导入请求，成功后不可再次使用旧授权', async () => {
    const { env: e, ops, token, userId } = await startCloud()
    ops.snapshotFor = id => activeSnapshot(id, { plan: 'free', pro: false, bookmarkLimit: 0, firstImportUnlimited: true })
    const ingest = (html: string) => e.app.request('/api/v1/bookmarks/ingest/html', {
        method: 'POST', headers: bearer(token), body: html,
    })
    expect((await addBookmark(token, 'https://example.com/a', '普通收藏')).status).toBe(402)
    expect((await ingest('invalid')).status).toBe(400)
    expect(e.registry.getSetting('cloud.firstImportAt.' + userId)).toBeNull()
    const first = await ingest('<DT><A HREF="https://example.com/b">B</A>')
    expect(first.status).toBe(200)
    expect(((await first.json()) as { imported: number }).imported).toBe(1)
    const start = e.registry.getSetting('cloud.firstImportAt.' + userId)
    expect(start).toBeTruthy()
    expect((await ingest('<DT><A HREF="https://example.com/c">C</A>')).status).toBe(402)
    expect(e.registry.getSetting('cloud.firstImportAt.' + userId)).toBe(start)
})
