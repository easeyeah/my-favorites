import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { BrowserReimportPreflight, BrowserReimportTask } from '@mf/shared'
import {
    BrowserReimportClient,
    BrowserReimportRunner,
    readBrowserImportSource,
    reimportOwnsSyncState,
    type BrowserReimportView,
    type ReimportIdentity,
    type ReimportMessage,
} from './browser-reimport'
import type { TreeNode } from './import'

const identity = { serverUrl: 'https://one.test', token: 'token-one' }
const before = { bookmarks: 400, folders: 30, materials: 9, privateBookmarks: 7 }
const preflight: BrowserReimportPreflight = { accountId: 'account-one', counts: before, revision: 'r1', activeTask: null }
const items = (n: number) => Array.from({ length: n }, (_, i) => ({ url: `https://source.test/${i}`, title: `t${i}`, folderPath: ['开发'], browserId: String(i) }))
function task(overrides: Partial<BrowserReimportTask> = {}): BrowserReimportTask {
    return {
        id: 'task-1', clientKey: 'lease-1', deviceId: 'device-1', scope: 'all', state: 'uploading', total: 250, received: 0,
        before, createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T01:00:00Z', expiresAt: '2026-12-12T01:30:00Z',
        backup: null, report: null, error: null, ...overrides,
    }
}
function completed(overrides: Partial<BrowserReimportTask> = {}): BrowserReimportTask {
    return task({ state: 'completed', received: 250, backup: { filename: 'pre-reimport-original.json', createdAt: '2026-12-12T01:01:00Z' },
        report: { imported: 247, skippedDuplicate: 2, skippedInvalid: 1, folders: 4, privateRestored: 6 }, ...overrides })
}
function harness(options: { timeoutMs?: number; onChange?: (view: Readonly<BrowserReimportView>) => void } = {}) {
    let config: ReimportIdentity = { ...identity }
    let current = true
    let stored: BrowserReimportTask | null = null
    const log: string[] = []
    let override: ((path: string, init: RequestInit) => Promise<Response | void>) | undefined
    let after: ((path: string) => Promise<void>) | undefined
    const fetcher = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(String(input))
        const path = url.pathname.replace('/api/v1', '') + url.search
        log.push(`${init.method ?? 'GET'} ${path}`)
        const injected = await override?.(path, init)
        if (injected) return injected
        let value: unknown
        if (path === '/bookmarks/reimport/preflight') value = preflight
        else if (path.startsWith('/bookmarks/reimport/tasks/current?')) value = { task: stored }
        else if (path === '/bookmarks/reimport/tasks' && init.method === 'POST') {
            const body = JSON.parse(String(init.body))
            stored = task({ clientKey: body.idempotencyKey, total: body.total, scope: body.scope })
            value = stored
        } else if (path.endsWith('/batches')) {
            const body = JSON.parse(String(init.body))
            expect(stored?.state).toBe('uploading')
            expect(body.offset).toBe(stored!.received)
            expect(body.items.length).toBeLessThanOrEqual(100)
            stored = { ...stored!, received: body.offset + body.items.length }
            value = stored
        } else if (path.endsWith('/commit')) {
            expect(stored?.received).toBe(stored?.total)
            stored = completed({ ...stored!, state: 'completed', backup: completed().backup, report: completed().report })
            value = stored
        } else if (path.endsWith('/cancel')) {
            expect(stored?.state).toBe('uploading')
            stored = { ...stored!, state: 'cancelled' }
            value = stored
        } else if (path.endsWith('/backup')) value = { source: 'original-library', bookmarks: before.bookmarks }
        else if (path === '/bookmarks/reimport/tasks/task-1') value = stored
        else throw new Error(`unexpected test request: ${path}`)
        await after?.(path)
        return Response.json(value)
    })
    const sendMessage = vi.fn(async (message: ReimportMessage): Promise<unknown> => {
        log.push(`${message.type} ${message.leaseId}`)
        return { ok: true }
    })
    const client = new BrowserReimportClient(identity, {
        readConfig: async () => config, sendMessage, fetch: fetcher, isCurrent: () => current,
        timeoutMs: options.timeoutMs ?? 1000, commitTimeoutMs: options.timeoutMs ?? 1000,
    })
    const runner = new BrowserReimportRunner(client, 'device-1', options.onChange)
    return {
        client, runner, fetcher, sendMessage, log,
        config: (value: ReimportIdentity) => { config = value },
        generation: () => { current = false },
        seed: (value: BrowserReimportTask | null) => { stored = value },
        stored: () => stored,
        override: (value: typeof override) => { override = value },
        after: (value: typeof after) => { after = value },
        start: (n = 250) => runner.start({ items: items(n), scope: 'all', preflight, key: 'lease-1' }),
    }
}

