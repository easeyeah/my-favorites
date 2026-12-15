import { describe, expect, it } from 'vitest'
import { externalSearchUrl, hitFieldLabel, typeLabel } from './ntp-search'

describe('ntp-search helpers', () => {
    it('externalSearchUrl 对库内引擎返回 null，外部才拼 URL', () => {
        const engines = [
            { id: 'bookmarks', url: () => 'bookmarks:x' },
            { id: 'bing', url: (q: string) => `https://www.bing.com/search?q=${q}` },
        ]
        expect(externalSearchUrl('bookmarks', 'foo', engines)).toBeNull()
        expect(externalSearchUrl('bing', 'foo', engines)).toBe('https://www.bing.com/search?q=foo')
    })

    it('类型与命中字段中文标签', () => {
        expect(typeLabel('material')).toBe('资料')
        expect(hitFieldLabel('title_exact')).toBe('标题')
        expect(hitFieldLabel('snapshot')).toBe('快照')
    })
})
