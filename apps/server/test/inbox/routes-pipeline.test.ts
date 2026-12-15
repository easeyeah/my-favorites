/** F1.4 即时归位 / F1.5 收件箱流水线 / F2 捕获与摘要（隐私红线） */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { LlmClient } from '@mf/ai/llm-client'

let env: TestEnv
afterEach(() => env?.cleanup())

async function setupInboxAndAdd(url: string, title: string): Promise<{ bmId: string; inboxId: string }> {
    const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as { id: string }
    const bm = (await (
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url, title, folderId: inbox.id }),
        })
    ).json()) as { id: string }
    return { bmId: bm.id, inboxId: inbox.id }
}

describe('POST /bookmarks/suggest（F1.4 即时归位）', () => {
    it('规则命中返回目录建议', async () => {
        env = makeEnv()
        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/aa/bb', title: 'repo' }),
        })
        const body = (await res.json()) as { category: string; source: string; confidence: number }
        expect(body.category).toBe('开发')
        expect(body.source).toBe('domain_map')
        expect(body.confidence).toBeGreaterThanOrEqual(0.8)
    })

    it('domain_cache 二次命中（<50ms 路径）', async () => {
        env = makeEnv()
        // D153：缓存只在规则落到现有目录时才写入（不再缓存未解析的系统词汇）
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '设计' }),
        })
        await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://figma.com/file', title: 'x' }),
        })
        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://figma.com/another', title: 'y' }),
        })
        const body = (await res.json()) as { source: string; folderId: string | null }
        expect(body.source).toBe('domain_cache')
        expect(body.folderId).toBeTruthy()
    })

    it('D99：规则建议与域名偏好都落到用户目录词汇（编号前缀目录）', async () => {
        env = makeEnv()
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'B 开发' }),
        })
        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            name: string
        }>
        const bDev = folders.find(f => f.name === 'B 开发')!

        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/d99/one', title: 'repo' }),
        })
        const body = (await res.json()) as { category: string; source: string; folderId: string | null }
        expect(body.category).toBe('B 开发')
        expect(body.source).toBe('domain_map')
        expect(body.folderId).toBe(bDev.id)

        // 偏好缓存记的是落点目录名（用户词汇）：二次命中仍指 B 开发
        const res2 = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/d99/two', title: 'repo2' }),
        })
        const body2 = (await res2.json()) as { category: string; source: string; folderId: string | null }
        expect(body2.source).toBe('domain_cache')
        expect(body2.category).toBe('B 开发')
        expect(body2.folderId).toBe(bDev.id)
    })

    it('隐私域名：只存 URL 不外推分类（红线 2）', async () => {
        env = makeEnv()
        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://icbc.bank/login', title: 'bank' }),
        })
        const body = (await res.json()) as { privacy: boolean; category: string }
        expect(body.privacy).toBe(true)
        expect(body.category).toBe('隐私')
    })

    it('D133：规则未命中时不返回随机目录候选', async () => {
        env = makeEnv()
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '随机目录A' }),
        })
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '随机目录B' }),
        })
        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://unknown-site-d133.com/page', title: 'hello world' }),
        })
        const body = (await res.json()) as { source: string; candidates: Array<{ name: string; confidence: number }> }
        expect(body.source).toBe('none')
        expect(body.candidates).toHaveLength(0)
    })

    it('D133：命中目录建议时不补无关0.5候选', async () => {
        env = makeEnv()
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'B 开发' }),
        })
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '随机目录A' }),
        })
        await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '随机目录B' }),
        })

        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://github.com/d133/repo', title: 'repo' }),
        })
        const body = (await res.json()) as {
            category: string
            candidates: Array<{ name: string; confidence: number }>
        }
        expect(body.category).toBe('B 开发')
        expect(body.candidates.some(c => c.name === 'B 开发')).toBe(true)
        expect(body.candidates.some(c => c.confidence === 0.5)).toBe(false)
    })

    it('D133：自动建议可回退 LLM 并映射到现有目录', async () => {
        const mockLlm = {
            chatJson: async () => ({
                candidates: [{ category: '电商', confidence: 0.92 }],
                freeSuggestion: {
                    primary: '电商商业',
                    subcategory: '店铺经营',
                    tags: ['电商平台', '商家服务'],
                    confidence: 0.86,
                },
            }),
        } as unknown as LlmClient
        env = makeEnv(mockLlm)
        const folder = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: '电商' }),
            })
        ).json()) as { id: string; name: string }

        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://www.youzan.com/', title: '有赞 - 做生意' }),
        })
        const body = (await res.json()) as {
            folderId: string | null
            category: string
            candidates: Array<{ folderId: string; name: string }>
            llmCategorySuggestion: { name: string; confidence: number; tags?: string[] } | null
        }
        expect(body.folderId).toBe(folder.id)
        expect(body.category).toBe('电商')
        expect(body.candidates[0]?.name).toBe('电商')
        expect(body.llmCategorySuggestion?.name).toBe('电商商业/店铺经营')
        expect(body.llmCategorySuggestion?.tags).toEqual(['电商平台', '商家服务'])
    })

    it('D133：LLM 无现有目录命中时返回新目录建议', async () => {
        const mockLlm = {
            chatJson: async () => ({
                candidates: [{ category: '电商运营', confidence: 0.88 }],
                freeSuggestion: {
                    primary: '电商商业',
                    subcategory: '运营增长',
                    tags: ['店铺运营', '活动投放'],
                    confidence: 0.84,
                },
            }),
        } as unknown as LlmClient
        env = makeEnv(mockLlm)
        const res = await env.app.request('/api/v1/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://www.youzan.com/', title: '有赞 - 店铺运营' }),
        })
        const body = (await res.json()) as {
            folderId: string | null
            candidates: Array<{ folderId: string; name: string }>
            newCategorySuggestions: string[]
            llmCategorySuggestion: { name: string; confidence: number; tags?: string[] } | null
        }
        expect(body.folderId).toBeNull()
        expect(body.candidates).toHaveLength(0)
        expect(body.newCategorySuggestions[0]).toBe('电商运营')
        expect(body.llmCategorySuggestion?.name).toBe('电商商业/运营增长')
        expect(body.llmCategorySuggestion?.tags).toEqual(['店铺运营', '活动投放'])
    })
})

