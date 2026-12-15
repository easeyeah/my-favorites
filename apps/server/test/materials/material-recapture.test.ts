/**
 * D168 资料重新提取（POST /materials/:id/recapture）集成测试：
 *  - 已转资料的书签（materialized_at）走 crawlOne allowMaterialized 通道重抓正文——
 *    存量旧提取（pre-D166 无链接）靠此补齐下载地址等 href；
 *  - 重抓成功 → 旧 l2_clean_text（AI 提纯版）同语句作废（store.upsertCache CASE），
 *    下一面查看自动重提纯；正文未变（相同文本）不作废，防重复捕获白烧提纯调用；
 *  - 失败可解释（D102⑤）：私密/隐私域、抓取失败均带人话 hint；
 *  - store 级契约锁：仅 l1 更新（l2Text 缺省）不触碰提纯版。
 * 网络一律注入 crawlFetcher 替身（不放宽隐私判定——私密仍拒）。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv

const OLD_TEXT = '这是旧提取的正文，没有任何下载链接。'.repeat(6)
const NEW_HTML = `<html><head><title>40篇短文搞定高考3500单词</title></head><body>
<p>你要悄悄努力，搞定高考3500词！</p>
<p>🔗 下载地址 <a href="https://pan.quark.cn/s/cac60a0f3ea5">夸克</a>
<a href="https://pan.baidu.com/s/11HiyiCNVvDiPZ6cl4YrURA?pwd=zapu">百度</a> 提取码: zapu</p>
</body></html>`

async function seedMaterial(input: {
    title: string
    url: string
    isPrivate?: boolean
    text?: string
}): Promise<{ id: string; materialId: string }> {
    const res = (await json(
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                title: input.title,
                url: input.url,
                folderId: env.store.ensurePath(['重提取样本']).id,
            }),
        }),
    )) as { id: string }
    if (input.text) {
        await json(
            await env.app.request('/api/v1/content/capture', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ bookmarkId: res.id, l2Text: input.text }),
            }),
        )
    }
    if (input.isPrivate) env.store.updateBookmark(res.id, { is_private: 1 })
    const mat = env.store.upsertMaterial({ bookmarkId: res.id, type: 'article', signals: [], meta: {} })
    return { id: res.id, materialId: mat.id }
}

const cleanOf = (bookmarkId: string): string | null => {
    const row = env.store.getCache(bookmarkId) as { l2_clean_text?: string | null } | undefined
    return row?.l2_clean_text ?? null
}

beforeAll(async () => {
    env = makeEnv(null, true, {
        crawlFetcher: async url => {
            if (String(url).includes('broken.example.com')) {
                return { ok: false, status: 503, readBody: async () => Buffer.from(''), dispose: () => undefined }
            }
            return {
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(NEW_HTML, 'utf8'),
                dispose: () => undefined,
            }
        },
    })
    await seedMaterial({ title: '旧提取资料', url: 'https://resource.example.com/8523.html', text: OLD_TEXT })
    await seedMaterial({ title: '私密资料', url: 'https://private.example.com/x', isPrivate: true, text: '私密全文。' })
    await seedMaterial({ title: '死链资料', url: 'https://broken.example.com/a', text: '旧正文。' })
})

afterAll(() => {
    env.cleanup()
})

describe('D168 重新提取正文', () => {
    it('已转资料的书签重抓成功：正文更新为含链接的新提取，旧提纯版同语句作废', async () => {
        const { materialId } = await (async () => {
            const list = (await json(await env.app.request('/api/v1/materials'))) as {
                items: { id: string; url_raw: string }[]
            }
            const item = list.items.find(i => i.url_raw === 'https://resource.example.com/8523.html')
            return { materialId: item!.id }
        })()
        // 预置旧提纯版（等价 D162 清洗产物——属于旧正文）
        const detail = (await json(await env.app.request(`/api/v1/materials/${materialId}`))) as { bookmark_id: string }
        env.store.setContentCleanText(detail.bookmark_id, '## 旧提纯版\n\n没有任何链接。')
        expect(cleanOf(detail.bookmark_id)).toContain('旧提纯版')

        const res = await env.app.request(`/api/v1/materials/${materialId}/recapture`, { method: 'POST' })
        expect(res.status).toBe(200)
        const body = (await json(res)) as { ok: boolean; textLength: number }
        expect(body.ok).toBe(true)
        expect(body.textLength).toBeGreaterThan(0)

        const cache = env.store.getCache(detail.bookmark_id) as { l2_text?: string; l2_clean_text?: string | null; fetched_via?: string }
        // D166 提取层链接保留：新正文带 md 链接
        expect(cache.l2_text).toContain('[夸克](https://pan.quark.cn/s/cac60a0f3ea5)')
        expect(cache.l2_text).toContain('提取码: zapu')
        // D168 核心契约：旧提纯版随正文替换作废（下一面查看自动重提纯）
        expect(cleanOf(detail.bookmark_id)).toBeNull()
        expect(cache.fetched_via).toBe('server_recapture')
    })

    it('正文未变（相同文本）不作废提纯版；仅 l1 更新也不触碰提纯版', () => {
        // store 级契约锁：upsertCache 的 CASE 守卫
        const bm = env.store.listBookmarks().find(b => b.url_raw === 'https://resource.example.com/8523.html')!
        env.store.setContentCleanText(bm.id, '## 提纯 v1')
        env.store.upsertCache({ bookmarkId: bm.id, l2Text: '完全相同的内容。', fetchedVia: 'extension_capture' })
        env.store.setContentCleanText(bm.id, '## 提纯 v1')
        env.store.upsertCache({ bookmarkId: bm.id, l2Text: '完全相同的内容。', fetchedVia: 'extension_capture' })
        expect(cleanOf(bm.id)).toBe('## 提纯 v1') // 相同文本 → 提纯保留
        env.store.upsertCache({ bookmarkId: bm.id, l1Summary: '只有摘要更新。', fetchedVia: 'backfill' })
        expect(cleanOf(bm.id)).toBe('## 提纯 v1') // 仅 l1 → 提纯不动
        env.store.upsertCache({ bookmarkId: bm.id, l2Text: '内容变了，出现新链接 https://pan.example.com/x', fetchedVia: 'server_recapture' })
        expect(cleanOf(bm.id)).toBeNull() // 正文变化 → 提纯作废
        expect(env.store.getCache(bm.id)?.l2_text).toContain('https://pan.example.com/x')
    })

    it('私密资料拒绝服务端抓取（永不抓取红线），失败带人话 hint', async () => {
        const list = (await json(await env.app.request('/api/v1/materials', { headers: { 'x-mf-private': '1' } }))) as {
            items: { id: string; url_raw: string }[]
        }
        const item = list.items.find(i => i.url_raw === 'https://private.example.com/x')
        const res = await env.app.request(`/api/v1/materials/${item!.id}/recapture`, {
            method: 'POST',
            headers: { 'x-mf-private': '1' },
        })
        expect(res.status).toBe(400)
        const body = (await json(res)) as { error: string; hint: string }
        expect(body.error).toBe('privacy')
        expect(body.hint).toContain('隐私域名或私密书签')
    })

    it('抓取失败如实回 400 并带原因（不静默成功）', async () => {
        const list = (await json(await env.app.request('/api/v1/materials'))) as { items: { id: string; url_raw: string }[] }
        const item = list.items.find(i => i.url_raw === 'https://broken.example.com/a')
        const res = await env.app.request(`/api/v1/materials/${item!.id}/recapture`, { method: 'POST' })
        expect(res.status).toBe(400)
        const body = (await json(res)) as { error: string; hint: string }
        expect(body.error).toBe('crawl_failed')
        expect(body.hint).toContain('HTTP 503')
    })

    it('资料不存在 → 404', async () => {
        const res = await env.app.request('/api/v1/materials/00000000-0000-4000-8000-000000000000/recapture', { method: 'POST' })
        expect(res.status).toBe(404)
    })
})
