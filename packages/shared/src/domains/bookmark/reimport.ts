/** D151：浏览器重新导入协议。暂存不动正式库，完整上传后才备份并事务替换。 */
export type BrowserReimportScope = 'all' | 'bar' | 'other'
export type BrowserReimportState = 'uploading' | 'committing' | 'completed' | 'cancelled' | 'failed' | 'expired'

/** 与增量导入同一 100 条涓流口径，避免大树单请求占用连接和内存。 */
export const BROWSER_REIMPORT_BATCH_SIZE = 100
/** 失联暂存不长期占住账号写入槽；上传成功续租，轮询不续租。 */
export const BROWSER_REIMPORT_IDLE_MS = 30 * 60_000

export interface BrowserReimportCounts {
    bookmarks: number
    folders: number
    materials: number
    privateBookmarks: number
}

export interface BrowserReimportItem {
    url: string
    title: string
    folderPath: string[]
    /** D152：可选以兼容旧暂存/调用；可靠来源链逐级对应 folderPath，不含平台根 ID。 */
    root?: 'bar' | 'other'
    browserFolderIds?: string[]
    addedAt?: string
    browserId?: string
}

export interface BrowserReimportReport {
    imported: number
    skippedDuplicate: number
    skippedInvalid: number
    folders: number
    privateRestored: number
}

export interface BrowserReimportTask {
    id: string
    clientKey: string
    deviceId: string
    scope: BrowserReimportScope
    state: BrowserReimportState
    total: number
    received: number
    before: BrowserReimportCounts
    createdAt: string
    updatedAt: string
    expiresAt: string
    backup: { filename: string; createdAt: string } | null
    report: BrowserReimportReport | null
    error: { code: string; hint: string } | null
}

export interface BrowserReimportPreflight {
    accountId: string
    counts: BrowserReimportCounts
    revision: string
    activeTask: BrowserReimportTask | null
}
