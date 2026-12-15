/**
 * G（管理台信息一致性）：演示后端计数口径 parity 网。
 * 复现线索 41/38 的根源 = mock 目录树计数不随 X-MF-Private（列表排私密、树含私密，同屏两个口径）；
 * 同批修的还有列表 folderId 子树/直属口径（真实服务端是直属）。这里把「树求和 = 列表全量」
 * 与「folderId = 直属」锁成回归，防止演示态再长出第二套口径。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { db, seed, type DemoBookmark } from './db'
import { folderTree } from './helpers'
import { handleBookmarks } from './handlers/bookmarks'

beforeEach(() => {
    Object.assign(db, seed())
})

const ctx = (query: Record<string, string> = {}, headers: Record<string, string> = {}) => ({
    query: new URLSearchParams(query),
    headers,
    body: undefined,
})

/** 与 library.tsx「全部书签」同一求和：根级目录（含收纳盒）totalCount 相加——子树聚合不含孙级重复计 */
const treeSum = (tree: ReturnType<typeof folderTree>): number =>
    tree.filter(f => !f.is_system_inbox && f.parent_id === null).reduce((s, f) => s + f.totalCount, 0) +
    tree.filter(f => f.is_system_inbox).reduce((s, f) => s + f.totalCount, 0)

describe('mock 计数口径 parity（G）', () => {
    it('树计数随 X-MF-Private：隐藏私密时「全部书签」求和 = 列表全量 total', () => {
        const hidden = folderTree(true)
        const shown = folderTree(false)
        const listHidden = handleBookmarks('GET', '/bookmarks/page', [], ctx({ limit: '1' }), '/bookmarks/page') as {
            total: number
        }
        const listShown = handleBookmarks(
            'GET',
            '/bookmarks/page',
            [],
            ctx({ limit: '1' }, { 'x-mf-private': '1' }),
            '/bookmarks/page',
        ) as { total: number }

        expect(treeSum(hidden)).toBe(listHidden.total)
        expect(treeSum(shown)).toBe(listShown.total)
        // 种子有私密书签：开关带来的差值在树与列表两侧一致（不硬编码 38/41 这类具体数值）
        expect(treeSum(shown) - treeSum(hidden)).toBe(listShown.total - listHidden.total)
        expect(treeSum(shown)).toBeGreaterThan(treeSum(hidden))
    })

    it('列表 folderId = 直属书签；树行 totalCount = 子树聚合（范围差异由 UI 显式标注）', () => {
        const DEV = 'f-dev'
        const page = handleBookmarks(
            'GET',
            '/bookmarks/page',
            [],
            ctx({ folderId: DEV, limit: '100' }),
            '/bookmarks/page',
        ) as { total: number; items: Array<{ folder_id: string }> }
        const direct = db.bookmarks.filter(
            b =>
                b.folder_id === DEV &&
                b.is_private !== 1 &&
                !(b as DemoBookmark).materialized,
        )
        expect(page.total).toBe(direct.length)
        expect(page.items.every(b => b.folder_id === DEV)).toBe(true)

        const dev = folderTree(true).find(f => f.id === DEV)!
        expect(dev.totalCount).toBeGreaterThan(page.total) // 子树聚合大于直属：两个范围真实存在
        expect(dev.totalCount).toBeGreaterThan(dev.directCount)
    })
})
