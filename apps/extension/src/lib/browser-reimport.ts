/** D151：身份绑定的浏览器重导客户端。仅暂存完整来源，最终一次提交；不写令牌/任务副本到 storage。 */
import {
    BROWSER_REIMPORT_BATCH_SIZE,
    canonicalizeUrl,
    sameServiceOrigin,
    type BrowserReimportCounts,
    type BrowserReimportPreflight,
    type BrowserReimportScope,
    type BrowserReimportTask,
} from '@mf/shared'
import { BookmarkImportMetadataError, flattenBookmarkTree, type BookmarkImportItem, type TreeNode } from './import'

/** 普通请求/本机停稳均有可见超时；提交含服务器备份，给较长预算，超时后只查状态、不重发提交。 */
export const BROWSER_REIMPORT_TIMEOUT_MS = 15_000
/** 后台整体停稳 25s；额外 3s 留给消息传输，不能先于后台预算误判停稳失败。 */
export const BROWSER_REIMPORT_PAUSE_TIMEOUT_MS = 28_000
export const BROWSER_REIMPORT_COMMIT_TIMEOUT_MS = 120_000
export const BROWSER_REIMPORT_POLL_MS = 2_000

export interface ReimportIdentity {
    serverUrl: string
    token?: string
}
export type BoundImportRequest = <T>(path: string, init?: RequestInit & { idempotencyKey?: string }) => Promise<T>
export type ReimportMessage = {
    type: 'reimport-pause' | 'reimport-release'
    expected: ReimportIdentity
    leaseId: string
    /** 只有服务端确认 completed 后才清掉旧同步派生映射；取消/失败绝不清。 */
    committed?: boolean
}
interface ClientDependencies {
    readConfig: () => Promise<ReimportIdentity>
    sendMessage: (message: ReimportMessage) => Promise<unknown>
    fetch?: typeof globalThis.fetch
    /** 账号代数同时防御 A→B→A；仅比较配置值不能发现短暂换号。 */
    isCurrent?: () => boolean
    timeoutMs?: number
    commitTimeoutMs?: number
}

export class BrowserReimportError extends Error {
    constructor(
        readonly code: string,
        readonly hint: string,
        readonly status?: number,
        readonly taskId?: string,
    ) {
        super(hint)
        this.name = 'BrowserReimportError'
    }
}
export function reimportError(error: unknown): BrowserReimportError {
    return error instanceof BrowserReimportError
        ? error
        : new BrowserReimportError('request_failed', '请求未完成，请检查连接后刷新任务状态。')
}
export function sameReimportIdentity(a: ReimportIdentity, b: ReimportIdentity): boolean {
    return sameServiceOrigin(a.serverUrl, b.serverUrl) && (a.token ?? '') === (b.token ?? '')
}
export function isActiveReimportTask(task: BrowserReimportTask | null): boolean {
    return task?.state === 'uploading' || task?.state === 'committing'
}
const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const validCounts = (value: unknown): value is BrowserReimportCounts =>
    object(value) && ['bookmarks', 'folders', 'materials', 'privateBookmarks'].every(key => count(value[key]))
const invalidResponse = () => new BrowserReimportError('invalid_response', '服务端回包不完整，无法确认真实数量或状态；请刷新重试。')

function taskOf(value: unknown): BrowserReimportTask {
    if (
        !object(value) || !text(value.id) || !text(value.deviceId) || !text(value.clientKey) ||
        !['all', 'bar', 'other'].includes(String(value.scope)) ||
        !['uploading', 'committing', 'completed', 'cancelled', 'failed', 'expired'].includes(String(value.state)) ||
        !count(value.total) || !count(value.received) || value.received > value.total || !validCounts(value.before) ||
        !text(value.createdAt) || !text(value.updatedAt) || !text(value.expiresAt) ||
        !(value.backup === null || (object(value.backup) && text(value.backup.filename) && text(value.backup.createdAt))) ||
        !(value.report === null || (object(value.report) &&
            ['imported', 'skippedDuplicate', 'skippedInvalid', 'folders', 'privateRestored'].every(key => count(value.report && (value.report as Record<string, unknown>)[key])))) ||
        !(value.error === null || (object(value.error) && text(value.error.code) && text(value.error.hint))) ||
        (value.state === 'completed' && (!value.backup || !value.report))
    ) throw invalidResponse()
    return value as unknown as BrowserReimportTask
}

