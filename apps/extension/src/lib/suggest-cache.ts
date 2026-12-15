/** popup 自动分类建议缓存（D133）：background 统一请求 + 本地记忆。
 * TTL 10 分钟、上限 120 条（按时间淘汰最旧）、在途去重、请求 12s 超时；
 * 超时/失败优先回退过期缓存（stale），避免 popup 长时间卡在「识别中」。
 * request/load/save 注入缝：单测不触 browser/网络（契约锁仍读 background.ts 的 '/bookmarks/suggest'）。 */
import type { SuggestDto } from './api'

export const SUGGEST_CACHE_KEY = 'mfSuggestCacheV1'
export const SUGGEST_TTL_MS = 10 * 60 * 1000
export const SUGGEST_CACHE_MAX = 120
export const SUGGEST_REQUEST_TIMEOUT_MS = 12_000

export interface SuggestCacheEntry {
    at: number
    data: SuggestDto
}
export type SuggestCacheStore = Record<string, SuggestCacheEntry>

export interface SuggestCacheDeps {
    request: (url: string, title: string, signal: AbortSignal) => Promise<SuggestDto>
    load: () => Promise<SuggestCacheStore>
    save: (cache: SuggestCacheStore) => Promise<void>
    now?: () => number
    timeoutMs?: number
}

export function suggestKey(url: string, title: string): string {
    return `${url}\n${title.trim().slice(0, 200)}`
}

// 空结果（含旧版本已存的空记录）不参与命中或失败回退。
function usable(data: SuggestDto) {
    return Boolean(data.folderId || data.candidates?.length || data.newCategorySuggestions?.length || data.llmCategorySuggestion)
}

export function createSuggestCache(deps: SuggestCacheDeps): (url: string, title: string) => Promise<SuggestDto> {
    const now = deps.now ?? Date.now
    const timeoutMs = deps.timeoutMs ?? SUGGEST_REQUEST_TIMEOUT_MS
    const inFlight = new Map<string, Promise<SuggestDto>>()

    return async function getSuggest(url: string, title: string): Promise<SuggestDto> {
        const key = suggestKey(url, title)
        const cache = await deps.load()
        const entry = cache[key]
        const hit = entry && usable(entry.data) ? entry : undefined
        const stale = hit?.data
        if (hit && now() - hit.at <= SUGGEST_TTL_MS) return hit.data

        const pending = inFlight.get(key)
        if (pending) return pending

        const task = (async () => {
            const controller = new AbortController()
            const timeout = setTimeout(() => controller.abort('popup_suggest_timeout'), timeoutMs)
            try {
                const data = await deps.request(url, title, controller.signal)
                if (!usable(data)) return data
                const next = await deps.load()
                next[key] = { at: now(), data }
                const keys = Object.keys(next).sort((a, b) => (next[b]?.at ?? 0) - (next[a]?.at ?? 0))
                for (const staleKey of keys.slice(SUGGEST_CACHE_MAX)) delete next[staleKey]
                await deps.save(next)
                return data
            } catch (err) {
                if (stale) return stale
                throw err
            } finally {
                clearTimeout(timeout)
            }
        })()
        inFlight.set(key, task)
        try {
            return await task
        } finally {
            inFlight.delete(key)
        }
    }
}
