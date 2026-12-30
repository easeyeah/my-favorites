import { afterEach, expect, it, vi } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

const title = 'SerpApi: Google Search API'
const url = 'https://serpapi.com/'
const description = 'SerpApi is a real-time API to access Google search results.'
function setup(answer: object) {
    const chatJson = vi.fn(async (messages: { content: string }[]) => {
        if (messages[0]!.content.includes('映射到用户现有目录')) {
            const folders = JSON.parse(messages[1]!.content).folders
            return { matches: [{ index: folders.find((f: {path: string[]}) => f.path.at(-1) === '开发').index,
                relation: 'broader', confidence: 0.9 }] }
        }
        return { purpose: { label: '搜索接口', confidence: 0.92, ...answer } }
    })
    const html = `<meta name="description" content="${description}"><img src="tracking.png"><p>Search results</p><script>unfinished_code`
    env = makeEnv({ chatJson } as unknown as LlmClient, false, { crawlFetcher: async () => ({
        ok: true, status: 200, readBody: async () => Buffer.from(html), dispose: () => {},
    }) })
    return chatJson
}

it('英文页面按原文编号取证，中文用途能继续映射到已有上级目录', async () => {
    const chat = setup({ evidenceId: 2 })
    const folder = env.store.createFolder('开发', null)
    const result = await env.pipeline.suggestWithLlmFallback(url, title)
    expect(result).toMatchObject({ folderId: folder.id, newCategorySuggestions: ['搜索接口'] })
    expect(chat.mock.calls[0]![0][1]!.content).toContain('[2] 页面描述: ' + description)
    expect(chat.mock.calls[0]![0][1]!.content).not.toMatch(/tracking.png|unfinished_code/)
    expect(result.candidates[0]?.reason).toContain('SerpApi is a real-time API')
})
it('兼容旧协议的长原文，完整核验后才截短展示', async () => {
    setup({ evidence: description })
    expect((await env.pipeline.suggestWithLlmFallback(url, title)).newCategorySuggestions).toEqual(['搜索接口'])
})
it.each([0, -1, 1.5, 99, '2'])('错误编号 %s 不接受同次响应的替代引文', async evidenceId => {
    const chat = setup({ evidenceId, evidence: title })
    expect(await env.pipeline.suggestWithLlmFallback(url, title)).toMatchObject({
        emptyReason: 'invalid_evidence', candidates: [], newCategorySuggestions: [],
    })
    expect(chat).toHaveBeenCalledTimes(1)
})
it('低置信与没有配置模型分别说明原因', async () => {
    setup({ evidenceId: 1, confidence: 0.4 })
    expect((await env.pipeline.suggestWithLlmFallback(url, title)).emptyReason).toBe('uncertain')
    env.cleanup()
    env = makeEnv(null)
    expect((await env.pipeline.suggestWithLlmFallback(url, title)).emptyReason).toBe('unconfigured')
})

it('分类取证不把导航下载入口喂给模型，正文用途仍可编号引用', async () => {
    const productTitle = 'PhoneBridge · Your Android phone and your PC, working as one'
    const productUrl = 'https://phonebridge.org/'
    const html =
        '<html><head><title>' + productTitle + '</title>' +
        '<meta name="description" content="Notifications, texts and calls on your PC. Files and clipboard both ways.">' +
        '</head><body><header><nav>Features Docs Download English Deutsch 日本語 简体中文</nav></header>' +
        '<main><p>Your Android phone and your PC, working as one. Notifications, texts and calls on your PC.</p></main>' +
        '<footer>Help Privacy</footer></body></html>'
    const chatJson = vi.fn(async (messages: { content: string }[]) => {
        if (messages[0]!.content.includes('映射到用户现有目录')) {
            const folders = JSON.parse(messages[1]!.content).folders as Array<{ index: number; path: string[] }>
            return { matches: [{ index: folders.find(f => f.path.at(-1) === '远程控制')!.index, relation: 'same', confidence: 0.92 }] }
        }
        const evidence = messages[1]!.content
        expect(evidence).toContain('working as one')
        expect(evidence).not.toMatch(/Deutsch|日本語|简体中文/)
        expect(evidence).not.toContain('Features Docs Download')
        const id = Number(/\[(\d+)\] 正文摘录:/.exec(evidence)?.[1])
        return { purpose: { action: '同步', object: '手机与电脑', label: '远程控制', evidenceId: id, confidence: 0.93 } }
    })
    env = makeEnv({ chatJson } as unknown as LlmClient, false, { crawlFetcher: async () => ({
        ok: true, status: 200, readBody: async () => Buffer.from(html), dispose: () => {},
    }) })
    const folder = env.store.createFolder('远程控制', null)
    const result = await env.pipeline.suggestWithLlmFallback(productUrl, productTitle)
    expect(result).toMatchObject({ folderId: folder.id, source: 'llm' })
    expect(result.candidates[0]?.reason).toContain('页面用途「远程控制」')
})

it('产品自己的下载页若先被判成软件下载，会再判一次并改按产品能力归类', async () => {
    const productUrl = 'https://phonebridge.org/download'
    const productTitle = 'Download · PhoneBridge'
    const html =
        '<html><head><title>' + productTitle + '</title>' +
        '<meta name="description" content="Download PhoneBridge for Android and Windows.">' +
        '</head><body><main><p>Install PhoneBridge on your PC and phone, then pair them to read notifications.</p></main></body></html>'
    let purposeCalls = 0
    const chatJson = vi.fn(async (messages: { content: string }[]) => {
        if (messages[0]!.content.includes('映射到用户现有目录')) {
            const folders = JSON.parse(messages[1]!.content).folders as Array<{ index: number; path: string[] }>
            return { matches: [{ index: folders.find(f => f.path.at(-1) === '远程控制')!.index, relation: 'same', confidence: 0.9 }] }
        }
        purposeCalls += 1
        if (purposeCalls === 1) {
            return { purpose: { action: '下载', object: 'PhoneBridge', label: '软件下载', evidenceId: 3, confidence: 0.9 } }
        }
        expect(messages[0]!.content).toContain('不要返回软件下载')
        expect(messages[1]!.content).toContain('pair them to read notifications')
        expect(messages[1]!.content).not.toContain('TITLE:')
        expect(messages[1]!.content).not.toContain('页面描述:')
        return { purpose: { action: '同步', object: '手机与电脑', label: '远程控制', evidenceId: 1, confidence: 0.92 } }
    })
    env = makeEnv({ chatJson } as unknown as LlmClient, false, { crawlFetcher: async () => ({
        ok: true, status: 200, readBody: async () => Buffer.from(html), dispose: () => {},
    }) })
    env.store.createFolder('资源下载', null)
    const folder = env.store.createFolder('远程控制', null)
    const result = await env.pipeline.suggestWithLlmFallback(productUrl, productTitle)
    expect(purposeCalls).toBe(2)
    expect(result).toMatchObject({ folderId: folder.id, source: 'llm' })
    expect(result.candidates.map(c => c.name)).not.toContain('资源下载')
})