describe('POST /inbox/process（F1.5 收件箱流水线）', () => {
    it('规则高置信度自动归位并写版本', async () => {
        env = makeEnv()
        const { bmId } = await setupInboxAndAdd('https://gitlab.com/proj', 'proj')
        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkIds: [bmId] }),
        })
        const body = (await res.json()) as {
            moved: Array<{ id: string; source: string }>
            left: unknown[]
            versionId: string | null
        }
        expect(body.moved).toHaveLength(1)
        expect(body.moved[0]?.source).toBe('rule')
        expect(body.versionId).not.toBeNull()

        // D54：/inbox/items 的「最近归位」必须带目标目录名（用户可见「它去哪了」）
        const panel = (await (await env.app.request('/api/v1/inbox/items')).json()) as {
            placed: Array<{ bookmark_id: string; folder_name: string | null; version_id: string | null }>
        }
        const placedRow = panel.placed.find(p => p.bookmark_id === bmId)
        expect(placedRow?.folder_name).toBeTruthy()
        expect(placedRow?.version_id).toBe(body.versionId)
    })

    it('低置信度留在收件箱（永不丢书签）', async () => {
        env = makeEnv(null) // 无 LLM
        const { bmId } = await setupInboxAndAdd('https://unknown-xyz-123.com/page', 'unknown')
        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkIds: [bmId] }),
        })
        const body = (await res.json()) as { moved: unknown[]; left: Array<{ id: string }> }
        expect(body.moved).toHaveLength(0)
        expect(body.left.some(l => l.id === bmId)).toBe(true)
        // 书签仍在收件箱
        const bm = (await (await env.app.request(`/api/v1/bookmarks/${bmId}`)).json()) as { folder_id: string }
        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            is_system_inbox: number
        }>
        const inbox = folders.find(f => f.is_system_inbox === 1)
        expect(bm.folder_id).toBe(inbox?.id)
    })

    it('隐私域名书签留在收件箱不处理', async () => {
        env = makeEnv()
        const { bmId } = await setupInboxAndAdd('https://icbc.bank/portal', 'bank')
        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkIds: [bmId] }),
        })
        const body = (await res.json()) as { left: Array<{ id: string; reason: string }> }
        expect(body.left[0]?.reason).toBe('privacy_domain')
    })

    it('LLM 兜底：规则未命中时批量精修（mock 返回确定性分类）', async () => {
        // mock LLM：返回与 llm-mock 契约一致的 MOCK:: JSON
        const mockLlm = {
            chatJson: async () => ({
                results: [{ index: 0, category: '视频', confidence: 0.9 }],
            }),
        } as unknown as LlmClient
        env = makeEnv(mockLlm)
        const { bmId } = await setupInboxAndAdd('https://unknown-site-2.com/v', 'video page')
        const res = await env.app.request('/api/v1/inbox/process', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkIds: [bmId] }),
        })
        const body = (await res.json()) as { moved: Array<{ id: string; to: string; source: string }> }
        expect(body.moved[0]?.to).toBe('视频')
        expect(body.moved[0]?.source).toBe('llm')
    })
})

