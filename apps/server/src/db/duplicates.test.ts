import { describe, expect, it } from 'vitest'
import { groupDuplicateBookmarks } from './duplicates'
import type { BookmarkRow } from './store'

function bm(id: string, url: string, title: string): BookmarkRow {
    return { id, url_canonical: url, title } as BookmarkRow
}

describe('groupDuplicateBookmarks', () => {
    it('同域同标题成组，不同标题不成组', () => {
        const groups = groupDuplicateBookmarks([
            bm('a', 'https://example.com/x', '同名'),
            bm('b', 'https://example.com/y', '同名'),
            bm('c', 'https://example.com/z', '异名'),
        ])
        expect(groups).toHaveLength(1)
        expect(groups[0]!.items.map(x => x.id)).toEqual(['a', 'b'])
    })

    it('单条不成组，跨域同名不成组', () => {
        expect(
            groupDuplicateBookmarks([bm('a', 'https://a.com/x', 'T'), bm('b', 'https://b.com/x', 'T')]),
        ).toHaveLength(0)
    })
})
