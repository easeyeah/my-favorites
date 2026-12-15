/**
 * D155 归类层级：域名规则表达「领域 + 站点类型」两级语义。
 *
 * 缘起：juejin.cn 的公认分类是「技术社区」（站点类型），但规则表只能写单层类目。
 * 现规则可返回 { domain:'开发', siteType:'技术社区' }，落点按层级解析：
 * 库内有「开发/技术社区」→ 落子目录；没有 → 落「开发」并给出「新建分类」建议。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { LlmClient } from '@mf/ai/llm-client'

let env: TestEnv
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }

async function folder(name: string, parentId: string | null = null): Promise<{ id: string; name: string }> {
    return (await (
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name, parentId }),
        })
    ).json()) as { id: string; name: string }
}

async function suggest(url: string, title = '首页') {
    const res = await env.app.request('/api/v1/bookmarks/suggest', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ url, title }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as {
        category: string
        confidence: number
        source: string
        folderId: string | null
        folderPath: string[]
        newCategorySuggestions: string[]
        candidates: Array<{ folderId: string; name: string; confidence: number }>
    }
}

describe('D155 领域 + 站点类型两层归类', () => {
    it('库里有「开发/技术社区」→ juejin 精确落到子目录', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        const community = await folder('技术社区', dev.id)
        const r = await suggest('https://juejin.cn/', '掘金 - 代码不止')
        expect(r.source).toBe('domain_map')
        expect(r.category).toBe('开发/技术社区')
        expect(r.folderId).toBe(community.id)
        expect(r.folderPath).toEqual(['开发', '技术社区'])
        expect(r.newCategorySuggestions).toEqual([])
    })

    it('库里只有「开发」→ 不默认落泛目录，推荐新建「开发/技术社区」（备选低置信）', async () => {
        env = makeEnv()
        await folder('开发')
        const r = await suggest('https://juejin.cn/', '掘金 - 代码不止')
        // 站点类型子目录不存在：folderId 置空（不把「开发」当默认落点，避免 popup 一键保存落错层）
        expect(r.folderId).toBeNull()
        expect(r.category).toBe('开发/技术社区')
        expect(r.folderPath).toEqual([])
        expect(r.newCategorySuggestions).toContain('开发/技术社区')
        // 「开发」仍作为低置信备选出现（< 0.6，不会被 popup 自动选中）
        const devCand = r.candidates.find(c => c.name === '开发')
        expect(devCand?.confidence).toBeLessThan(0.6)
    })

    it('单层站点不受影响：github 仍落「开发」，不产生站点类型建议', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        const r = await suggest('https://github.com/a/b', 'repo')
        expect(r.category).toBe('开发')
        expect(r.folderId).toBe(dev.id)
        expect(r.newCategorySuggestions).toEqual([])
    })

    it('规则命中但子目录缺失不走 LLM 回退（已知域名权威快路径，避免慢与漂移）', async () => {
        let calls = 0
        const llm = { chatJson: async () => { calls++; return { candidates: [] } } } as unknown as LlmClient
        env = makeEnv(llm)
        await folder('开发')
        const r = await suggest('https://juejin.cn/', '掘金 - 代码不止')
        expect(r.category).toBe('开发/技术社区')
        expect(r.folderId).toBeNull()
        expect(r.newCategorySuggestions).toContain('开发/技术社区')
        expect(calls).toBe(0) // D155：规则权威，不调模型
    })
})
