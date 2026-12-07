/**
 * 资料判定链路（判定通道统一）集成测试：
 *  - 拆直通车：捕获正文不再把 article 自动送进资料库（官网/工具首页误转资料的根因）；视频/图片 URL 规则不变；
 *  - 扫描判定：模型不可用 = 未判定（不拿字数猜），判 entry 留书签、判 content 入库；
 *  - 置信度闸：material=true 但把握不足 → 保留书签（方向保守）；
 *  - 判定缓存：结论随正文指纹落库，重扫不重问模型（防结论翻转）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import { sha256Text } from '../../src/security/hash'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

const articleHtml = `<html><body><article>${'这是一段足够长的正文内容，用于验证资料判定链路。'.repeat(30)}</article></body></html>`
const longText = '这是一段足够长的正文内容，用于验证资料判定链路。'.repeat(30)

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `mv-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}

async function folders(): Promise<Array<{ id: string; name: string; parent_id: string | null }>> {
    return (await (await env.app.request('/api/v1/folders')).json()) as Array<{
        id: string
        name: string
        parent_id: string | null
    }>
}

interface ScanItem {
    id: string
    title: string
    status: 'created' | 'not_content' | 'failed'
    reason?: string
}
interface ScanDone {
    created: number
    notContent: number
    skipped: number
    remaining: number
    processed: number
}

async function scanFolder(folderId: string): Promise<{ items: ScanItem[]; done: ScanDone }> {
    const res = await env.app.request(`/api/v1/materials/scan/stream?folderId=${folderId}&includeSubfolders=1&limit=30`)
    expect(res.status).toBe(200)
    const text = await res.text()
    const items: ScanItem[] = []
    let done: ScanDone | null = null
    for (const frame of text.split('\n\n')) {
        const event = frame.match(/^event:\s*(\S+)/m)?.[1]
        const data = frame
            .split('\n')
            .filter(l => l.startsWith('data:'))
            .map(l => l.slice(5).replace(/^ /, ''))
            .join('\n')
        if (!event || !data) continue
        const payload = JSON.parse(data) as Record<string, unknown>
        if (event === 'item') items.push(payload as unknown as ScanItem)
        if (event === 'done') done = payload as unknown as ScanDone
    }
    expect(done).not.toBeNull()
    return { items, done: done! }
}

const materials = async (): Promise<Array<Record<string, unknown>>> => {
    const res = await env.app.request('/api/v1/materials')
    return ((await res.json()) as { items: Array<Record<string, unknown>> }).items
}

describe('资料判定链路（判定通道统一）', () => {
    it('拆直通车：捕获正文不再自动入库 article；视频仍按 URL 规则即时入库', async () => {
        env = makeEnv(null, true) // syncAi：捕获/物化链路在请求内同步完成
        await ingest([{ url: 'https://site-mv.example.com/', title: '官网首页', folderPath: ['样本'] }])
        const rows = (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{ id: string; title: string }>
        const site = rows.find(b => b.title === '官网首页')!
        const cap = await env.app.request('/api/v1/content/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkId: site.id, l2Text: longText }),
        })
        expect(cap.status).toBe(200)
        // 直接收藏通道（POST /bookmarks）：视频按 URL 形态即时入库
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                url: 'https://www.bilibili.com/video/BVmvtest001',
                title: '一个视频',
                folderId: env.store.ensurePath(['样本']).id,
            }),
        })

        // article：即使有 600+ 字全文也不入库——「有全文」≠「是内容页」，入库必须过 AI 内容判定
        const items = await materials()
        expect(items.find(i => i.bookmark_id === site.id)).toBeUndefined()
        // video：URL 形态级判据，不经内容判定
        expect(items.some(i => i.type === 'video')).toBe(true)
    })

    it('扫描无 LLM：article 未判定（书签保留原位），绝不拿字数猜「是不是内容页」；视频照常入库', async () => {
        env = makeEnv(null, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Promise.resolve(Buffer.from(articleHtml)),
                dispose: () => undefined,
            }),
        })
        await ingest([
            { url: 'https://llmless-mv.example.com/post', title: '无模型时的文章', folderPath: ['样本'] },
            { url: 'https://www.bilibili.com/video/BVmvtest002', title: '无模型时的视频', folderPath: ['样本'] },
        ])
        const root = (await folders()).find(f => f.name === '样本')!
        const { items, done } = await scanFolder(root.id)
        const article = items.find(i => i.title === '无模型时的文章')!
        expect(article.status).toBe('not_content')
        expect(article.reason).toBe('judge_llm_unavailable')
        expect(items.find(i => i.title === '无模型时的视频')?.status).toBe('created')
        expect(done.created).toBe(1)
        expect((await materials()).some(i => i.type === 'article')).toBe(false)
    })

    it('置信度闸：模型判 material=true 但把握不足 → 保留书签，结论落库（entry）', async () => {
        let calls = 0
        const llm = {
            chatJson: async (messages: Array<{ role: string; content: string }>) => {
                const sys = messages.find(m => m.role === 'system')?.content ?? ''
                if (sys.includes('判断每个网页')) {
                    calls += 1
                    const user = messages.find(m => m.role === 'user')?.content ?? '[]'
                    const parsed = JSON.parse(user) as Array<{ index: number }>
                    return { results: parsed.map(it => ({ index: it.index, material: true, confidence: 0.5 })) }
                }
                if (sys.includes('摘要助手'))
                    return { summary: '测试摘要', tags: ['测试'], keywords: [], category: ['其他'] }
                return {}
            },
        } as unknown as LlmClient
        env = makeEnv(llm, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Promise.resolve(Buffer.from(articleHtml)),
                dispose: () => undefined,
            }),
        })
        await ingest([{ url: 'https://lowconf-mv.example.com/post', title: '把握不足的文章', folderPath: ['样本'] }])
        const bmRow = (
            (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{ id: string; title: string }>
        ).find(b => b.title === '把握不足的文章')!
        const root = (await folders()).find(f => f.name === '样本')!
        const { items } = await scanFolder(root.id)
        const it0 = items.find(i => i.id === bmRow.id)!
        expect(it0.status).toBe('not_content')
        expect(it0.reason).toBe('low_confidence_kept_bookmark')
        expect((await materials()).some(i => i.bookmark_id === bmRow.id)).toBe(false)
        // 结论落库：重扫不重问模型，直接给 previously_judged_entry
        const callsAfterFirst = calls
        expect(callsAfterFirst).toBe(1)
        const again = await scanFolder(root.id)
        const it1 = again.items.find(i => i.id === bmRow.id)!
        expect(it1.reason).toBe('previously_judged_entry')
        expect(calls).toBe(callsAfterFirst) // 未再调用模型
    })

    it('判定缓存防翻转：同一正文判过非内容页，重扫直接复用结论且不重问模型', async () => {
        let calls = 0
        const llm = {
            chatJson: async (messages: Array<{ role: string; content: string }>) => {
                const sys = messages.find(m => m.role === 'system')?.content ?? ''
                if (sys.includes('判断每个网页')) {
                    calls += 1
                    const user = messages.find(m => m.role === 'user')?.content ?? '[]'
                    const parsed = JSON.parse(user) as Array<{ index: number }>
                    return { results: parsed.map(it => ({ index: it.index, material: false, confidence: 0.9 })) }
                }
                return {}
            },
        } as unknown as LlmClient
        env = makeEnv(llm, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Promise.resolve(Buffer.from(articleHtml)),
                dispose: () => undefined,
            }),
        })
        await ingest([{ url: 'https://entry-mv.example.com/post', title: '判为入口页的文章', folderPath: ['样本'] }])
        const root = (await folders()).find(f => f.name === '样本')!
        const first = await scanFolder(root.id)
        expect(first.items[0]?.reason).toBe('not_content_page')
        expect(calls).toBe(1)
        expect((await materials()).some(i => i.type === 'article')).toBe(false)

        const again = await scanFolder(root.id)
        expect(again.items[0]?.reason).toBe('previously_judged_entry')
        expect(calls).toBe(1) // 结论复用，未重问模型——「这轮留书签、下轮转资料」的翻转被锁死
    })

    it('正文变更后旧判定失效：指纹失配重新进内容判定', async () => {
        env = makeEnv(null, true)
        await ingest([{ url: 'https://stale-mv.example.com/post', title: '正文会变的文章', folderPath: ['样本'] }])
        const bmRow = (
            (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{ id: string; title: string }>
        ).find(b => b.title === '正文会变的文章')!
        env.store.upsertCache({ bookmarkId: bmRow.id, l2Text: longText, fetchedVia: 'extension_capture' })
        env.store.setPageVerdict(bmRow.id, sha256Text(longText), 'entry', 0.9, 'scan')
        // 指纹一致：判定有效
        expect(env.store.getPageVerdict(bmRow.id, sha256Text(longText))).toBe('entry')
        // 正文重捕获：指纹失配 → 视为未判定
        const newText = '重写后的新版本正文内容。'.repeat(40)
        env.store.upsertCache({ bookmarkId: bmRow.id, l2Text: newText, fetchedVia: 'extension_capture' })
        expect(env.store.getPageVerdict(bmRow.id, sha256Text(newText))).toBeNull()
    })
})
