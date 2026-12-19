// 仅允许这一组本机管理动作。login 是独立的单次标签授权，不是设备命令。
export const BROWSER_ACTIONS = [
    'status',
    'logout',
    'enable',
    'disable',
    'sync',
    'confirm',
    'restore',
    'bar',
    'other',
    'repair',
    'retry',
    'missing',
    'replace',
    'import-preview',
    'import-start',
    'import-status',
    'onboarding-done',
] as const

export type BrowserAction = (typeof BROWSER_ACTIONS)[number]
export function isBrowserAction(value: unknown): value is BrowserAction {
    return typeof value === 'string' && (BROWSER_ACTIONS as readonly string[]).includes(value)
}
export interface BrowserStatus {
    version: string
    username: string
    on: boolean
    paused: boolean
    ready: boolean
    parent: string
    pending: number
    lastError?: string
    info?: {
        state?: 'ok' | 'retrying' | 'pending_confirm' | 'error'
        ok?: boolean
        stats?: Partial<
            Record<'pulledApplied' | 'pushedOk' | 'createdInBrowser' | 'deletedBrowser' | 'deletedLibrary', number>
        >
        alignMs?: number
        at?: number
        error?: string
        pendingDeleteCount?: number
        deleteGuard?: { count: number }
        retryCount?: number
        outboxCount?: number
        conflicts?: number
        rejectedCount?: number
    }
}
export interface FirstImportPreview {
    count: number
}
export interface FirstImportStatus {
    phase: 'idle' | 'reading' | 'uploading' | 'organizing' | 'done' | 'error'
    total: number
    imported: number
    skipped: number
    invalid: number
    batch: number
    batches: number
    applied?: number
    error?: string
    organizeError?: string
}
