/**
 * D157：LLM 语义建议锚定本地层级——freeSuggestion 的 primary 解析到本地顶级领域，
 * subcategory 作为其子级，综合出「开发/云通信API」这类准确两层目录（本地词汇定父级 +
 * 模型语义定子级）。规则表覆盖不了长尾站点，锚定综合是对「领域/站点类型」两层语义的通用实现。
 *
 * 缘起：用户实测 yunpian.com（云通信 API 服务商）——规则表加不完，LLM 落到已有「开发/API接口服务」
 * 是复用但不够准；用户拍板「LLM 语义建议最好能和本地目录综合一下，得到 开发/云通信 这样的目录」。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { LlmClient } from '@mf/ai/llm-client'

let env: TestEnv
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }

async function createFolder(name: string, parentId?: string): Promise<{ id: string; name: string }> {
    return (await (
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ name, parentId }),
        })
    ).json()) as { id: string; name: string }
}

/** 记录调用的 LLM 替身（captured 供断言 prompt 内容） */
function capturingLlm(out: unknown) {
    const captured: Array<{ messages: Array<{ role: string; content: string }> }> = []
    const llm = {
        chatJson: async (messages: Array<{ role: string; content: string }>) => {
            captured.push({ messages })
            return out
        },
    } as unknown as LlmClient
    return { llm, captured }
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
        source: string
        folderId: string | null
        folderPath: string[]
        candidates: Array<{ folderId: string; name: string; confidence: number }>
        newCategorySuggestions: string[]
        llmCategorySuggestion: { name: string; confidence: number } | null
    }
}

describe('D157 LLM 语义建议锚定本地层级', () => {
    it('yunpian 型：primary「开发技术」锚定「开发」，子级缺失 → 推荐「开发/云通信API」', async () => {
        const { llm, captured } = capturingLlm({
            candidates: [{ category: 'API接口服务', confidence: 0.72 }],
            freeSuggestion: { primary: '开发技术', subcategory: '云通信API', confidence: 0.86 },
        })
        env = makeEnv(llm)
        const dev = await createFolder('开发')
        await createFolder('API接口服务', dev.id)

        const r = await suggest('https://www.yunpian.com/', '云片 - 专业的云通信服务商')
        expect(r.source).toBe('llm')
        expect(r.category).toBe('开发/云通信API')
        expect(r.folderId).toBeNull()
        expect(r.folderPath).toEqual([])
        expect(r.newCategorySuggestions[0]).toBe('开发/云通信API')
        // 已有的近似目录降为备选（不冒充首选落点）
        expect(r.candidates.some(c => c.name === 'API接口服务')).toBe(true)
        expect(r.llmCategorySuggestion).toBeNull() // 综合建议已承载语义，原始自由建议不重复展示
        // D179：语义锚定在本地完成，目录词汇不进入页面用途判断。
        expect(captured[0]!.messages[1]!.content).not.toContain('用户顶级领域参考')
        expect(captured[0]!.messages[1]!.content).not.toContain('API接口服务')
    })

    it('锚定子目录已存在（开发/云通信）→ 直接落子目录且为首选候选', async () => {
        const { llm } = capturingLlm({
            candidates: [{ category: 'API接口服务', confidence: 0.72 }],
            freeSuggestion: { primary: '开发技术', subcategory: '云通信', confidence: 0.86 },
        })
        env = makeEnv(llm)
        const dev = await createFolder('开发')
        const comm = await createFolder('云通信', dev.id)

        const r = await suggest('https://www.yunpian.com/', '云片 - 专业的云通信服务商')
        expect(r.source).toBe('llm')
        expect(r.category).toBe('云通信')
        expect(r.folderId).toBe(comm.id)
        expect(r.folderPath).toEqual(['开发', '云通信'])
        expect(r.candidates[0]!.folderId).toBe(comm.id)
        expect(r.candidates[0]!.confidence).toBe(0.86)
    })

    it('primary 无法锚定本地领域 → 不综合，保持原自由建议行为', async () => {
        const { llm } = capturingLlm({
            candidates: [],
            freeSuggestion: { primary: '外星文明', subcategory: '天文观测', confidence: 0.9 },
        })
        env = makeEnv(llm)
        await createFolder('开发')

        const r = await suggest('https://example-alien.com/', '某天文页面')
        expect(r.category).not.toContain('开发/')
        expect(r.newCategorySuggestions).not.toContain('开发/天文观测')
    })

    it('兜底类目子级不综合（「新建其他」是噪音）', async () => {
        const { llm } = capturingLlm({
            candidates: [],
            freeSuggestion: { primary: '开发技术', subcategory: '其他', confidence: 0.9 },
        })
        env = makeEnv(llm)
        await createFolder('开发')

        const r = await suggest('https://example.com/', '某页面')
        expect(r.newCategorySuggestions).not.toContain('开发/其他')
    })
})
