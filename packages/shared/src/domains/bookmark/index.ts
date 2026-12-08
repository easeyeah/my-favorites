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

export const VIRTUAL_BOOKMARK_ROOT_TITLES: ReadonlySet<string> = new Set([
    '',
    '书签栏',
    '收藏夹栏',
    '收藏夹',
    '链接',
    '其他书签',
    '其他收藏夹',
    'Bookmarks Bar',
    'Favorites Bar',
    'Favorites',
    'Links',
    'Other bookmarks',
    'Other favorites',
])

export function isVirtualBookmarkRootTitle(title: string | undefined, depth: number): boolean {
    return depth === 0 && VIRTUAL_BOOKMARK_ROOT_TITLES.has((title ?? '').trim())
}

export function normalizeFolderPath(path: string[], limits: { maxDepth?: number; maxName?: number } = {}): string[] {
    const maxDepth = limits.maxDepth ?? 16
    const maxName = limits.maxName ?? 256
    let i = 0
    while (i < path.length && VIRTUAL_BOOKMARK_ROOT_TITLES.has((path[i] ?? '').trim())) i++
    return path
        .slice(i)
        .slice(0, maxDepth)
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
    addedAt: z.string().datetime().optional(),
    browserId: z.string().min(1).max(64).optional(),
})

export const ingestRequest = z.object({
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
