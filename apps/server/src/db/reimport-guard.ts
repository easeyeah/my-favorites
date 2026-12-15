/** D151：正式库写入闸与代际栅栏，HTTP/后台共用，提交能力只在同步事务内有效。 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseSync } from 'node:sqlite'

export const REIMPORT_WRITE_BLOCKED = 'browser_reimport_active'
export const LIBRARY_WRITE_STALE = 'library_write_stale'

export class BrowserReimportError extends Error {
    constructor(
        public readonly code: string,
        public readonly hint: string,
        public readonly status: 400 | 404 | 409 | 500 = 409,
    ) {
        super(code)
    }
}

const scopes = new AsyncLocalStorage<Map<string | DatabaseSync, number>>()
const capabilities = new AsyncLocalStorage<{ db: DatabaseSync; taskId: string; active: boolean }>()
const libraries = new WeakMap<DatabaseSync, string | DatabaseSync>()

export function withLibraryWriteScope<T>(fn: () => T, fresh = false): T {
    return !fresh && scopes.getStore() ? fn() : scopes.run(new Map(), fn)
}

export function registerReimportGuard(db: DatabaseSync, key: string | DatabaseSync = db): void {
    if (libraries.has(db)) return
    libraries.set(db, key)
    // UDF 只读 ALS，不重入 SQLite；不能标 deterministic 或 directOnly（由 trigger 调用）。
    db.function('mf_reimport_task', () => {
        const cap = capabilities.getStore()
        return cap?.active && cap.db === db ? cap.taskId : ''
    })
    db.function('mf_library_epoch', () => scopes.getStore()?.get(libraries.get(db) ?? db) ?? null)
}

/** Store 首次读库时捕获代际；同一异步工作在连接被回收重开后仍使用原代际。 */
export function bindLibraryWriteEpoch(db: DatabaseSync): void {
    registerReimportGuard(db)
    const scope = scopes.getStore()
    const key = libraries.get(db) ?? db
    if (!scope || scope.has(key)) return
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_write_epoch'").get()
    if (exists) {
        const row = db.prepare('SELECT epoch FROM library_write_epoch WHERE singleton = 1').get() as { epoch: number }
        scope.set(key, Number(row.epoch))
    }
}

export function runAsReimportCommit<T>(db: DatabaseSync, taskId: string, fn: () => T): T {
    const cap = { db, taskId, active: true }
    return withLibraryWriteScope(() => {
        bindLibraryWriteEpoch(db)
        return capabilities.run(cap, () => {
            try {
                return fn()
            } finally {
                // 不让提交期间创建的异步后代在事务结束后继续持有 bypass。
                cap.active = false
            }
        })
    })
}

export function isLibraryWriteBlocked(error: unknown): boolean {
    const text = error instanceof Error ? error.message : String(error)
    return text.includes(REIMPORT_WRITE_BLOCKED) || text.includes(LIBRARY_WRITE_STALE)
}

/** 高层准入与 SQL trigger 使用同一库状态，避免先抓取/调模型、最后才撞写入闸。 */
export function assertLibraryWriteAllowed(db: DatabaseSync): void {
    bindLibraryWriteEpoch(db)
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'library_write_epoch'").get()
    if (!exists) return
    const cap = capabilities.getStore()
    if (cap?.active && cap.db === db) return
    const epoch = scopes.getStore()?.get(libraries.get(db) ?? db)
    const current = db.prepare('SELECT epoch FROM library_write_epoch WHERE singleton = 1').get() as { epoch: number }
    if (epoch !== undefined && epoch !== Number(current.epoch)) {
        throw new BrowserReimportError(LIBRARY_WRITE_STALE, '书签库已重新导入，请刷新后重试')
    }
    const active = db.prepare(
        "SELECT id FROM browser_reimport_task WHERE state = 'committing' OR (state = 'uploading' AND expires_at > ?) LIMIT 1",
    ).get(new Date().toISOString())
    if (active) throw new BrowserReimportError(REIMPORT_WRITE_BLOCKED, '正在从浏览器重新导入，完成或取消后再试')
}

/** Pipeline 的统一入口保留 this/返回类型，避免异步调用从无上下文启动而漏掉代际。 */
export function libraryScopedMethods<T extends object>(methods: T, before?: (owner: unknown) => void): T {
    return Object.fromEntries(
        Object.entries(methods).map(([key, value]) => [
            key,
            typeof value === 'function'
                ? function (this: unknown, ...args: unknown[]) {
                      try {
                          return withLibraryWriteScope(() => {
                              before?.(this)
                              return Reflect.apply(value, this, args)
                          })
                      } catch (error) {
                          // async 方法仍返回拒绝的 Promise，不把准入错误改成同步抛错。
                          if (value.constructor.name === 'AsyncFunction') return Promise.reject(error)
                          throw error
                      }
                  }
                : value,
        ]),
    ) as T
}
