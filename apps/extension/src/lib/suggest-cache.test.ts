/** D133 建议缓存单测：TTL 命中 / 过期重取 / 在途去重 / stale 回退 / 上限淘汰 / 超时中止。
 * 注入缝替身，不触 browser/网络。 */
import { describe, expect, it, vi } from 'vitest'
import {
    createSuggestCache,
    suggestKey,
    SUGGEST_CACHE_MAX,
    SUGGEST_TTL_MS,
    type SuggestCacheStore,
} from './suggest-cache'
import type { SuggestDto } from './api'

function dto(category: string): SuggestDto {
    return {
        category,
        confidence: 0.9,
        source: 'domain_map',
        folderId: 'f1',
        folderPath: [category],
        privacy: false,
        candidates: [],
        newCategorySuggestions: [],
        llmCategorySuggestion: null,
    }
}

function harness(opts?: { now?: () => number; timeoutMs?: number }) {
    let store: SuggestCacheStore = {}
    const request = vi.fn(async (_url: string, _title: string, _signal: AbortSignal) => dto('fresh'))
    const getSuggest = createSuggestCache({
        request,
        load: async () => structuredClone(store),
        save: async next => {
            store = next
        },
        ...opts,
    })
    return {
        getSuggest,
        request,
        seed: (key: string, at: number, data: SuggestDto = dto('stale')) => {
            store[key] = { at, data }
        },
        saved: () => store,
    }
}

describe('suggestKey', () => {
    it('标题 trim + 截 200，URL 原样', () => {
        expect(suggestKey('https://a.com', '  t  ')).toBe('https://a.com\nt')
        expect(suggestKey('https://a.com', 'x'.repeat(300))).toBe(`https://a.com\n${'x'.repeat(200)}`)
    })
})

describe('createSuggestCache（D133）', () => {
    it('TTL 内命中缓存：零请求', async () => {
        const h = harness({ now: () => 1000 })
        h.seed(suggestKey('https://a.com', 't'), 1000 - SUGGEST_TTL_MS + 1)
        const out = await h.getSuggest('https://a.com', 't')
        expect(out.category).toBe('stale')
        expect(h.request).not.toHaveBeenCalled()
    })

    it('过期条目重新请求并回写缓存', async () => {
        const h = harness({ now: () => 1000 })
        const key = suggestKey('https://a.com', 't')
        h.seed(key, 1000 - SUGGEST_TTL_MS - 1)
        const out = await h.getSuggest('https://a.com', 't')
        expect(out.category).toBe('fresh')
        expect(h.request).toHaveBeenCalledTimes(1)
        expect(h.saved()[key]?.data.category).toBe('fresh')
        expect(h.saved()[key]?.at).toBe(1000)
    })

    it('在途去重：并发同 key 只发一次请求', async () => {
        let resolveReq!: (v: SuggestDto) => void
        const h = harness()
        h.request.mockImplementation(
            () =>
                new Promise<SuggestDto>(r => {
                    resolveReq = r
                }),
        )
        const p1 = h.getSuggest('https://a.com', 't')
        const p2 = h.getSuggest('https://a.com', 't')
        // load() 是异步缝：等请求真正发出后再放行
        await vi.waitFor(() => expect(h.request).toHaveBeenCalledTimes(1))
        resolveReq(dto('fresh'))
        const [a, b] = await Promise.all([p1, p2])
        expect(a.category).toBe('fresh')
        expect(b.category).toBe('fresh')
        expect(h.request).toHaveBeenCalledTimes(1)
    })

    it('请求失败有过期缓存 → 回退 stale 不抛错', async () => {
        const h = harness({ now: () => 1000 })
        h.seed(suggestKey('https://a.com', 't'), 0)
        h.request.mockRejectedValue(new Error('network down'))
        const out = await h.getSuggest('https://a.com', 't')
        expect(out.category).toBe('stale')
    })

    it('请求失败无缓存 → 抛错（popup 侧显示失败态）', async () => {
        const h = harness()
        h.request.mockRejectedValue(new Error('network down'))
        await expect(h.getSuggest('https://a.com', 't')).rejects.toThrow('network down')
    })

    it('超过上限按时间淘汰最旧', async () => {
        const h = harness({ now: () => 10_000 })
        for (let i = 0; i < SUGGEST_CACHE_MAX + 4; i++) {
            h.seed(suggestKey(`https://old-${i}.com`, ''), i)
        }
        await h.getSuggest('https://new.com', '')
        const saved = h.saved()
        expect(Object.keys(saved).length).toBe(SUGGEST_CACHE_MAX)
        expect(saved[suggestKey('https://new.com', '')]).toBeTruthy()
        // 125 条保 120：最旧的 5 条被淘汰，第 6 旧保留
        expect(saved[suggestKey('https://old-0.com', '')]).toBeUndefined()
        expect(saved[suggestKey('https://old-4.com', '')]).toBeUndefined()
        expect(saved[suggestKey('https://old-5.com', '')]).toBeTruthy()
    })

    it('超时中止请求：signal.aborted，无缓存时抛错', async () => {
        const h = harness({ timeoutMs: 20 })
        h.request.mockImplementation(
            (_url: string, _title: string, signal: AbortSignal) =>
                new Promise<SuggestDto>((_resolve, reject) => {
                    signal.addEventListener('abort', () => reject(new Error('popup_suggest_timeout')))
                }),
        )
        await expect(h.getSuggest('https://a.com', 't')).rejects.toThrow('popup_suggest_timeout')
    })
})

it('不复用旧空记录，空结果不写入，下次打开立即重试', async () => {
    const h = harness({ now: () => 1000 })
    const key = suggestKey('https://a.com', 't')
    const empty = { ...dto('未分类'), folderId: null, folderPath: [], confidence: 0 }
    h.seed(key, 999, empty)
    h.request.mockResolvedValueOnce(empty)
    await h.getSuggest('https://a.com', 't')
    expect(h.saved()[key]?.at).toBe(999)
    expect((await h.getSuggest('https://a.com', 't')).category).toBe('fresh')
    expect(h.request).toHaveBeenCalledTimes(2)
})
