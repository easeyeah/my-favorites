/**
 * D143 Web 优先形态：服务端无扩展捕获链路（A1/A2/A3）+ MCP 书签读写（D）。
 * 敏感闸用用户自定义词（不引用词表原文）验证「汇聚点继承」——add 成功、抓取被拒。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { INBOX_FOLDER_TITLE } from '@mf/shared'
import { makeEnv, type TestEnv } from '../test-env'
import { INBOX_SWEEP_INTERVAL_MS, startInboxSweep } from '../../src/jobs/scheduler'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    vi.useRealTimers()
})

const PAGE_HTML =
    '<html><head><title>示例页面标题</title><meta name="description" content="示例页面描述"></head><body>' +
    '正文内容'.repeat(200) +
    '</body></html>'

function crawlStub(body = PAGE_HTML): {
    fetcher: (url: string) => Promise<{
        ok: boolean
        status: number
        readBody: (max: number) => Promise<Buffer>
        dispose: () => void
    }>
    calls: string[]
} {
    const calls: string[] = []
    return {
        calls,
        fetcher: async (url: string) => {
            calls.push(url)
            return {
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(body),
                dispose: () => undefined,
            }
        },
    }
}

async function poll<T>(fn: () => T | undefined | false, timeoutMs = 3000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        const v = fn()
        if (v) return v
        if (Date.now() > deadline) throw new Error('poll timeout')
        await new Promise(r => setTimeout(r, 15))
    }
}

const rpc = async (
    e: TestEnv,
    body: Record<string, unknown>,
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> => {
    const res = await e.app.request('/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    return (await res.json()) as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

const callTool = async (
    e: TestEnv,
    name: string,
    args: Record<string, unknown> = {},
): Promise<{ isError?: boolean; text: string; payload?: Record<string, unknown> }> => {
    const out = await rpc(e, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const result = out.result as { content: Array<{ text: string }>; isError?: boolean }
    const text = result.content[0]?.text ?? ''
    let payload: Record<string, unknown> | undefined
    try {
        payload = JSON.parse(text) as Record<string, unknown>
    } catch {
        payload = undefined
    }
    return { isError: result.isError, text, payload }
}

describe('D143 A1 · 标题回填（crawlOne 单点）', () => {
    it('占位标题回填标题 + 描述；用户手填标题永不覆盖', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: false, crawlFetcher: stub.fetcher })
        const folder = env.store.createFolder('普通目录', null, 'user')
        // 占位标题（创建时回退 URL）
        const url = 'https://example.com/a'
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: url,
            urlCanonical: url,
            urlKeyVersion: 2,
            title: url,
        })
        const r = await env.pipeline.crawlOne(bm.id)
        expect(r.ok).toBe(true)
        const after = env.store.getBookmark(bm.id)!
        expect(after.title).toBe('示例页面标题')
        expect(after.description).toBe('示例页面描述')
        // 用户手填标题：同一次抓取只补描述
        const url2 = 'https://example.com/b'
        const bm2 = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: url2,
            urlCanonical: url2,
            urlKeyVersion: 2,
            title: '用户自己的标题',
        })
        await env.pipeline.crawlOne(bm2.id)
        const after2 = env.store.getBookmark(bm2.id)!
        expect(after2.title).toBe('用户自己的标题')
        expect(after2.description).toBe('示例页面描述')
    })

    it('skipMeta（整理任务取证）不回写标题与描述', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: false, crawlFetcher: stub.fetcher })
        const folder = env.store.createFolder('普通目录', null, 'user')
        const url = 'https://example.com/c'
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: url,
            urlCanonical: url,
            urlKeyVersion: 2,
            title: url,
        })
        await env.pipeline.crawlOne(bm.id, { skipMeta: true })
        const after = env.store.getBookmark(bm.id)!
        expect(after.title).toBe(url)
        expect(after.description).toBeNull()
    })

    it('隐私/敏感不抓取（新触发点继承汇聚点，不另写判定）', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: false, crawlFetcher: stub.fetcher })
        env.store.addSensitiveWord('mf-d143-probe')
        const folder = env.store.createFolder('普通目录', null, 'user')
        const url = 'https://mf-d143-probe.example/x'
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: url,
            urlCanonical: url,
            urlKeyVersion: 2,
            title: url,
        })
        const r = await env.pipeline.crawlOne(bm.id)
        expect(r.ok).toBe(false)
        expect(r.reason).toBe('sensitive_content')
        expect(stub.calls).toHaveLength(0)
        expect(env.store.getBookmark(bm.id)!.title).toBe(url)
    })
})

describe('D143 A2 · 创建触发（无扩展捕获路径）', () => {
    it('落收纳盒 → 服务端自动归位（零手动），写版本与 placed 状态', async () => {
        env = makeEnv(null, true, { autoCaptureTriggers: true })
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        const res = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/d143/probe', title: 'd143 probe repo' }),
        })
        const bm = (await res.json()) as { id: string }
        const placed = await poll(() => {
            const cur = env.store.getBookmark(bm.id)
            return cur && cur.folder_id !== inbox.id ? cur : false
        })
        // github.com 域名规则 → 「开发」目录
        const folder = env.store.getFolder(placed.folder_id)!
        expect(folder.name).toBe('开发')
        expect(env.store.getInboxState(bm.id)?.state).toBe('placed')
        expect(env.store.listVersions(10).length).toBeGreaterThanOrEqual(1)
        // 再次手工 process 不重复分类（状态机逐项重查）
        const again = (await (
            await env.app.request('/api/v1/inbox/process', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ bookmarkIds: [bm.id] }),
            })
        ).json()) as { moved: unknown[]; left: Array<{ reason: string }> }
        expect(again.moved).toHaveLength(0)
        expect(again.left.map(l => l.reason)).toContain('not_in_inbox')
    })

    it('普通目录 + 占位标题 → 服务端补抓回填（触发即返回，异步完成）', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: true, crawlFetcher: stub.fetcher })
        const folder = env.store.createFolder('普通目录', null, 'user')
        const res = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/d', folderId: folder.id }),
        })
        const bm = (await res.json()) as { id: string; title: string }
        expect(bm.title).toBe('https://example.com/d')
        await poll(() => env.store.getBookmark(bm.id)?.title === '示例页面标题')
        expect(env.store.getBookmark(bm.id)!.description).toBe('示例页面描述')
        expect(stub.calls.length).toBe(1)
    })

    it('真实标题（扩展捕获/用户手填）不触发服务端抓取', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: true, crawlFetcher: stub.fetcher })
        const folder = env.store.createFolder('普通目录', null, 'user')
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://example.com/e', title: '真实标题', folderId: folder.id }),
        })
        await new Promise(r => setTimeout(r, 150))
        expect(stub.calls).toHaveLength(0)
    })
})

describe('D143 A3 · 收纳盒清扫常驻（不挂可选调度开关）', () => {
    it('启动补扫 + 小时轮询；常量命名导出', async () => {
        vi.useFakeTimers()
        env = makeEnv(null, false)
        const inbox = env.store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        const url = 'https://example.com/sweep'
        const bm = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: url,
            urlCanonical: url,
            urlKeyVersion: 2,
            title: 'sweep item',
        })
        const spy = vi.spyOn(env.pipeline, 'processInbox').mockResolvedValue({
            moved: [],
            left: [],
            versionId: null,
            queued: [],
        })
        startInboxSweep(env.store, env.pipeline, undefined)
        await vi.advanceTimersByTimeAsync(5_000)
        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy.mock.calls[0]![0]).toEqual([bm.id])
        await vi.advanceTimersByTimeAsync(INBOX_SWEEP_INTERVAL_MS)
        expect(spy).toHaveBeenCalledTimes(2)
        expect(INBOX_SWEEP_INTERVAL_MS).toBe(3_600_000)
    })
})

describe('D143 D · MCP 书签读写（AI 一等消费者扩展到书签面）', () => {
    it('bookmarks_add：目录名归一解析 + 规范 URL 查重', async () => {
        env = makeEnv(null, true, { autoCaptureTriggers: false })
        const dev = env.store.createFolder('B 开发', null, 'user')
        const a = await callTool(env, 'bookmarks_add', { url: 'https://example.com/mcp1', title: 'MCP 条目', folder: '开发' })
        expect(a.isError).toBeFalsy()
        expect(a.payload?.duplicate).toBe(false)
        expect(a.payload?.folder_path).toEqual(['B 开发'])
        const again = await callTool(env, 'bookmarks_add', { url: 'https://example.com/mcp1' })
        expect(again.payload?.duplicate).toBe(true)
        expect(again.payload?.id).toBe(a.payload?.id)
        expect(env.store.getBookmark(String(a.payload?.id))!.folder_id).toBe(dev.id)
    })

    it('bookmarks_add 无目录/目录解析不到 → 收纳盒 + 自动归位', async () => {
        env = makeEnv(null, true, { autoCaptureTriggers: true })
        const res = await callTool(env, 'bookmarks_add', { url: 'https://github.com/d143/mcp', title: 'mcp 仓库', folder: '不存在的目录' })
        expect(res.isError).toBeFalsy()
        expect(res.payload?.inbox).toBe(true)
        expect(String(res.payload?.note)).toContain('收纳盒')
        const id = String(res.payload?.id)
        const placed = await poll(() => {
            const cur = env.store.getBookmark(id)
            return cur && !env.store.getFolder(cur.folder_id)!.is_system_inbox ? cur : false
        })
        expect(env.store.getFolder(placed.folder_id)!.name).toBe('开发')
    })

    it('bookmarks_search：关键词 + 目录子树 + 私密永不返回', async () => {
        env = makeEnv(null, true, { autoCaptureTriggers: false })
        const parent = env.store.createFolder('检索根', null, 'user')
        const child = env.store.createFolder('子目录', parent.id, 'user')
        const mk = (folderId: string, title: string): string =>
            env.store.createBookmark({
                folderId,
                urlRaw: `https://example.com/${encodeURIComponent(title)}`,
                urlCanonical: `https://example.com/${encodeURIComponent(title)}`,
                urlKeyVersion: 2,
                title,
            }).id
        const a = mk(parent.id, '共用关键词 A')
        const b = mk(child.id, '共用关键词 B')
        const secret = mk(parent.id, '共用关键词 私密')
        env.store.updateBookmark(secret, { is_private: 1 })
        const found = await callTool(env, 'bookmarks_search', { q: '共用关键词', folder: '检索根' })
        expect(found.isError).toBeFalsy()
        const ids = ((found.payload?.bookmarks as Array<{ id: string }>) ?? []).map(x => x.id)
        expect(ids).toEqual(expect.arrayContaining([a, b]))
        expect(ids).not.toContain(secret)
        const missing = await callTool(env, 'bookmarks_search', { folder: '不存在的目录' })
        expect(missing.isError).toBe(true)
    })

    it('bookmarks_get：全文返回；私密 not_found；已转资料提示 materials_get', async () => {
        env = makeEnv(null, true, { autoCaptureTriggers: false })
        const folder = env.store.createFolder('读取目录', null, 'user')
        const url = 'https://example.com/get'
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: url,
            urlCanonical: url,
            urlKeyVersion: 2,
            title: '读取条目',
        })
        env.store.upsertCache({ bookmarkId: bm.id, l2Text: '已存正文内容'.repeat(20), fetchedVia: 'server_crawl' })
        const got = await callTool(env, 'bookmarks_get', { id: bm.id })
        expect(got.isError).toBeFalsy()
        expect(String(got.payload?.full_text)).toContain('已存正文内容')
        env.store.updateBookmark(bm.id, { is_private: 1 })
        const hidden = await callTool(env, 'bookmarks_get', { id: bm.id })
        expect(hidden.isError).toBe(true)
        // 已转资料：书签面隐藏 → 提示改用 materials_get
        const bm2 = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/get2',
            urlCanonical: 'https://example.com/get2',
            urlKeyVersion: 2,
            title: '已转资料条目',
        })
        env.store.upsertMaterial({ bookmarkId: bm2.id, type: 'article', signals: [], meta: { textLen: 10 } })
        expect(env.store.anchorConvertedBookmark(bm2.id)).toBeTruthy()
        const converted = await callTool(env, 'bookmarks_get', { id: bm2.id })
        expect(converted.isError).toBe(true)
        expect(converted.text).toContain('materials_get')
    })

    it('敏感 URL：add 成功、归位流水线拒收（privacy_hold）且不抓取', async () => {
        const stub = crawlStub()
        env = makeEnv(null, true, { autoCaptureTriggers: true, crawlFetcher: stub.fetcher })
        env.store.addSensitiveWord('mf-d143-mcp')
        const res = await callTool(env, 'bookmarks_add', { url: 'https://mf-d143-mcp.example/item' })
        expect(res.isError).toBeFalsy()
        const id = String(res.payload?.id)
        await poll(() => env.store.getInboxState(id)?.state === 'privacy_hold')
        expect(stub.calls).toHaveLength(0)
        expect(env.store.getBookmark(id)!.title).toBe('https://mf-d143-mcp.example/item')
    })
})