const tree: TreeNode[] = [{ id: '0', title: '', children: [
    { id: '1', title: '收藏夹栏', children: [{ id: '11', title: '开发', children: [
        { id: '12', title: '有效', url: 'https://valid.test/a' }, { id: '13', title: '非网页', url: 'chrome://settings' },
        { id: '14', title: '畸形', url: 'https://' },
    ] }] },
    { id: '2', title: '其他收藏夹', children: [{ id: '21', title: '另一个', url: 'https://other.test' }] },
] }]

describe('D151 来源与真实预检', () => {
    it('只读 checking 不阻挡权威同步读数，活动任务和停写阶段仍保护关闭意图', () => {
        const base = harness().runner.view
        expect(reimportOwnsSyncState(null)).toBe(false)
        expect(reimportOwnsSyncState({ ...base, phase: 'checking', busy: true })).toBe(false)
        expect(reimportOwnsSyncState({ ...base, phase: 'checking', busy: true, task: completed() })).toBe(false)
        for (const phase of ['pausing', 'creating', 'uploading', 'committing', 'recovering', 'cancelling'] as const) {
            expect(reimportOwnsSyncState({ ...base, phase })).toBe(true)
        }
        expect(reimportOwnsSyncState({ ...base, phase: 'checking', task: task() })).toBe(true)
        expect(reimportOwnsSyncState({ ...base, unknownCreate: true })).toBe(true)
        expect(reimportOwnsSyncState({ ...base, commitLocked: true })).toBe(true)
    })
    it('同一 flatten(scope) + URL 判据：all/bar/other，空和失败不伪装为可导入', async () => {
        const saved = JSON.stringify(tree)
        const bar = { url: 'https://valid.test/a', title: '有效', browserId: '12', folderPath: ['开发'], root: 'bar', browserFolderIds: ['11'] }
        const other = { url: 'https://other.test', title: '另一个', browserId: '21', folderPath: [], root: 'other', browserFolderIds: [] }
        const all = await readBrowserImportSource(async () => tree, 'all')
        expect(all).toHaveLength(2)
        expect(all).toEqual([bar, other])
        expect(await readBrowserImportSource(async () => tree, 'bar')).toEqual([bar])
        expect(await readBrowserImportSource(async () => tree, 'other')).toEqual([other])
        expect(await readBrowserImportSource(async () => [], 'all')).toEqual([])
        await expect(readBrowserImportSource(async () => { throw new Error('denied') }, 'all')).rejects.toThrow('denied')
        expect(JSON.stringify(tree)).toBe(saved)
    })
    it('D152 来源元数据无效返回可行动读取错误，绑定本地读取不吞成通用网络失败', async () => {
        const invalidTree: TreeNode[] = [{ id: '0', title: '', children: [{
            id: '1', title: '收藏夹栏', children: [{
                id: '2', title: '不应再作真实目录的标准根', children: [{ id: '12', title: '站', url: 'https://invalid-source.test/' }],
            }],
        }] }]
        const h = harness()
        await expect(h.client.local(() => readBrowserImportSource(async () => invalidTree, 'all'))).rejects.toMatchObject({
            code: 'browser_read_failed', hint: expect.stringContaining('请重新读取浏览器书签后重试'),
        })
        expect(h.fetcher).not.toHaveBeenCalled()
        expect(h.sendMessage).not.toHaveBeenCalled()
    })
    it('D152 默认读取的 root/目录 ID 链完整进入暂存批次，来源计数与树不变', async () => {
        const saved = structuredClone(tree)
        const source = await readBrowserImportSource(async () => tree, 'all')
        const h = harness()
        await h.runner.start({ items: source, scope: 'all', preflight, key: 'lease-1' })
        const batches = h.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/batches')).map(([, init]) => JSON.parse(String(init?.body)))
        expect(batches).toEqual([{ offset: 0, items: [
            { url: 'https://valid.test/a', title: '有效', browserId: '12', folderPath: ['开发'], root: 'bar', browserFolderIds: ['11'] },
            { url: 'https://other.test', title: '另一个', browserId: '21', folderPath: [], root: 'other', browserFolderIds: [] },
        ] }])
        expect(h.runner.view.task?.total).toBe(2)
        expect(h.runner.view.task?.received).toBe(2)
        expect(h.runner.view.task?.state).toBe('completed')
        expect(h.runner.view.task?.before).toEqual(before)
        expect(tree).toEqual(saved)
    })
    it('预检 counts 缺失不能用 0 兜底，确认失败不建任务', async () => {
        const h = harness()
        h.override(async path => path.endsWith('/preflight') ? Response.json({ ...preflight, counts: { bookmarks: 0 } }) : undefined)
        await expect(h.client.preflight()).rejects.toMatchObject({ code: 'invalid_response' })
        await h.start(0)
        expect(h.runner.view.error?.code).toBe('empty_source')
        expect(h.sendMessage).not.toHaveBeenCalled()
        expect(h.log).not.toContain('POST /bookmarks/reimport/tasks')
    })
})

