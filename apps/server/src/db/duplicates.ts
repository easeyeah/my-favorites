import { canonicalizeUrl } from '@mf/shared'
import type { BookmarkRow } from './store'

/**
 * 查重分组纯函数：同域同名分组（调用方负责过滤私密/归档/已物化）。
 * D104：无任何扫描窗口——报告与合并执行共用本口径。
 */
export function groupDuplicateBookmarks(all: BookmarkRow[]): Array<{ key: string; items: BookmarkRow[] }> {
    const groups = new Map<string, BookmarkRow[]>()
    for (const bm of all) {
        const parsed = canonicalizeUrl(bm.url_canonical)
        const key = `${parsed?.registrableDomain ?? bm.url_canonical}\n${bm.title}`
        const arr = groups.get(key) ?? []
        arr.push(bm)
        groups.set(key, arr)
    }
    return [...groups.entries()].filter(([, v]) => v.length > 1).map(([key, items]) => ({ key, items }))
}
