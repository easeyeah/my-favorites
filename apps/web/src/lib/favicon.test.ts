import { afterEach, describe, expect, it, vi } from 'vitest'
import {
    peekCachedSiteIcon,
    rememberSiteIcon,
    resetSiteIconCachesForTests,
    resolveSiteIcon,
} from './favicon'

vi.mock('./api', () => ({
    loadConfig: () => ({ serverUrl: 'http://127.0.0.1:3000', token: 't' }),
    apiCall: vi.fn(async () => ({ favicon_url: 'data:image/png;base64,AAA' })),
}))

import { apiCall } from './api'

afterEach(() => {
    resetSiteIconCachesForTests()
    vi.mocked(apiCall).mockClear()
})

describe('favicon 本机 host 缓存', () => {
    it('remember 后同 host peek 同步命中', () => {
        rememberSiteIcon('https://Example.COM/path', 'data:image/png;base64,BBB')
        expect(peekCachedSiteIcon('https://example.com/other')).toBe('data:image/png;base64,BBB')
    })

    it('API 成功后写入本机；清空内存后仍能从 durable 秒开', async () => {
        const first = await resolveSiteIcon('https://icons.example/a')
        expect(first).toBe('data:image/png;base64,AAA')
        expect(apiCall).toHaveBeenCalled()
        expect(peekCachedSiteIcon('https://icons.example/b')).toBe('data:image/png;base64,AAA')

        // 模拟刷新：清内存 Map，保留 localStorage
        const raw = localStorage.getItem('mfFaviconHostCache.v1')
        resetSiteIconCachesForTests()
        if (raw) localStorage.setItem('mfFaviconHostCache.v1', raw)

        expect(peekCachedSiteIcon('https://icons.example/z')).toBe('data:image/png;base64,AAA')
        vi.mocked(apiCall).mockClear()
        const second = await resolveSiteIcon('https://icons.example/z')
        expect(second).toBe('data:image/png;base64,AAA')
    })
})
