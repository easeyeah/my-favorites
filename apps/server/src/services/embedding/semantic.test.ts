/**
 * D135 回归：语义服务惰性解析（配置死锁修复）+ mode 如实报告。
 * 此前启动期固定客户端 + env 模型门控：BYOK 分配 embedding 后不重启永不生效；
 * 回退全文仍报 mode:'semantic'。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../../../test/test-env'
import { SemanticService } from './semantic'
import type { LlmClient } from '@mf/ai/llm-client'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

function stubClient(vec: number[], fail = false) {
    const calls: Array<{ text: string; model?: string }> = []
    const client = {
        model: 'byok-embedding-model',
        embeddings: async (text: string, model?: string) => {
            calls.push({ text, model })
            if (fail) throw new Error('embedding endpoint down')
            return vec
        },
    } as unknown as LlmClient
    return { client, calls }
}

describe('D135：SemanticService 惰性解析与 mode 如实', () => {
    it('resolver 由 null 翻转为客户端无需重建服务（BYOK 分配即生效）', async () => {
        env = makeEnv()
        let current: LlmClient | null = null
        const semantic = new SemanticService(env.store, () => current)
        expect(semantic.available()).toBe(false)

        const folder = env.store.createFolder('语义', null)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/rust',
            urlCanonical: 'https://example.com/rust',
            title: 'Rust 仓库',
        })
        // 无客户端：回退全文且 mode 如实
        const fallback = await semantic.search('rust')
        expect(fallback.mode).toBe('fulltext')

        const { client, calls } = stubClient([1, 0])
        current = client
        expect(semantic.available()).toBe(true)
        await semantic.embedBookmark(bm.id)
        const hit = await semantic.search('rust')
        expect(hit.mode).toBe('semantic')
        expect(hit.items.some(b => b.id === bm.id)).toBe(true)
        // 模型随客户端配置（不再单独依赖 LLM_EMBEDDING_MODEL env）
        expect(calls.every(c => c.model === 'byok-embedding-model')).toBe(true)
    })

    it('embedding 调用失败 → 回退全文且 mode 不冒充 semantic', async () => {
        env = makeEnv()
        const { client } = stubClient([1, 0], true)
        const semantic = new SemanticService(env.store, () => client)
        expect(semantic.available()).toBe(true)
        const out = await semantic.search('anything')
        expect(out.mode).toBe('fulltext')
    })
})
