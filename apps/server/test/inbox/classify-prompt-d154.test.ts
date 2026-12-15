/**
 * D154 分类提示词通用原则：popup 建议与收纳盒 LLM 归位共用同一判断口径 + 用户整理偏好。
 *
 * 缘起：juejin.cn（开发者社区）被归「阅读」——按内容呈现形式（文章流）而不是站点主体用途判断。
 * 规则表负责已知域名；陌生站点的同一语义必须由提示词统一承载（D102②），避免各入口各写一份。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { LlmClient } from '@mf/ai/llm-client'
import { CLASSIFY_PRINCIPLE } from '../../src/services/pipeline/classify-prompt'

let env: TestEnv
afterEach(() => env?.cleanup())

const jsonHeaders = { 'content-type': 'application/json' }
const USER_RULE = 'AI 相关内容一律归 AI 目录'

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

describe('D154 分类提示词原则', () => {
    it('popup 建议的 LLM 回退 prompt 含通用归类原则与用户整理偏好', async () => {
        const { llm, captured } = capturingLlm({ candidates: [], freeSuggestion: { primary: '开发技术', confidence: 0.7 } })
        env = makeEnv(llm)
        env.store.setOrganizeRules([USER_RULE])

        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ url: 'https://example.com/', title: '某个陌生站点' }),
        })
        expect(res.status).toBe(200)
        expect(captured).toHaveLength(1)
        const system = captured[0]!.messages[0]!.content
        expect(system).toContain(CLASSIFY_PRINCIPLE)
        expect(system).toContain(USER_RULE)
    })

    it('收纳盒 LLM 归位 prompt 使用同一原则与用户整理偏好', async () => {
        const { llm, captured } = capturingLlm({
            results: [{ index: 0, category: '未分类', confidence: 0.2 }],
        })
        env = makeEnv(llm)
        env.store.setOrganizeRules([USER_RULE])

        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({ url: 'https://example.com/post/1', title: '某个陌生站点', folderId: inbox.id }),
        })
        const processed = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: jsonHeaders,
            body: JSON.stringify({}),
        })
        expect(processed.status).toBe(200)
        expect(captured).toHaveLength(1)
        const system = captured[0]!.messages[0]!.content
        expect(system).toContain(CLASSIFY_PRINCIPLE)
        expect(system).toContain(USER_RULE)
    })
})
