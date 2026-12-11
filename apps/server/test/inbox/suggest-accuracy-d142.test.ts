/**
 * D142 归类精准增强（popup 即时建议）：
 * A 兜底目录置信闸（其他/待整理 ≤0.5 + 不建议新建兜底）；
 * C 陌生域名内容增强（隐私/敏感门控有界抓取 → snippet 喂模型；失败降级元数据）。
 * 缘起：qwmkv.com 被 LLM 塞「其他 90%」且 popup 默认选中——陌生域名无内容信号时 LLM 瞎猜。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { LlmClient } from '@mf/ai/llm-client'
import type { CrawlFetcher } from '../../src/services/pipeline'
import { CATCH_ALL_CONFIDENCE_CAP, SUGGEST_LLM_TIMEOUT_MS } from '../../src/services/pipeline/suggest'

let env: TestEnv
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }

async function createFolder(name: string): Promise<{ id: string; name: string }> {
    return (await (
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name }),
        })
    ).json()) as { id: string; name: string }
}

async function suggest(url: string, title: string) {
    const res = await env.app.request('/api/v1/bookmarks/suggest', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ url, title }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as {
        category: string
        confidence: number
        folderId: string | null
        candidates: Array<{ folderId: string; name: string; confidence: number }>
        newCategorySuggestions: string[]
        llmCategorySuggestion: { name: string; confidence: number } | null
    }
}

/** 记录调用的 LLM 替身（captured 供断言 prompt 与预算） */
function capturingLlm(out: unknown) {
    const captured: Array<{ messages: Array<{ role: string; content: string }>; opts?: { timeoutMs?: number } }> = []
    const llm = {
        chatJson: async (messages: Array<{ role: string; content: string }>, opts?: { timeoutMs?: number }) => {
            captured.push({ messages, opts })
            return out
        },
    } as unknown as LlmClient
    return { llm, captured }
}

const SNIPPET_HTML =
    '<html><head><title>七五网 - 高清影视</title>' +
    '<meta name="description" content="在线电影电视剧综艺">' +
    '</head><body><script>var tracker = 1</script><style>.a{color:red}</style>' +
    '<p>最新电影 电视剧 综艺 动漫 在线观看</p></body></html>'

function htmlFetcher(html: string, ok = true) {
    const calls: string[] = []
    const fetcher: CrawlFetcher = async url => {
        calls.push(url)
        return {
            ok,
            status: ok ? 200 : 503,
            readBody: async () => Buffer.from(ok ? html : ''),
            dispose: () => undefined,
        }
    }
    return { fetcher, calls }
}

describe('D142 A：兜底目录置信闸', () => {
    it('「其他」高置信被 cap 到 0.5，首选重排为真实目录', async () => {
        const { llm } = capturingLlm({
            candidates: [
                { category: '其他', confidence: 0.9 },
                { category: '影音', confidence: 0.7 },
            ],
        })
        env = makeEnv(llm)
        await createFolder('其他')
        const video = await createFolder('影音')

        const body = await suggest('https://www.qwmkv.com/', '七五网')
        const catchAll = body.candidates.find(c => c.name === '其他')
        expect(catchAll?.confidence).toBeLessThanOrEqual(CATCH_ALL_CONFIDENCE_CAP)
        // cap 后按置信重排：真实目录成为首选（popup 默认选中只认过阈首选）
        expect(body.candidates[0]?.name).toBe('影音')
        expect(body.folderId).toBe(video.id)
        expect(body.category).toBe('影音')
    })

    it('编号前缀兜底目录（L 待整理）同样被 cap', async () => {
        const { llm } = capturingLlm({ candidates: [{ category: '待整理', confidence: 0.95 }] })
        env = makeEnv(llm)
        await createFolder('L 待整理')

        const body = await suggest('https://www.qwmkv.com/', '七五网')
        expect(body.candidates[0]?.name).toBe('L 待整理')
        expect(body.candidates[0]?.confidence).toBeLessThanOrEqual(CATCH_ALL_CONFIDENCE_CAP)
    })

    it('不建议新建兜底目录；freeSuggestion 落兜底类目同样 cap', async () => {
        const { llm } = capturingLlm({
            candidates: [
                { category: '其他', confidence: 0.95 },
                { category: '影视资源', confidence: 0.8 },
            ],
            freeSuggestion: { primary: '其他', subcategory: '影视', confidence: 0.9 },
        })
        env = makeEnv(llm)

        const body = await suggest('https://www.qwmkv.com/', '七五网')
        expect(body.newCategorySuggestions).toEqual(['影视资源'])
        expect(body.llmCategorySuggestion?.name).toBe('其他/影视')
        expect(body.llmCategorySuggestion?.confidence).toBeLessThanOrEqual(CATCH_ALL_CONFIDENCE_CAP)
    })
})

