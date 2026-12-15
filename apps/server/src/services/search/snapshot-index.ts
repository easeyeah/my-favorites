import { Worker } from 'node:worker_threads'
import { assertLibraryWriteAllowed } from '../../db/reimport-guard'
import type { Store } from '../../db/store'
import type { MhtmlTextResult } from './mhtml-text'

// NAS 每个帐号每轮让出执行权，损坏文件最多自动尝试五次。
export const SNAPSHOT_INDEX_BATCH = 5
export const SNAPSHOT_INDEX_MAX_ATTEMPTS = 5
// 单份本地解析超时后销毁线程，防止异常输入长时间占用唯一槽位。
const PARSE_TIMEOUT_MS = 15_000
let busy = false
type ParseResult = MhtmlTextResult | { ok: false; reason: string }
function parse(worker: Worker, path: string, size: number) {
    return new Promise<ParseResult>((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer)
            worker.off('message', done)
            worker.off('error', fail)
            worker.off('exit', fail)
        }
        function done(r: ParseResult) {
            cleanup()
            resolve(r)
        }
        function fail() {
            cleanup()
            reject(Error('worker_failed'))
        }
        const timer = setTimeout(fail, PARSE_TIMEOUT_MS)
        worker.once('message', done).once('error', fail).once('exit', fail)
        worker.postMessage({ path, size })
    })
}

export function enqueueMissingSnapshots(store: Store, limit = 25) {
    const rows = store.listSnapshotsMissingIndex(limit)
    for (const row of rows)
        store.enqueueSnapshotIndex({ snapshotId: row.id, bookmarkId: row.bookmark_id, path: row.path, size: row.size })
    return rows.length
}

export async function processSnapshotIndexBatch(store: Store, opts: { limit?: number; maxAttempts?: number } = {}) {
    const counts = { processed: 0, ready: 0, failed: 0 }
    if (busy) return counts
    busy = true
    let worker: Worker | undefined
    try {
        assertLibraryWriteAllowed(store.db)
        const limit = opts.limit ?? SNAPSHOT_INDEX_BATCH
        enqueueMissingSnapshots(store, limit)
        for (const row of store.pendingSnapshotIndexBatch(limit, opts.maxAttempts ?? SNAPSHOT_INDEX_MAX_ATTEMPTS)) {
            assertLibraryWriteAllowed(store.db)
            if (!store.snapshotIndexCurrent(row)) continue
            let result: ParseResult
            try {
                const dev = import.meta.url.endsWith('.ts')
                worker ??= new Worker(
                    new URL(dev ? './mhtml-text.ts' : './services/search/mhtml-text.js', import.meta.url),
                    {
                        workerData: { snapshotParser: true },
                        execArgv: dev ? ['--experimental-strip-types'] : [],
                    },
                )
                result = await parse(worker, row.source_path ?? '', row.source_size ?? -1)
            } catch {
                await worker?.terminate()
                worker = undefined
                result = { ok: false, reason: 'worker_failed' }
            }
            assertLibraryWriteAllowed(store.db)
            const committed = store.commitSnapshotIndex(
                result.ok
                    ? { row, status: 'ready', bodyText: result.text }
                    : {
                          row,
                          status: result.reason === 'no_html_part' ? 'skipped' : 'failed',
                          failReason: result.reason,
                      },
            )
            if (committed) {
                counts.processed++
                if (result.ok) counts.ready++
                else counts.failed++
            }
        }
        return counts
    } finally {
        try {
            await worker?.terminate()
        } finally {
            busy = false
        }
    }
}
