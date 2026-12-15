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