describe('D142 C：陌生域名内容增强', () => {
    it('规则未命中 → 抓页面 snippet 喂模型（标题/描述/正文进 prompt，LLM 有界 8s）', async () => {
        const { llm, captured } = capturingLlm({
            candidates: [{ category: '影音', confidence: 0.85 }],
            freeSuggestion: { primary: '影音影视', subcategory: '在线观影', confidence: 0.8 },
        })
        const { fetcher, calls } = htmlFetcher(SNIPPET_HTML)
        env = makeEnv(llm, false, { crawlFetcher: fetcher })
        const video = await createFolder('影音')

        const body = await suggest('https://www.qwmkv.com/', '七五网')
        expect(calls).toEqual(['https://www.qwmkv.com/'])
        expect(captured).toHaveLength(1)
        const user = captured[0]!.messages.find(m => m.role === 'user')!.content
        expect(user).toContain('页面标题: 七五网 - 高清影视')
        expect(user).toContain('页面描述: 在线电影电视剧综艺')
        // 粗取口径与 crawlOne 一致：<title> 文本也进正文（标签剥除后残留），断言取正文片段
        expect(user).toContain('最新电影 电视剧 综艺 动漫 在线观看')
        expect(user).not.toContain('var tracker') // 脚本已剥
        expect(captured[0]!.opts?.timeoutMs).toBe(SUGGEST_LLM_TIMEOUT_MS)
        expect(body.folderId).toBe(video.id)
        expect(body.category).toBe('影音')
    })

    it('已知域名规则高置信快路径不抓不调模型', async () => {
        const { llm, captured } = capturingLlm({ candidates: [] })
        const { fetcher, calls } = htmlFetcher(SNIPPET_HTML)
        env = makeEnv(llm, false, { crawlFetcher: fetcher })
        await createFolder('B 开发')

        const body = await suggest('https://github.com/d142/repo', 'repo')
        expect(body.category).toBe('B 开发')
        expect(calls).toHaveLength(0)
        expect(captured).toHaveLength(0)
    })

    it('敏感内容不抓不送模型（红线②/D127），降级规则结果', async () => {
        const { llm, captured } = capturingLlm({ candidates: [{ category: '影音', confidence: 0.9 }] })
        const { fetcher, calls } = htmlFetcher(SNIPPET_HTML)
        env = makeEnv(llm, false, { crawlFetcher: fetcher })
        await createFolder('影音')

        const body = await suggest('https://www.pornhub.com/', 'some title')
        expect(calls).toHaveLength(0)
        expect(captured).toHaveLength(0)
        expect(body.folderId).toBeNull()
        expect(body.candidates).toHaveLength(0)
    })

    it('抓取失败静默降级元数据-only：LLM 仍返回，prompt 无正文摘录', async () => {
        const { llm, captured } = capturingLlm({ candidates: [{ category: '影音', confidence: 0.8 }] })
        const { fetcher, calls } = htmlFetcher('', false)
        env = makeEnv(llm, false, { crawlFetcher: fetcher })
        const video = await createFolder('影音')

        const body = await suggest('https://www.qwmkv.com/', '七五网')
        expect(calls).toHaveLength(1)
        expect(captured).toHaveLength(1)
        const user = captured[0]!.messages.find(m => m.role === 'user')!.content
        expect(user).not.toContain('正文摘录')
        expect(user).toContain('URL: https://www.qwmkv.com/')
        expect(body.folderId).toBe(video.id)
    })
})