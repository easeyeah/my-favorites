import { z } from 'zod'

export type BookmarkStatus = 'normal' | 'dead' | 'suspect' | 'archived'

export type FetchVia = 'extension_capture' | 'server_crawl'

export interface Folder {
    id: string
    parentId: string | null
    name: string
    sort: number
    source: 'imported' | 'ai_created' | 'user'
    isSystemInbox: boolean
}

export const INBOX_FOLDER_TITLE = '📥 收纳盒'

/**
 * D233：Chromium 永久节点。0=总根，1=书签栏，2=其他书签，3=移动书签。
 * 这些 id 永远不是用户目录，不得入库、不得绑定 folder_identity。
 */
export const BROWSER_PERMANENT_FOLDER_IDS: ReadonlySet<string> = new Set(['0', '1', '2', '3'])

export function isBrowserPermanentFolderId(id: string | undefined): boolean {
    return id !== undefined && BROWSER_PERMANENT_FOLDER_IDS.has(id)
}

/**
 * D145 导入范围：第一层书签容器树别分类。bar = 收藏夹栏/书签栏（含旧「链接」与
 * Edge「收藏夹」），other = 其他收藏夹/移动收藏夹容器。Chromium 标准根 id（1/2/3）优先，
 * 标题本地化变体兜底；无法归类返回 null（仅「全部」范围包含）。
 * 只对第一层容器生效——深层同名目录是否虚拟根仍由 isVirtualBookmarkRootTitle（D55）判定。
 */
export type BookmarkRootScope = 'bar' | 'other'

const BAR_ROOT_TITLES: ReadonlySet<string> = new Set([
    '书签栏',
    '收藏夹栏',
    '收藏夹',
    '书签工具栏',
    '链接',
    'Bookmarks Bar',
    'Bookmarks Toolbar',
    'Bookmarks',
    'Favorites Bar',
    'Favorites',
    'Links',
])
const OTHER_ROOT_TITLES: ReadonlySet<string> = new Set([
    '其他书签',
    '其他收藏夹',
    '移动书签',
    '手机书签',
    '移动收藏夹',
    'Other bookmarks',
    'Other favorites',
    'Mobile Bookmarks',
    'Mobile bookmarks',
    'Mobile favorites',
])

/** D55/D233：第一层永久根标题。由 bar/other 清单派生，禁止各入口再维护一份残表。 */
export const VIRTUAL_BOOKMARK_ROOT_TITLES: ReadonlySet<string> = new Set([
    '',
    ...BAR_ROOT_TITLES,
    ...OTHER_ROOT_TITLES,
])

/**
 * 英文虚拟根标题大小写因浏览器而异（Edge 实测「Favorites bar」，集合里是「Favorites Bar」）。
 * 中文标题大小写无关；统一用大小写不敏感匹配，避免把标准根当成普通目录同步出去。
 */
function titleMatchesRootSet(title: string, set: ReadonlySet<string>): boolean {
    if (set.has(title)) return true
    const needle = title.toLowerCase()
    for (const item of set) {
        if (item.toLowerCase() === needle) return true
    }
    return false
}

export function classifyBookmarkRoot(node: { id?: string; title?: string }): BookmarkRootScope | null {
    if (node.id === '1') return 'bar' // Chromium 标准根：1=收藏夹栏 2=其他 3=移动
    if (node.id === '2' || node.id === '3') return 'other'
    const title = (node.title ?? '').trim()
    if (titleMatchesRootSet(title, BAR_ROOT_TITLES)) return 'bar'
    if (titleMatchesRootSet(title, OTHER_ROOT_TITLES)) return 'other'
    return null
}

/** 库内根级目录名是否撞上浏览器永久根标题。深层同名仍合法。 */
export function isVirtualLibraryFolderName(name: string | undefined): boolean {
    const title = (name ?? '').trim()
    return title.length > 0 && titleMatchesRootSet(title, VIRTUAL_BOOKMARK_ROOT_TITLES)
}

/** 剥掉路径开头连续的永久根标题，返回剥掉的层数，供身份 ID 链同步截断。 */
export function stripVirtualRootPrefix(path: readonly string[]): { path: string[]; dropped: number } {
    let dropped = 0
    while (dropped < path.length && titleMatchesRootSet((path[dropped] ?? '').trim(), VIRTUAL_BOOKMARK_ROOT_TITLES)) {
        dropped++
    }
    return { path: path.slice(dropped), dropped }
}