describe('D151 bound client 身份与预算', () => {
    it('保留浏览器原生 fetch 的全局接收者，不把 client 实例当作 Window', async () => {
        const nativeLike = vi.fn(function (this: unknown) {
            if (this !== globalThis) throw new TypeError('Illegal invocation')
            return Promise.resolve(Response.json(preflight))
        })
        vi.stubGlobal('fetch', nativeLike)
        try {
            const client = new BrowserReimportClient(identity, {
                readConfig: async () => identity,
                sendMessage: async () => ({ ok: true }),
            })
            await expect(client.preflight()).resolves.toEqual(preflight)
            expect(nativeLike).toHaveBeenCalledOnce()
        } finally {
            vi.unstubAllGlobals()
        }
    })
    it('地址与令牌来自同一快照，请求前/后核对身份，禁止凭据重定向', async () => {
        const h = harness()
        expect((await h.client.preflight()).counts).toEqual(before)
        expect(h.fetcher.mock.calls[0]?.[0]).toBe('https://one.test/api/v1/bookmarks/reimport/preflight')
        const init = h.fetcher.mock.calls[0]![1]!
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer token-one')
        expect(init).toMatchObject({ cache: 'no-store', credentials: 'omit', redirect: 'error' })
        h.config({ serverUrl: 'https://two.test', token: 'token-two' })
        await expect(h.client.preflight()).rejects.toMatchObject({ code: 'account_changed' })
        expect(h.fetcher).toHaveBeenCalledTimes(1)
    })
    it('旧响应到达后拒绝返回旧数据，不续批发给同服务新账号', async () => {
        const h = harness()
        h.after(async path => { if (path.endsWith('/batches')) h.config({ ...identity, token: 'new-account' }) })
        await h.start()
        expect(h.runner.view.error?.code).toBe('account_changed')
        expect(h.log.filter(p => p.endsWith('/batches'))).toHaveLength(1)
        expect(h.log.some(p => p.endsWith('/commit'))).toBe(false)
        for (const [, init] of h.fetcher.mock.calls) expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token-one')
    })
    it('A→B→A 与显式 abort 也让旧代数永久失效', async () => {
        const h = harness()
        h.generation()
        await expect(h.client.current('device-1')).rejects.toMatchObject({ code: 'account_changed' })
        expect(h.fetcher).not.toHaveBeenCalled()
        const other = harness()
        other.client.abort()
        await expect(other.client.pause('lease-1')).rejects.toMatchObject({ code: 'account_changed' })
        expect(other.sendMessage).not.toHaveBeenCalled()
    })
    it('响应体读取期间换号也不能返回旧账号计数', async () => {
        const h = harness()
        h.override(async () => ({ ok: true, json: async () => {
            h.config({ ...identity, token: 'different' })
            return preflight
        } }) as Response)
        await expect(h.client.preflight()).rejects.toMatchObject({ code: 'account_changed' })
    })
    it('网络/本机消息挂起均有超时，未停稳不建任务', async () => {
        const h = harness({ timeoutMs: 10 })
        h.override(async () => new Promise(() => {}))
        await expect(h.client.preflight()).rejects.toMatchObject({ code: 'request_timeout' })
        const p = harness({ timeoutMs: 10 })
        p.sendMessage.mockImplementation(async message => message.type === 'reimport-release' ? { ok: true } : new Promise(() => {}))
        await p.start()
        expect(p.runner.view.error?.code).toBe('request_timeout')
        expect(p.fetcher).not.toHaveBeenCalled()
    })
    it('暂停明确失败不可当成功，发送 lease 和 expected，不自动重新开启同步', async () => {
        const h = harness()
        h.sendMessage.mockResolvedValueOnce({ error: 'writer_not_idle' })
        await h.start()
        expect(h.runner.view.error?.code).toBe('pause_failed')
        expect(h.fetcher).not.toHaveBeenCalled()
        expect(h.sendMessage.mock.calls[0]?.[0]).toEqual({ type: 'reimport-pause', expected: identity, leaseId: 'lease-1' })
        expect(h.sendMessage.mock.calls.some(([m]) => 'on' in m)).toBe(false)
    })
})

