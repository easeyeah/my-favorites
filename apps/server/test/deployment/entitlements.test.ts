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
    it('运营快照即使带书签条数，新增/导入/同步创建仍写入，删除继续向浏览器传播', async () => {
        const { env: e, ops, token, userId } = await startCloud()
        ops.snapshotFor = uid =>
            activeSnapshot(uid, { bookmarkLimit: 1 })
        const first = await addBookmark(token, 'https://example.com/one', '第一条')
        expect(first.status).toBe(201)
        const firstId = ((await first.json()) as { id: string }).id

        const second = await addBookmark(token, 'https://example.com/two', '第二条')
        expect(second.status).toBe(201)

        const ingest = await e.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({
                idempotencyKey: 'quota-import-1',
                items: [{ url: 'https://example.com/three', title: '第三条', folderPath: ['导入'] }],
            }),
        })
        expect(ingest.status).toBe(200)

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
        expect(syncCreate.status).toBe(200)

        const entitlement = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(entitlement.status).toBe(200)
        expect(
            ((await entitlement.json()) as { subscription: { bookmarkLimit: number | null } }).subscription.bookmarkLimit,
        ).toBeNull()

        expect((await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })).status).toBe(200)
        expect((await e.app.request('/api/v1/export/user', { headers: bearer(token) })).status).toBe(200)
        const deviceId = 'device-quota-2'
        runAsUser(userId, () => e.store.ensureDevice(deviceId))
        runAsUser(userId, () =>
            e.store.upsertIdentity({ deviceId, browserBookmarkId: 'browser-q', appBookmarkId: firstId }),
        )
        const del = await e.app.request(`/api/v1/bookmarks/${firstId}`, {
            method: 'DELETE',
            headers: bearer(token),
        })
        expect(del.status).toBeLessThan(300)
        const opsRes = await e.app.request(`/api/v1/browser/ops?deviceId=${deviceId}`, { headers: bearer(token) })
        expect(((await opsRes.json()) as { ops: Array<{ op: string }> }).ops.some(o => o.op === 'remove')).toBe(true)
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