/** flatten 与规范 URL 判据共同决定「有效来源」。非法链接不计有效数，空/读取失败绝不冒充可重建来源。 */
export async function readBrowserImportSource(
    readTree: () => Promise<TreeNode[]>,
    scope: BrowserReimportScope,
): Promise<BookmarkImportItem[]> {
    const tree = await readTree()
    if (!Array.isArray(tree)) throw new BrowserReimportError('browser_read_failed', '未能读取浏览器书签，请重新读取。')
    try {
        return flattenBookmarkTree(tree, scope).filter(item => canonicalizeUrl(item.url) !== null)
    } catch (error) {
        if (error instanceof BookmarkImportMetadataError)
            throw new BrowserReimportError('browser_read_failed', error.message)
        throw error
    }
}

export class BrowserReimportClient {
    readonly identity: Readonly<ReimportIdentity>
    private readonly controller = new AbortController()
    private readonly fetcher: typeof globalThis.fetch
    private readonly timeoutMs: number
    constructor(identity: ReimportIdentity, private readonly deps: ClientDependencies) {
        this.identity = Object.freeze({ serverUrl: identity.serverUrl, token: identity.token ?? '' })
        this.fetcher = (deps.fetch ?? globalThis.fetch).bind(globalThis)
        this.timeoutMs = deps.timeoutMs ?? BROWSER_REIMPORT_TIMEOUT_MS
    }
    abort(): void { this.controller.abort() }
    async checkIdentity(): Promise<void> {
        const stale = () => this.controller.signal.aborted || this.deps.isCurrent?.() === false
        if (stale()) throw new BrowserReimportError('account_changed', '服务或账号已变化，请在当前账号重新打开此操作。')
        const current = await this.deps.readConfig()
        if (stale() || !sameReimportIdentity(this.identity, current))
            throw new BrowserReimportError('account_changed', '服务或账号已变化，已停止旧账号请求。')
        if (!this.identity.token)
            throw new BrowserReimportError('unauthorized', '请先在上方登录服务，再执行导入。', 401)
    }
    /** 网络、响应体、本机消息和书签读取都受同一身份/时间预算保护。 */
    private async bound<T>(work: (signal: AbortSignal) => Promise<T>, budget: number, extra?: AbortSignal | null): Promise<T> {
        await this.checkIdentity()
        const deadline = new AbortController()
        const signal = AbortSignal.any([this.controller.signal, deadline.signal, ...(extra ? [extra] : [])])
        let rejectAbort!: () => void
        const aborted = new Promise<never>((_resolve, reject) => {
            rejectAbort = () => reject(new BrowserReimportError(
                deadline.signal.aborted ? 'request_timeout' : 'request_aborted',
                deadline.signal.aborted ? '请求超时，请刷新状态确认结果后再操作。' : '操作已停止。',
            ))
            if (signal.aborted) rejectAbort()
            else signal.addEventListener('abort', rejectAbort, { once: true })
        })
        const timer = setTimeout(() => deadline.abort(), budget)
        try {
            if (signal.aborted) return await aborted
            const result = await Promise.race([work(signal), aborted])
            await this.checkIdentity()
            return result
        } catch (error) {
            await this.checkIdentity() // 失败回包也不能写进新账号界面
            throw reimportError(error)
        } finally {
            clearTimeout(timer)
            signal.removeEventListener('abort', rejectAbort)
        }
    }
    async local<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        return this.bound(work, this.timeoutMs, signal)
    }
    private async response<T>(path: string, init: RequestInit & { idempotencyKey?: string }, blob: boolean): Promise<T> {
        if (!path.startsWith('/') || path.startsWith('//')) throw new Error('relative API path required')
        const { idempotencyKey, ...requestInit } = init
        const headers = new Headers(init.headers)
        headers.set('authorization', `Bearer ${this.identity.token}`)
        if (!blob) headers.set('content-type', 'application/json')
        if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
        const budget = path.endsWith('/commit')
            ? (this.deps.commitTimeoutMs ?? BROWSER_REIMPORT_COMMIT_TIMEOUT_MS)
            : this.timeoutMs
        return this.bound(async signal => {
            const res = await this.fetcher(`${this.identity.serverUrl.replace(/\/+$/, '')}/api/v1${path}`, {
                ...requestInit, headers, signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
            })
            if (!res.ok) {
                let body: unknown
                try { body = await res.json() } catch { /* 非 JSON 错误仍带真实 HTTP 状态，不伪造计数。 */ }
                throw new BrowserReimportError(
                    object(body) && text(body.error) ? body.error : `http_${res.status}`,
                    object(body) && text(body.hint) ? body.hint :
                        res.status === 401 || res.status === 403 ? '未登录或登录已失效，请先重新登录。' : `服务端返回 HTTP ${res.status}，请刷新状态后重试。`,
                    res.status,
                    object(body) && text(body.taskId) ? body.taskId : undefined,
                )
            }
            if (blob) return await res.blob() as T
            try { return await res.json() as T } catch { throw invalidResponse() }
        }, budget, init.signal)
    }
    /** 同样可注入增量 ingest；不调用 api()，地址与令牌始终来自本次快照。 */
    readonly request: BoundImportRequest = async <T>(path: string, init: RequestInit & { idempotencyKey?: string } = {}) =>
        this.response<T>(path, init, false)

    async preflight(signal?: AbortSignal): Promise<BrowserReimportPreflight> {
        const value = await this.request<unknown>('/bookmarks/reimport/preflight', { signal })
        if (!object(value) || !text(value.accountId) || !text(value.revision) || !validCounts(value.counts) ||
            !(value.activeTask === null || object(value.activeTask))) throw invalidResponse()
        return { ...value, activeTask: value.activeTask === null ? null : taskOf(value.activeTask) } as unknown as BrowserReimportPreflight
    }
    async current(deviceId: string): Promise<BrowserReimportTask | null> {
        const value = await this.request<unknown>(`/bookmarks/reimport/tasks/current?deviceId=${encodeURIComponent(deviceId)}`)
        if (!object(value) || !('task' in value)) throw invalidResponse()
        const task = value.task === null ? null : taskOf(value.task)
        if (task && task.deviceId !== deviceId) throw invalidResponse()
        return task
    }
    async task(id: string): Promise<BrowserReimportTask> {
        const task = taskOf(await this.request(`/bookmarks/reimport/tasks/${encodeURIComponent(id)}`))
        if (task.id !== id) throw invalidResponse()
        return task
    }
    async create(input: { deviceId: string; scope: BrowserReimportScope; total: number; revision: string; idempotencyKey: string }): Promise<BrowserReimportTask> {
        return taskOf(await this.request('/bookmarks/reimport/tasks', {
            method: 'POST', idempotencyKey: input.idempotencyKey, body: JSON.stringify({ ...input, confirm: true }),
        }))
    }
    async batch(id: string, offset: number, items: BookmarkImportItem[]): Promise<BrowserReimportTask> {
        return taskOf(await this.request(`/bookmarks/reimport/tasks/${encodeURIComponent(id)}/batches`, {
            method: 'POST', body: JSON.stringify({ offset, items }),
        }))
    }
    async commit(id: string): Promise<BrowserReimportTask> {
        return taskOf(await this.request(`/bookmarks/reimport/tasks/${encodeURIComponent(id)}/commit`, {
            method: 'POST', body: JSON.stringify({ confirm: true }),
        }))
    }
    async cancel(id: string): Promise<BrowserReimportTask> {
        return taskOf(await this.request(`/bookmarks/reimport/tasks/${encodeURIComponent(id)}/cancel`, { method: 'POST' }))
    }
    async backup(id: string): Promise<Blob> {
        return this.response(`/bookmarks/reimport/tasks/${encodeURIComponent(id)}/backup`, {}, true)
    }
    private async message(type: ReimportMessage['type'], leaseId: string, committed = false): Promise<void> {
        const budget = type === 'reimport-pause' ? (this.deps.timeoutMs ?? BROWSER_REIMPORT_PAUSE_TIMEOUT_MS) : this.timeoutMs
        const result = await this.bound(() => this.deps.sendMessage({
            type, expected: this.identity, leaseId,
            ...(type === 'reimport-release' && committed ? { committed: true } : {}),
        }), budget)
        if (!object(result) || result.ok !== true) throw new BrowserReimportError(
            type === 'reimport-pause' ? 'pause_failed' : 'release_failed',
            object(result) && text(result.error) ? result.error :
                type === 'reimport-pause' ? '本机写入未确认停稳，未创建重导任务。请稍后重试。' : '本机临时暂停未确认解除，请刷新状态重试；双向同步仍保持关闭。',
        )
    }
    async pause(leaseId: string): Promise<void> { await this.message('reimport-pause', leaseId) }
    async release(leaseId: string, committed = false): Promise<void> { await this.message('reimport-release', leaseId, committed) }
}