describe('D151 串行暂存、取消与状态恢复', () => {
    it('同帧互斥，100/100/50 串行暂存再单次 commit，全程不自动下载/AI/增量落正式库', async () => {
        const h = harness()
        await Promise.all([h.start(), h.start()])
        expect(h.log.filter(p => p === 'POST /bookmarks/reimport/tasks')).toHaveLength(1)
        const batches = h.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/batches')).map(([, init]) => JSON.parse(String(init?.body)))
        expect(batches.map(b => [b.offset, b.items.length])).toEqual([[0, 100], [100, 100], [200, 50]])
        expect(h.log[0]).toBe('reimport-pause lease-1')
        expect(h.log.filter(p => p.endsWith('/commit'))).toHaveLength(1)
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
        expect(h.runner.view.task?.report?.privateRestored).toBe(6)
        expect(h.log.some(p => /backup|export|organize|ingest/.test(p))).toBe(false)
        expect(h.sendMessage.mock.calls.filter(([m]) => m.type === 'reimport-pause')).toHaveLength(4)
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).toEqual({ type: 'reimport-release', expected: identity, leaseId: 'lease-1', committed: true })
    })
    it('上传期间取消同帧停止下一批/commit，服务端确认取消后才解除暂停', async () => {
        let runner!: BrowserReimportRunner
        let cancelled = false
        const h = harness({ onChange: view => {
            if (!cancelled && view.task?.received === 100) { cancelled = true; void runner.cancel() }
        } })
        runner = h.runner
        await h.start()
        expect(h.runner.view.task?.state).toBe('cancelled')
        expect(h.log.filter(p => p.endsWith('/batches'))).toHaveLength(1)
        expect(h.log.some(p => p.endsWith('/commit'))).toBe(false)
        expect(h.log).toContain('POST /bookmarks/reimport/tasks/task-1/cancel')
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
    })
    it('创建回包丢失以 current+clientKey 恢复，不重复建任务', async () => {
        const h = harness()
        let lost = false
        h.after(async path => { if (!lost && path === '/bookmarks/reimport/tasks') { lost = true; throw new TypeError('lost') } })
        await h.start()
        expect(h.runner.view.task?.state).toBe('completed')
        expect(h.log.filter(p => p === 'POST /bookmarks/reimport/tasks')).toHaveLength(1)
        expect(h.log).toContain('GET /bookmarks/reimport/tasks/current?deviceId=device-1')
    })
    it('恢复到另一页面的 clientKey 不得上传或提交', async () => {
        const h = harness()
        h.override(async path => {
            if (path === '/bookmarks/reimport/tasks') { h.seed(task({ clientKey: 'other-page' })); throw new TypeError('lost') }
        })
        await h.start()
        expect(h.runner.view.error?.code).toBe('create_unconfirmed')
        expect(h.log.some(p => /batches|commit/.test(p))).toBe(false)
    })
    it('批回执丢失后 GET 已接收位次，不能双发已确认批', async () => {
        const h = harness()
        let lost = false
        h.after(async path => { if (!lost && path.endsWith('/batches')) { lost = true; throw new TypeError('lost') } })
        await h.start()
        expect(h.runner.view.task?.state).toBe('completed')
        expect(h.log.filter(p => p.endsWith('/batches'))).toHaveLength(3)
        expect(h.log).toContain('GET /bookmarks/reimport/tasks/task-1')
    })
    it('批次未送达则按 GET 位次仅同载荷重放，不更换 offset/key', async () => {
        const h = harness()
        let lost = false
        h.override(async path => { if (!lost && path.endsWith('/batches')) { lost = true; throw new TypeError('offline') } })
        await h.start()
        expect(h.runner.view.task?.state).toBe('completed')
        const batches = h.fetcher.mock.calls.filter(([url]) => String(url).endsWith('/batches'))
        expect(batches[0]?.[1]?.body).toBe(batches[1]?.[1]?.body)
        expect(batches).toHaveLength(4)
    })
    it('commit 回包丢失用 GET 完成回执恢复，绝不二次 commit', async () => {
        const h = harness()
        h.after(async path => { if (path.endsWith('/commit')) throw new TypeError('response lost') })
        await h.start()
        expect(h.runner.view.task?.state).toBe('completed')
        expect(h.log.filter(p => p.endsWith('/commit'))).toHaveLength(1)
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
    })
    it('提交结果未知时保持锁和暂停，不能假取消；手动刷新最终恢复完成', async () => {
        const h = harness()
        let statusDown = true
        h.after(async path => { if (path.endsWith('/commit')) throw new TypeError('lost') })
        h.override(async path => { if (statusDown && path === '/bookmarks/reimport/tasks/task-1') throw new TypeError('offline') })
        await h.start()
        expect(h.runner.view.commitLocked).toBe(true)
        await h.runner.cancel()
        expect(h.runner.view.error?.code).toBe('already_committing')
        expect(h.log.some(p => p.endsWith('/cancel'))).toBe(false)
        expect(h.log.some(p => p.startsWith('reimport-release'))).toBe(false)
        statusDown = false
        await h.runner.refresh()
        expect(h.runner.view.task?.state).toBe('completed')
        expect(h.runner.view.commitLocked).toBe(false)
        expect(h.log.filter(p => p.endsWith('/commit'))).toHaveLength(1)
    })
    it('刷新已暂存任务只读，不续批/自动提交；取消用持久 clientKey 释放', async () => {
        const h = harness()
        h.seed(task({ received: 100, clientKey: 'lease-from-old-page' }))
        await h.runner.refresh()
        expect(h.runner.view.task?.received).toBe(100)
        expect(h.log).toEqual(['GET /bookmarks/reimport/tasks/current?deviceId=device-1'])
        await h.runner.cancel()
        expect(h.runner.view.task?.state).toBe('cancelled')
        expect(h.log.at(-1)).toBe('reimport-release lease-from-old-page')
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty('committed')
        expect(h.log.some(p => /commit|batches/.test(p))).toBe(false)
    })
    it('revision 过期必须重新预检并重新确认，不静默重试创建', async () => {
        const h = harness()
        h.override(async path => path === '/bookmarks/reimport/tasks' ? Response.json({ error: 'library_changed', hint: '库已变化，请重新预检' }, { status: 409 }) : undefined)
        await h.start()
        expect(h.runner.view.error?.code).toBe('library_changed')
        expect(h.log.filter(p => p === 'POST /bookmarks/reimport/tasks')).toHaveLength(1)
        expect(h.log.some(p => /commit|batches/.test(p))).toBe(false)
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
    })
    it('提交失败回执保留错误与旧库，解除临时暂停；释放失败仍可见', async () => {
        const h = harness()
        h.override(async path => {
            if (path.endsWith('/commit')) { h.seed(task({ state: 'failed', received: 250, error: { code: 'backup_failed', hint: '备份失败，原库未动' } })); return Response.json(h.stored()) }
        })
        h.sendMessage.mockImplementation(async m => m.type === 'reimport-release' ? { error: 'release not confirmed' } : { ok: true })
        await h.start()
        expect(h.runner.view.error).toMatchObject({ code: 'backup_failed', hint: '备份失败，原库未动' })
        expect(h.runner.view.task?.before).toEqual(before)
        expect(h.runner.view.releaseError?.code).toBe('release_failed')
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty('committed')
    })
    it('最后一批回执后同帧取消也不能滑进 commit', async () => {
        let runner!: BrowserReimportRunner
        let requested = false
        const h = harness({ onChange: view => {
            if (!requested && view.task?.received === 100) { requested = true; void runner.cancel() }
        } })
        runner = h.runner
        await h.start(100)
        expect(h.runner.view.task?.state).toBe('cancelled')
        expect(h.log.some(p => p.endsWith('/commit'))).toBe(false)
    })
    it('取消回包丢失用 GET 确认，不把未知取消当成关闭', async () => {
        const h = harness()
        h.seed(task({ received: 100 }))
        await h.runner.refresh()
        h.after(async path => { if (path.endsWith('/cancel')) throw new TypeError('lost') })
        await h.runner.cancel()
        expect(h.runner.view.task?.state).toBe('cancelled')
        expect(h.runner.view.error).toBeNull()
        expect(h.log.filter(p => p.endsWith('/cancel'))).toHaveLength(1)
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty('committed')
    })
    it('仅 GET 证实 completed 才携 committed 清旧映射；committing 不释放', async () => {
        const h = harness()
        h.seed(task({ state: 'committing', received: 250 }))
        await h.runner.refresh()
        expect(h.runner.view.commitLocked).toBe(true)
        expect(h.sendMessage).not.toHaveBeenCalled()
        h.seed(completed())
        await h.runner.refresh()
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).toMatchObject({ type: 'reimport-release', leaseId: 'lease-1', committed: true })
    })
    it('创建失败/取消发生在旧 completed 记录旁时，仍释放本轮 nonce，不能误清同步基线', async () => {
        let runner!: BrowserReimportRunner
        let requested = false
        const h = harness({ onChange: view => {
            if (!requested && view.phase === 'creating') { requested = true; void runner.cancel() }
        } })
        runner = h.runner
        h.seed(completed({ clientKey: 'old-lease' }))
        h.override(async path => path === '/bookmarks/reimport/tasks'
            ? Response.json({ error: 'library_changed', hint: 'changed' }, { status: 409 }) : undefined)
        await h.start()
        expect(h.runner.view.task).toBeNull()
        expect(h.log.at(-1)).toBe('reimport-release lease-1')
        expect(h.sendMessage.mock.calls.at(-1)?.[0]).not.toHaveProperty('committed')
    })
    it('释放失败后重试同一 nonce，不以旧 completed 改写本轮 lease，也不许开启新任务', async () => {
        const h = harness()
        h.seed(completed({ clientKey: 'old-lease' }))
        h.override(async path => path === '/bookmarks/reimport/tasks'
            ? Response.json({ error: 'library_changed', hint: 'changed' }, { status: 409 }) : undefined)
        let failRelease = true
        h.sendMessage.mockImplementation(async message => message.type === 'reimport-release' && failRelease ? { error: 'busy' } : { ok: true })
        await h.start()
        expect(h.runner.view.releaseError?.code).toBe('release_failed')
        const requestCount = h.fetcher.mock.calls.length
        await h.start()
        expect(h.fetcher.mock.calls.length).toBe(requestCount)
        failRelease = false
        await h.runner.refresh()
        const releases = h.sendMessage.mock.calls.filter(([m]) => m.type === 'reimport-release').map(([m]) => m)
        expect(releases[1]).toMatchObject({ leaseId: 'lease-1' })
        expect(releases[1]).not.toHaveProperty('committed')
    })
    it('下载仅显式 backup() 调用，鉴权取任务原始备份而非当前库导出', async () => {
        const h = harness()
        h.seed(completed())
        await h.runner.refresh()
        expect(h.log.some(p => p.endsWith('/backup'))).toBe(false)
        const blob = await h.client.backup('task-1')
        expect(JSON.parse(await blob.text())).toEqual({ source: 'original-library', bookmarks: 400 })
        expect(h.log.at(-1)).toBe('GET /bookmarks/reimport/tasks/task-1/backup')
    })
})

