/**
 * D242 / D244：管理台首启导入。网页只拿条数和进度，书签树留在插件内。
 * 复用展平与分批导入内核；中断后用同一幂等键续跑。入库后保留浏览器原目录，不自动全库整理。
 */
import { browser } from 'wxt/browser'
import type { FirstImportPreview, FirstImportStatus } from '@mf/shared'
import { importItems, INGEST_BATCH, newImportKey, type ImportStat } from './ingest'
import { flattenBookmarkTree, type BookmarkImportItem, type TreeNode } from './import'
import { markOnboardingComplete } from './onboarding'
import { ensureDefaultFavoritesSync, stopSyncEngine } from './sync'

export const FIRST_IMPORT_KEY = 'mfFirstImport'

const IDLE: FirstImportStatus = {
    phase: 'idle',
    total: 0,
    imported: 0,
    skipped: 0,
    invalid: 0,
    batch: 0,
    batches: 0,
}

interface StoredJob extends FirstImportStatus {
    key?: string
}

let running = false

async function readStatus(): Promise<StoredJob> {
    const stored = await browser.storage.local.get(FIRST_IMPORT_KEY)
    const value = stored[FIRST_IMPORT_KEY]
    if (!value || typeof value !== 'object') return { ...IDLE }
    return { ...IDLE, ...(value as StoredJob) }
}

async function writeStatus(next: StoredJob): Promise<FirstImportStatus> {
    await browser.storage.local.set({ [FIRST_IMPORT_KEY]: next })
    const { key: _key, ...status } = next
    return status
}

function fromStat(phase: FirstImportStatus['phase'], stat: ImportStat | null, extra: Partial<StoredJob> = {}): StoredJob {
    return {
        phase,
        total: stat?.total ?? 0,
        imported: stat?.imported ?? 0,
        skipped: stat?.skipped ?? 0,
        invalid: stat?.invalid ?? 0,
        batch: stat?.batch ?? 0,
        batches: stat?.batches ?? 0,
        ...extra,
    }
}

async function readTreeItems(): Promise<BookmarkImportItem[]> {
    const tree = (await browser.bookmarks.getTree()) as unknown as TreeNode[]
    return flattenBookmarkTree(tree, 'all')
}

export async function previewFirstImport(): Promise<FirstImportPreview> {
    return { count: (await readTreeItems()).length }
}

export async function firstImportStatus(): Promise<FirstImportStatus> {
    const current = await readStatus()
    if (!running && (current.phase === 'reading' || current.phase === 'uploading' || current.phase === 'organizing')) {
        void startFirstImport()
    }
    const { key: _key, ...status } = current
    return status
}

export async function beginFirstImport(): Promise<FirstImportStatus> {
    if (!running) void startFirstImport()
    for (let i = 0; i < 40; i++) {
        const current = await readStatus()
        if (current.phase !== 'idle') {
            const { key: _key, ...status } = current
            return status
        }
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    return firstImportStatus()
}

export async function startFirstImport(): Promise<FirstImportStatus> {
    if (running) return firstImportStatus()
    running = true
    const previous = await readStatus()
    const key = previous.key && previous.phase !== 'done' ? previous.key : newImportKey('first')
    try {
        // 连接后默认同步可能已经开始对齐；导入必须先停引擎，避免半导入时改浏览器树。
        await stopSyncEngine()
        await writeStatus(fromStat('reading', null, { key }))
        const items = await readTreeItems()
        if (items.length === 0) {
            return await writeStatus({
                ...IDLE,
                phase: 'error',
                error: '本机没有可导入的书签（只导入 http/https 链接）',
            })
        }
        const resume =
            previous.key === key && previous.batch > 0
                ? {
                      total: items.length,
                      imported: previous.imported,
                      skipped: previous.skipped,
                      invalid: previous.invalid,
                      batch: previous.batch,
                      batches: Math.ceil(items.length / INGEST_BATCH),
                  }
                : null
        await writeStatus(fromStat('uploading', resume ?? { total: items.length, imported: 0, skipped: 0, invalid: 0, batch: 0, batches: Math.ceil(items.length / INGEST_BATCH) }, { key }))
        const stat = await importItems(items, key, next => {
            void writeStatus(fromStat('uploading', next, { key }))
        }, resume)
        await markOnboardingComplete()
        return await writeStatus(fromStat('done', stat, { key }))
    } catch (err) {
        const current = await readStatus()
        return await writeStatus({
            ...current,
            phase: 'error',
            error: String(err).slice(0, 200),
        })
    } finally {
        running = false
        void ensureDefaultFavoritesSync().catch(() => undefined)
    }
}