/**
 * Netscape/ingest 条目按范围过滤：folderPath[0] = 剥虚拟根之前的第一层容器名。
 * 无容器条目（裸链接）只在 all 范围保留——收窄范围时无法证明归属，宁缺毋滥。
 */
export function filterItemsByRootScope<T extends { folderPath: string[] }>(
    items: readonly T[],
    scope: 'all' | BookmarkRootScope,
): T[] {
    if (scope === 'all') return [...items]
    return items.filter(it => {
        const first = it.folderPath[0]
        return first !== undefined && classifyBookmarkRoot({ title: first }) === scope
    })
}

export function isVirtualBookmarkRootTitle(title: string | undefined, depth: number): boolean {
    return depth === 0 && titleMatchesRootSet((title ?? '').trim(), VIRTUAL_BOOKMARK_ROOT_TITLES)
}

export function normalizeFolderPath(path: string[], limits: { maxDepth?: number; maxName?: number } = {}): string[] {
    const maxDepth = limits.maxDepth ?? 16
    const maxName = limits.maxName ?? 256
    return stripVirtualRootPrefix(path)
        .path.slice(0, maxDepth)
        .map(name => name.trim().slice(0, maxName))
        .filter(name => name.length > 0)
}

export interface Bookmark {
    id: string
    folderId: string
    urlRaw: string
    urlCanonical: string
    title: string
    description: string | null
    status: BookmarkStatus
    faviconUrl: string | null
    coverUrl: string | null
    addedAt: string
    lastCheckedAt: string | null
    pinned: boolean
}

export interface ContentCache {
    bookmarkId: string
    l1Summary: string | null
    l1Tags: string[]
    keywords: string[]
    l2Text: string | null
    lang: string | null
    fetchedVia: FetchVia
    fetchedAt: string
    failReason: string | null
}

export type OrganizeAction =
    | { type: 'move'; bookmarkId: string; fromFolderId: string; toFolderId: string }
    | { type: 'rename'; bookmarkId: string; from: string; to: string }
    | { type: 'merge'; fromBookmarkIds: string[]; intoBookmarkId: string }
    | { type: 'createFolder'; folderId: string; parentId: string | null; name: string }
    | { type: 'markPrivate'; bookmarkId: string; fromPrivate: 0 | 1; fromFolderId: string; toFolderId: string | null }

export interface OrganizeVersion {
    id: string
    actions: OrganizeAction[]
    createdAt: string
    reverted: boolean
}

export const bookmarkIngestItem = z.object({
    url: z.string().min(1),
    title: z.string().min(1).max(512),
    folderPath: z.array(z.string().max(256)).max(16).default([]),
    // D152：只含 folderPath 对应的真实目录，平台根 1/2/3 不进入此链。
    root: z.enum(['bar', 'other']).optional(),
    browserFolderIds: z.array(z.string().min(1).max(64)).max(16).optional(),
    addedAt: z.string().datetime().optional(),
    browserId: z.string().min(1).max(64).optional(),
}).superRefine((item, ctx) => {
    if (item.browserFolderIds === undefined) return // 旧调用/文件导入不伪造来源身份。
    if (item.browserFolderIds.length !== item.folderPath.length) {
        ctx.addIssue({ code: 'custom', path: ['browserFolderIds'], message: 'browserFolderIds must align with folderPath' })
    }
    if (item.root === undefined) {
        ctx.addIssue({ code: 'custom', path: ['root'], message: 'root is required with browserFolderIds' })
    }
})

export const ingestRequest = z.object({
    importContext: z.object({
        id: z.string().uuid(), source: z.enum(['tree','file']), last: z.boolean(),
        imported: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), invalid: z.number().int().nonnegative(),
    }).strict().optional(),
    items: z.array(bookmarkIngestItem).min(1).max(2000),
    idempotencyKey: z.string().min(8).max(128),
    deviceId: z.string().min(8).max(64).optional(),
})

export type IngestRequest = z.infer<typeof ingestRequest>

export const captureRequest = z.object({
    bookmarkId: z.string().min(1),
    l2Text: z.string().max(40_000).optional(),
    description: z.string().max(2_000).optional(),
    faviconDataUrl: z.string().max(100_000).optional(),
    ogImage: z.string().url().max(2_048).optional(),
})

export type CaptureRequest = z.infer<typeof captureRequest>