/** 静态调用方契约网，不冒充真浏览器验证；父会话负责 GUI/E2E。 */
describe('D151 imports 原生 dialog/入口契约', () => {
    const html = readFileSync(new URL('../../entrypoints/imports/index.html', import.meta.url), 'utf8')
    const main = readFileSync(new URL('../../entrypoints/imports/main.ts', import.meta.url), 'utf8')
    it('只有两个中性 SVG 动作，删除旧 realign/reset 和共享范围入口', () => {
        const row = html.match(/<div[^>]+id="reimport-row"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? ''
        expect(row.match(/<button\b/g)).toHaveLength(2)
        expect(row.match(/<svg\b/g)).toHaveLength(2)
        expect(row).toContain('补入缺失书签…')
        expect(row).toContain('从浏览器重新导入…')
        expect(row).not.toMatch(/class="[^"]*(danger|primary)|<select/)
        expect(html).not.toMatch(/id="(?:realign-run|resetimport-run|reimport-scope)"/)
        expect(main).not.toMatch(/\/bookmarks\/(?:realign|reset-library)|ensureSyncOff/)
    })
    it('原生模态、可见 h1 命名、独立 scope label、安全按钮 autofocus、内部进度和 live region', () => {
        expect(html.match(/<dialog\b/g)).toHaveLength(2)
        for (const [id, title, scope, cancel] of [
            ['missing-dialog', 'missing-title', 'missing-scope', 'missing-cancel'],
            ['browser-reimport-dialog', 'browser-reimport-title', 'browser-reimport-scope', 'browser-reimport-cancel'],
        ]) {
            const block = html.match(new RegExp(`<dialog id="${id}"[^>]*>[\\s\\S]*?</dialog>`))?.[0] ?? ''
            expect(block).toContain(`aria-labelledby="${title}"`)
            expect(block).toContain(`<h1 id="${title}"`)
            expect(block).toContain(`<label for="${scope}">来源范围</label>`)
            expect(block).toMatch(new RegExp(`<button[^>]+id="${cancel}"[^>]+autofocus`))
            expect(block).toContain('<progress ')
            expect(block).toContain('role="status"')
            expect(block).not.toMatch(/role="dialog"|aria-modal|tabindex="[1-9]/)
        }
        expect(main.match(/\.showModal\(\)/g)).toHaveLength(2)
        expect(main).toContain("reimportDialog.setAttribute('closedby', locked ? 'none' : 'closerequest')")
        expect(main).toContain("reimportDialog.addEventListener('cancel'")
        const css = readFileSync(new URL('../../entrypoints/imports/panel.css', import.meta.url), 'utf8')
        expect(css).toMatch(/dialog:modal\s*\{[^}]*overscroll-behavior:\s*contain/)
        expect(css).toMatch(/dialog::backdrop\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*contain/)
        expect(html).not.toMatch(/<[^>]+\son\w+=/i)
        expect(html).toContain('来源范围不限制整库清空。')
    })
    it('DOM 引用真实存在且 ID 唯一，避免交付带空按钮/丢失进度区', () => {
        const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]!)
        expect(new Set(ids).size).toBe(ids.length)
        for (const match of main.matchAll(/(?:\$|document\.getElementById)\('([^']+)'\)/g))
            expect(ids, `missing DOM id: ${match[1]}`).toContain(match[1])
    })
})
