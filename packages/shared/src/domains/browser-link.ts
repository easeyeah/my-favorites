import type { BrowserReimportCounts, BrowserReimportScope, BrowserReimportTask } from './bookmark/reimport'

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** 本机回环地址统一成 127.0.0.1，避免 localhost 与 127.0.0.1 被当成两个站点。 */
export function canonicalServiceOrigin(input: string): string {
    const raw = input.trim()
    if (!raw) return raw
    try {
        const url = new URL(raw.includes('://') ? raw : `http://${raw}`)
        if (LOOPBACK_HOSTS.has(url.hostname)) url.hostname = '127.0.0.1'
        return url.origin
    } catch {
        return raw.replace(/\/$/, '')
    }
}

export function sameServiceOrigin(a: string, b: string): boolean {
    return canonicalServiceOrigin(a) === canonicalServiceOrigin(b)
}

export function tokenForServiceOrigin(
    tokens: Record<string, string> | undefined,
    origin: string,
): string {
    if (!tokens) return ''
    if (tokens[origin]) return tokens[origin]
    const canonical = canonicalServiceOrigin(origin)
    if (tokens[canonical]) return tokens[canonical]
    for (const [key, value] of Object.entries(tokens)) {
        if (value && sameServiceOrigin(key, origin)) return value
    }
    return ''
}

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
    'missing-preview',
    'missing-start',
    'missing-status',
    'missing-cancel',
    'reimport-preview',
    'reimport-start',
    'reimport-status',
    'reimport-cancel',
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

export type BrowserImportScope = BrowserReimportScope

export interface BrowserImportPayload {
    scope?: BrowserImportScope
    revision?: string
}

/** 管理台补入对话框只看条数和进度，书签树留在插件内。 */
export interface BrowserMissingStatus {
    account: string
    scope: BrowserImportScope
    phase: 'idle' | 'reading' | 'ready' | 'uploading' | 'done' | 'stopped' | 'error'
    sourceCount: number | null
    imported: number
    skipped: number
    invalid: number
    batch: number
    batches: number
    message: string
    error: boolean
}

/** 管理台重导对话框只看预检数量与任务状态，书签树留在插件内。 */
export interface BrowserReimportUiStatus {
    account: string
    scope: BrowserImportScope
    sourceCount: number | null
    preview: boolean
    counts: BrowserReimportCounts | null
    revision: string | null
    task: BrowserReimportTask | null
    phase: string
    busy: boolean
    commitLocked: boolean
    unknownCreate: boolean
    canConfirm: boolean
    canCancel: boolean
    message: string
    error: boolean
    releaseError: string | null
}