describe('D261 官方 AI：Pro 且托管有效才开放', () => {
    it('Pro 可调用官方模型；Free 与到期拒绝；运营不可用时返回可解释原因', async () => {
        const { env: e, ops, token, userId } = await startCloud({ refreshMs: 0 })
        const ents = e.deployment!.entitlements
        const ok = await ents.reserveOfficialAi(userId, {
            requestId: 'req-ok-1',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 0,
        })
        expect(ok.ok).toBe(true)

        ops.snapshotFor = uid => activeSnapshot(uid, { plan: 'free', pro: false, officialAi: false })
        const denied = await ents.reserveOfficialAi(userId, {
            requestId: 'req-free',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 0,
        })
        expect(denied.ok).toBe(false)
        if (!denied.ok) expect(denied.failure.code).toBe('official_ai_denied')

        ops.snapshotFor = uid => activeSnapshot(uid, {
            hostingState: 'expired', readOnly: true, officialAi: false,
        })
        const expired = await ents.reserveOfficialAi(userId, {
            requestId: 'req-expired',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 0,
        })
        expect(expired.ok).toBe(false)
        if (!expired.ok) expect(expired.failure.code).toBe('subscription_read_only')

        ops.snapshotFor = uid => activeSnapshot(uid)
        ops.unavailable = true
        e.registry.db
            .prepare("UPDATE ops_entitlement_cache SET valid_until = '2000-01-01T00:00:00.000Z'")
            .run()
        const unavailable = await ents.reserveOfficialAi(userId, {
            requestId: 'req-unavailable',
            action: 'organize',
            model: 'mock-chat',
            estimatedPoints: 0,
        })
        expect(unavailable.ok).toBe(false)
        if (!unavailable.ok) expect(unavailable.failure.code).toBe('entitlement_unavailable')
        void token
    })

    it('官方路径按权益放行；个人 BYOK 不走官方授权', async () => {
        const ops = new MockOps()
        const { env: e, token, userId } = await startCloud({ ops, refreshMs: 0 })
        const ents = e.deployment!.entitlements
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
            const official = new LlmClient({
                baseUrl: llmUrl,
                apiKey: 'k',
                model: 'mock-chat',
                billing: createOfficialAiBilling(ents, 'summarize'),
            })
            const answer = await runAsUser(userId, () => official.chat([{ role: 'user', content: 'hi' }]))
            expect(answer).toBe('ok')

            const byok = new LlmClient({ baseUrl: llmUrl, apiKey: 'k', model: 'mock-chat' })
            await runAsUser(userId, () => byok.chat([{ role: 'user', content: 'hi' }]))

            ops.snapshotFor = uid => activeSnapshot(uid, { plan: 'free', pro: false, officialAi: false })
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

    it('云端可下单并用预览支付开通；自建不提供支付入口', async () => {
        const { env: e, token } = await startCloud({ refreshMs: 0 })
        const catalog = await e.app.request('/api/v1/account/billing', { headers: bearer(token) })
        expect(catalog.status).toBe(200)
        const catalogBody = (await catalog.json()) as { purchaseCents: number; paymentReady: boolean }
        expect(catalogBody.purchaseCents).toBe(9900)
        expect(catalogBody.paymentReady).toBe(true)

        const checkout = await e.app.request('/api/v1/account/billing/checkout', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({ kind: 'renew', channel: 'mock' }),
        })
        expect(checkout.status).toBe(200)
        const order = (await checkout.json()) as { orderId: string; cents: number; status: string }
        expect(order.cents).toBe(3900)
        expect(order.status).toBe('pending')

        const paid = await e.app.request(`/api/v1/account/billing/orders/${order.orderId}/mock-pay`, {
            method: 'POST',
            headers: bearer(token),
        })
        expect(paid.status).toBe(200)
        expect(((await paid.json()) as { status: string }).status).toBe('paid')
    })

    it('支付页到账后查单会刷新缓存权益，用户立刻看到 Pro', async () => {
        const ops = new MockOps()
        ops.snapshotFor = uid => activeSnapshot(uid, { plan: 'free', pro: false, officialAi: false, hostingState: 'active' })
        const { env: e, token, userId } = await startCloud({ ops, refreshMs: 30_000 })
        const before = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(((await before.json()) as { subscription: { plan: string; officialAi: boolean } }).subscription).toMatchObject({
            plan: 'free',
            officialAi: false,
        })

        const checkout = await e.app.request('/api/v1/account/billing/checkout', {
            method: 'POST',
            headers: bearer(token),
            body: JSON.stringify({ kind: 'purchase', channel: 'mock' }),
        })
        expect(checkout.status).toBe(200)
        const order = (await checkout.json()) as { orderId: string }

        await ops.mockPay(order.orderId, userId)
        const cached = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(((await cached.json()) as { subscription: { plan: string } }).subscription.plan).toBe('free')

        const polled = await e.app.request(`/api/v1/account/billing/orders/${order.orderId}`, { headers: bearer(token) })
        expect(polled.status).toBe(200)
        expect(((await polled.json()) as { status: string }).status).toBe('paid')

        const after = await e.app.request('/api/v1/account/entitlement', { headers: bearer(token) })
        expect(((await after.json()) as { subscription: { plan: string; officialAi: boolean } }).subscription).toMatchObject({
            plan: 'pro',
            officialAi: true,
        })
        const me = await e.app.request('/api/v1/auth/me', { headers: bearer(token) })
        expect(((await me.json()) as { capabilities: { officialAi: boolean } }).capabilities.officialAi).toBe(true)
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

it('官方模型按权益即时放行，不再向运营预留或对账点数', async () => {
    const { env: e, ops, userId } = await startCloud()
    const service = e.deployment!.entitlements
    const first = await service.reserveOfficialAi(userId, {
        requestId: 'once', action: 'summary', model: 'mock', estimatedPoints: 0,
    })
    const second = await service.reserveOfficialAi(userId, {
        requestId: 'once', action: 'summary', model: 'mock', estimatedPoints: 0,
    })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(await service.reconcilePending()).toBe(0)
    expect(ops.calls.some(call => call.method === 'reserveAi' || call.method === 'settleAi')).toBe(false)
})

it('自建账号访问云端支付接口返回不可用', async () => {
    env = makeEnv()
    const health = await env.app.request('/healthz')
    expect(health.status).toBe(200)
    const billing = await env.app.request('/api/v1/account/billing')
    expect([401, 404]).toContain(billing.status)
    const history = await env.app.request('/api/v1/account/billing/orders')
    expect([401, 404]).toContain(history.status)
})

it('当前用户只能看到自己的支付记录，别人的订单号表现为不存在', async () => {
    const { env: e, token, userId } = await startCloud()
    const checkout = await e.app.request('/api/v1/account/billing/checkout', {
        method: 'POST',
        headers: bearer(token),
        body: JSON.stringify({ kind: 'purchase', channel: 'mock' }),
    })
    expect(checkout.status).toBe(200)
    const created = (await checkout.json()) as { orderId: string }
    const paid = await e.app.request(`/api/v1/account/billing/orders/${created.orderId}/mock-pay`, {
        method: 'POST',
        headers: bearer(token),
    })
    expect(paid.status).toBe(200)

    const listed = await e.app.request('/api/v1/account/billing/orders?userId=someone-else', { headers: bearer(token) })
    expect(listed.status).toBe(200)
    const listBody = (await listed.json()) as {
        total: number
        records: Array<{ orderId: string; product: string; amount: string; statusLabel: string; paymentMethod: string }>
    }
    expect(listBody.total).toBe(1)
    expect(listBody.records[0]).toMatchObject({
        orderId: created.orderId,
        product: '开通 Pro',
        amount: '¥99.00',
        statusLabel: '已支付',
        paymentMethod: '预览支付',
    })

    const detail = await e.app.request(`/api/v1/account/billing/orders/${created.orderId}`, { headers: bearer(token) })
    expect(detail.status).toBe(200)
    expect(await detail.json()).toMatchObject({
        orderId: created.orderId,
        status: 'paid',
        previewNote: '本笔为预览支付，用于测试开通或续费。',
    })

    const bob = await e.app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob', password: 'cloud-pass-12345', label: 'device-bob' }),
    })
    expect(bob.status).toBe(201)
    const bobToken = ((await bob.json()) as { token: string }).token
    const bobList = await e.app.request('/api/v1/account/billing/orders', { headers: bearer(bobToken) })
    expect(bobList.status).toBe(200)
    expect(((await bobList.json()) as { total: number; records: unknown[] })).toMatchObject({ total: 0, records: [] })
    const stolen = await e.app.request(`/api/v1/account/billing/orders/${created.orderId}`, { headers: bearer(bobToken) })
    expect(stolen.status).toBe(404)
    expect(((await stolen.json()) as { error: string }).error).toBe('order_not_found')
    void userId
})

it('未登录不能查询支付记录', async () => {
    const { env: e } = await startCloud()
    const listed = await e.app.request('/api/v1/account/billing/orders')
    expect(listed.status).toBe(401)
})

it('运营快照带书签条数时，收纳盒、MCP、同步仍可写入；到期只读仍拒绝写入', async () => {
    const { env: e, ops, token } = await startCloud()
    ops.snapshotFor = uid => activeSnapshot(uid, { bookmarkLimit: 1 })
    const post = (path: string, input: unknown) => e.app.request('/api/v1/' + path, {
        method: 'POST', headers: bearer(token), body: JSON.stringify(input),
    })
    const urls = ['https://example.com/a', 'https://example.com/b']
    const results = await Promise.all(urls.map(url => addBookmark(token, url, 'test')))
    expect(results.map(r => r.status).sort()).toEqual([201, 201])
    const deviceId = 'device-214'
    const duplicate = { kind: 'bookmark.create', browserId: 'b1', url: urls[0], title: 'test', folderPath: [] }
    expect((await post('sync/apply', { deviceId, mutations: [duplicate] })).status).toBe(200)
    const next = 'https://example.com/c'
    expect((await post('inbox/map', { deviceId, browserBookmarkId: 'b2', url: next })).status).toBeLessThan(300)
    const rpc = (name: string) => post('mcp', {
        id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: { url: next } },
    })
    expect((await rpc('bookmarks_add')).status).toBe(200)
    ops.snapshotFor = uid => activeSnapshot(uid, { readOnly: true })
    expect((await rpc('bookmarks_add')).status).toBe(403)
    expect((await rpc('bookmarks_search')).status).toBe(200)
    expect((await e.app.request('/api/v1/materials/scan/stream', { headers: bearer(token) })).status).toBe(403)
})

it('整库重导在运营快照带书签条数时仍可提交', async () => {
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
    expect((await post(path + '/commit', { confirm: true })).status).toBe(200)
    const kept = await e.app.request('/api/v1/bookmarks', { headers: bearer(token) })
    const titles = ((await kept.json()) as Array<{ title: string }>).map(row => row.title).sort()
    expect(titles).toEqual(['one', 'two'])
})

it('Free 账号即使运营快照书签上限为 0，同步与导入仍可写入', async () => {
    const { env: e, ops, token, userId } = await startCloud()
    ops.snapshotFor = id => activeSnapshot(id, { plan: 'free', pro: false, bookmarkLimit: 0, firstImportUnlimited: true })
    const ingest = (html: string) => e.app.request('/api/v1/bookmarks/ingest/html', {
        method: 'POST', headers: bearer(token), body: html,
    })
    expect((await addBookmark(token, 'https://example.com/a', '普通收藏')).status).toBe(201)
    expect((await ingest('invalid')).status).toBe(400)
    expect(e.registry.getSetting('cloud.firstImportAt.' + userId)).toBeNull()
    const first = await ingest('<DT><A HREF="https://example.com/b">B</A>')
    expect(first.status).toBe(200)
    expect(((await first.json()) as { imported: number }).imported).toBe(1)
    const start = e.registry.getSetting('cloud.firstImportAt.' + userId)
    expect(start).toBeTruthy()
    expect((await ingest('<DT><A HREF="https://example.com/c">C</A>')).status).toBe(200)
    expect(e.registry.getSetting('cloud.firstImportAt.' + userId)).toBe(start)
})