describe('内容捕获与摘要（F2.1/F2.3）', () => {
    it('捕获正文 + AI 摘要（sync 模式，mock LLM）', async () => {
        const mockLlm = {
            chatJson: async () => ({
                summary: '这是一个测试页面摘要',
                tags: ['测试', '示例'],
                keywords: ['test'],
            }),
        } as unknown as LlmClient
        env = makeEnv(mockLlm, true)
        const bm = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://example.com/article', title: 'article' }),
            })
        ).json()) as { id: string }

        const res = await env.app.request('/api/v1/content/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                bookmarkId: bm.id,
                l2Text: '这是正文内容'.repeat(20),
                description: '页面描述',
            }),
        })
        const body = (await res.json()) as { summarized: boolean }
        expect(body.summarized).toBe(true)

        const cache = (await (await env.app.request(`/api/v1/content/${bm.id}`)).json()) as {
            l1_summary: string
            l1_tags: string[]
            l2_text: string
        }
        expect(cache.l1_summary).toBe('这是一个测试页面摘要')
        expect(cache.l1_tags).toEqual(['测试', '示例'])
    })

    it('隐私域名正文拒绝入库（红线 2 的架构级执行）', async () => {
        env = makeEnv(null, true)
        const bm = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://alipay.com/pay', title: '支付' }),
            })
        ).json()) as { id: string }
        const res = await env.app.request('/api/v1/content/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkId: bm.id, l2Text: '敏感内容'.repeat(50) }),
        })
        const body = (await res.json()) as { skippedPrivacy: boolean }
        expect(body.skippedPrivacy).toBe(true)
        const cache = (await (await env.app.request(`/api/v1/content/${bm.id}`)).json()) as {
            l2_text: string | null
            fail_reason: string
        }
        expect(cache.l2_text).toBeNull()
        expect(cache.fail_reason).toBe('privacy_privacy_domain') // A1-3 统一策略原因码
    })

    it('正文超长截断到 20KB（成本红线）', async () => {
        env = makeEnv(null)
        const bm = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://example.com/long', title: 'long' }),
            })
        ).json()) as { id: string }
        await env.app.request('/api/v1/content/capture', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkId: bm.id, l2Text: 'a'.repeat(30_000) }),
        })
        const cache = (await (await env.app.request(`/api/v1/content/${bm.id}`)).json()) as { l2_text: string }
        expect(cache.l2_text.length).toBe(20_000)
    })
})