export type BrowserReimportPhase = 'idle' | 'checking' | 'pausing' | 'creating' | 'uploading' | 'committing' | 'recovering' | 'cancelling' | 'cancelled' | 'done' | 'error'
export interface BrowserReimportView {
    task: BrowserReimportTask | null
    phase: BrowserReimportPhase
    busy: boolean
    /** 提交结果不确定时也禁止重复提交/假取消；只能 GET 恢复。 */
    commitLocked: boolean
    unknownCreate: boolean
    error: BrowserReimportError | null
    releaseError: BrowserReimportError | null
}
/** 只读状态查询可以禁用操作，但不能丢弃真实同步开关读数；仅重导停写意图需保护。 */
export function reimportOwnsSyncState(view: Readonly<BrowserReimportView> | null): boolean {
    return Boolean(view && (
        isActiveReimportTask(view.task) || view.commitLocked || view.unknownCreate ||
        ['pausing', 'creating', 'uploading', 'committing', 'recovering', 'cancelling'].includes(view.phase)
    ))
}

const uncertain = (error: unknown) => {
    const e = reimportError(error)
    return ['request_failed', 'request_timeout', 'invalid_response'].includes(e.code) || (e.status ?? 0) >= 500
}

/** 页面级单飞状态机；持久真相在服务端。恢复只读取，绝不自动续传或再次确认 commit。 */
export class BrowserReimportRunner {
    readonly view: BrowserReimportView = {
        task: null, phase: 'idle', busy: false, commitLocked: false, unknownCreate: false, error: null, releaseError: null,
    }
    private running: Promise<void> | null = null
    private cancelRequested = false
    private leaseId: string | null = null
    constructor(
        readonly client: BrowserReimportClient,
        readonly deviceId: string,
        private readonly onChange: (view: Readonly<BrowserReimportView>) => void = () => {},
    ) {}
    private emit(phase?: BrowserReimportPhase): void {
        if (phase) this.view.phase = phase
        this.onChange(this.view)
    }
    private setTask(task: BrowserReimportTask | null): void {
        if (task && task.deviceId !== this.deviceId) throw invalidResponse()
        this.view.task = task
        this.view.unknownCreate = false
        if (task) this.leaseId = task.clientKey
        this.view.commitLocked = task?.state === 'committing'
        this.emit(task?.state === 'committing' ? 'committing' : task?.state === 'uploading' ? 'uploading' : 'done')
    }
    private execute(work: () => Promise<void>): Promise<void> {
        if (this.view.busy) return this.running ?? Promise.resolve()
        this.view.busy = true // 在第一个 await 之前锁住，同帧连点也只起一条链
        this.view.error = null
        this.emit()
        this.running = (async () => {
            try { await work() } catch (error) {
                this.view.error = reimportError(error)
                this.emit('error')
            } finally {
                this.view.busy = false
                this.emit()
            }
        })()
        return this.running
    }
    private async release(): Promise<void> {
        if (!this.leaseId) return
        try {
            const committed = this.view.task?.state === 'completed' && this.view.task.clientKey === this.leaseId
            await this.client.release(this.leaseId, committed)
            this.view.releaseError = null
            this.leaseId = null
        } catch (error) { this.view.releaseError = reimportError(error) }
        this.emit()
    }
    private async settle(): Promise<void> {
        if (this.view.task?.state === 'failed') {
            const error = this.view.task.error
            this.view.error = new BrowserReimportError(error?.code ?? 'reimport_failed', error?.hint ?? '重导失败，原库未替换。')
        }
        if (!isActiveReimportTask(this.view.task) && !this.view.unknownCreate) await this.release()
        this.emit(this.view.error ? 'error' : this.view.task?.state === 'committing' ? 'committing' : 'done')
    }
    /** 刷新/重开页面只查状态；已暂存的来源不在内存时只能取消后重新预检。 */
    refresh(): Promise<void> {
        return this.execute(async () => {
            this.emit('checking')
            // 创建明确失败/停稳失败后重试解除的是本轮 lease，不能被更老的 completed 记录覆盖 nonce。
            if (this.leaseId && !this.view.task && !this.view.unknownCreate) {
                await this.release()
                if (this.view.releaseError) return
            }
            const task = this.view.task && (isActiveReimportTask(this.view.task) || this.view.commitLocked)
                ? await this.client.task(this.view.task.id)
                : await this.client.current(this.deviceId)
            if (this.view.unknownCreate && task && task.clientKey !== this.leaseId)
                throw new BrowserReimportError('create_unconfirmed', '当前只有其他轮次的记录，尚未确认本轮创建结果；可再次刷新或取消本轮。')
            this.setTask(task)
            await this.settle()
        })
    }
    private async cancelNow(): Promise<void> {
        this.emit('cancelling')
        // 先读服务端状态，防止旧 UI 把已进入提交的任务当成可取消。
        let task = this.view.task ? await this.client.task(this.view.task.id) : await this.client.current(this.deviceId)
        if (task && this.leaseId && !this.view.task && task.clientKey !== this.leaseId) {
            if (isActiveReimportTask(task))
                throw new BrowserReimportError('task_changed', '当前活动任务属于另一轮操作，请刷新状态核对，未取消该任务。')
            task = null // 旧终态记录不是本轮创建回执，不能借它的 nonce 释放本轮暂停。
        }
        this.setTask(task)
        if (task?.state === 'committing') {
            throw new BrowserReimportError('already_committing', '正在提交，不能取消或关闭；请等待服务器确认结果。')
        }
        if (task?.state === 'uploading') {
            try { this.setTask(await this.client.cancel(task.id)) } catch (error) {
                if (!uncertain(error)) throw error
                this.emit('recovering')
                this.setTask(await this.client.task(task.id))
            }
        }
        if (isActiveReimportTask(this.view.task)) throw new BrowserReimportError('cancel_unconfirmed', '取消结果未确认，任务仍在；请刷新状态确认能否取消。')
        await this.settle()
        if (!this.view.task) this.emit('cancelled')
    }
    cancel(): Promise<void> {
        if (this.view.commitLocked) {
            this.view.error = new BrowserReimportError('already_committing', '正在提交，不能取消或关闭；请等待服务器确认结果。')
            this.emit()
            return Promise.resolve()
        }
        this.cancelRequested = true // 同帧设置，下一批/提交前先检查
        if (this.view.busy) { this.emit('cancelling'); return this.running ?? Promise.resolve() }
        return this.execute(() => this.cancelNow())
    }
    start(input: { items: BookmarkImportItem[]; scope: BrowserReimportScope; preflight: BrowserReimportPreflight; key: string }): Promise<void> {
        if (this.view.busy || isActiveReimportTask(this.view.task) || this.view.unknownCreate || this.view.commitLocked || this.view.releaseError) return this.running ?? Promise.resolve()
        this.cancelRequested = false
        return this.execute(async () => {
            const { items, scope, preflight, key } = input
            if (!items.length || !items.every(item => canonicalizeUrl(item.url) !== null))
                throw new BrowserReimportError('empty_source', '来源为空或含无效 URL，未创建任务，也未清空管理台。')
            if (!text(preflight.revision) || !validCounts(preflight.counts) || preflight.activeTask)
                throw new BrowserReimportError('preflight_required', '预检不可用或账号已有活动任务，请刷新预检后重新确认。')
            this.view.task = null
            this.view.commitLocked = false
            this.leaseId = key
            this.emit('pausing')
            try {
                await this.client.pause(key)
                if (this.cancelRequested) { await this.release(); this.emit('cancelled'); return }
                this.emit('creating')
                this.view.unknownCreate = true
                let task: BrowserReimportTask
                try {
                    task = await this.client.create({ deviceId: this.deviceId, scope, total: items.length, revision: preflight.revision, idempotencyKey: key })
                } catch (error) {
                    if (!uncertain(error)) { this.view.unknownCreate = false; throw error }
                    this.emit('recovering')
                    const restored = await this.client.current(this.deviceId)
                    if (!restored || restored.clientKey !== key) throw new BrowserReimportError('create_unconfirmed', '创建回包丢失，尚未找到本次任务；请刷新状态，不能重新确认或假定已取消。')
                    task = restored
                }
                if (task.clientKey !== key || task.total !== items.length || task.scope !== scope) throw invalidResponse()
                this.setTask(task)
                if (this.cancelRequested) { await this.cancelNow(); return }
                if (task.state !== 'uploading') { await this.settle(); return }
                if (task.received % BROWSER_REIMPORT_BATCH_SIZE !== 0 && task.received !== items.length) throw invalidResponse()
                for (let offset = task.received; offset < items.length; offset += BROWSER_REIMPORT_BATCH_SIZE) {
                    if (this.cancelRequested) { await this.cancelNow(); return }
                    await this.client.pause(key) // 同 lease 轻量续租，不重开同步
                    if (this.cancelRequested) { await this.cancelNow(); return }
                    const batch = items.slice(offset, offset + BROWSER_REIMPORT_BATCH_SIZE)
                    this.emit('uploading')
                    try { task = await this.client.batch(task.id, offset, batch) } catch (error) {
                        if (!uncertain(error)) throw error
                        this.emit('recovering')
                        task = await this.client.task(task.id)
                        this.setTask(task)
                        if (this.cancelRequested) { await this.cancelNow(); return }
                        // 回执丢失但 offset 已确认，不重发。未收到才同载荷幂等重放一次。
                        if (task.state === 'uploading' && task.received === offset)
                            task = await this.client.batch(task.id, offset, batch)
                    }
                    if (task.clientKey !== key || task.total !== items.length || task.state !== 'uploading' || task.received !== offset + batch.length)
                        throw new BrowserReimportError('upload_state_changed', '暂存状态发生变化，请刷新任务状态；未自动提交。')
                    this.setTask(task)
                }
                await this.client.checkIdentity()
                if (this.cancelRequested) { await this.cancelNow(); return }
                this.view.commitLocked = true
                this.emit('committing')
                try { this.setTask(await this.client.commit(task.id)) } catch (error) {
                    if (!uncertain(error)) { this.view.commitLocked = false; throw error }
                    this.emit('recovering') // commitLocked 仍为 true；绝不自动重发 POST commit
                    task = await this.client.task(task.id)
                    this.setTask(task)
                    if (task.state === 'uploading')
                        throw new BrowserReimportError('commit_unconfirmed', '提交回包中断，服务器仍显示仅暂存；请取消后重新预检，未自动再次提交。')
                }
                await this.settle()
            } catch (error) {
                if (this.cancelRequested && !this.view.commitLocked) { await this.cancelNow(); return }
                if (!isActiveReimportTask(this.view.task) && !this.view.unknownCreate && !this.view.commitLocked) await this.release()
                throw error
            }
        })
    }
}
