/** D151：重导只读本机期间的持久写入闸。状态属于 storage.local，不属于易失的 SW。
 * leaseId = 客户端本轮 clientKey；同轮可续租，旧页面不能释放新一轮或其他身份的暂停。
 */
import { browser } from 'wxt/browser'
import { getConfig, saveConfig, type ExtensionConfig } from './api'
import {
    SNAPSHOT_KEY, BOOKMARK_MAP_KEY, FOLDER_MAP_KEY, INFO_KEY, RETRY_QUEUE_KEY,
    PENDING_DELETES_KEY, PENDING_BROWSER_DELETES_KEY, LEGACY_RECOVER_PENDING_KEY,
    REVISIONS_KEY, GENERATION_KEY, ORDER_HASH_KEY, OUTBOX_KEY, REJECTED_KEY,
} from './sync-storage'

export type ConnectionIdentity = Pick<ExtensionConfig, 'serverUrl' | 'token'>
export interface BrowserWritePause {
    serverUrl: string
    tokenSHA256: string
    leaseId: string
    at: number
}

export const BROWSER_WRITE_PAUSE_KEY = 'mfBrowserWritePause'
/** 与服务端未提交暂存 TTL 对齐；过期只解临时闸，不提交任务、不重开双向同步。 */
export const BROWSER_WRITE_PAUSE_TTL_MS = 30 * 60_000
/** 留在 MV3 单次请求的 30s 窗口内；未停稳就明确失败，持久闸保留供重试/释放。 */
export const BROWSER_WRITE_PAUSE_TIMEOUT_MS = 25_000
export const BROWSER_WRITE_PAUSED = 'reimport_in_progress'

// 只串行化本 SW 的标记/开关修改，不缓存暂停状态；每次准入都重新读持久标记。
let control: Promise<unknown> = Promise.resolve()
function withControl<T>(fn: () => Promise<T>): Promise<T> {
    const run = control.then(fn, fn)
    control = run.catch(() => undefined)
    return run
}

export function isBrowserWritePausedError(err: unknown): boolean {
    return err instanceof Error && err.message === BROWSER_WRITE_PAUSED
}

export async function assertConnectionIdentity(expected: ConnectionIdentity): Promise<ExtensionConfig> {
    const current = await getConfig()
    if (current.serverUrl !== expected.serverUrl || current.token !== expected.token)
        throw new Error('reimport_identity_changed')
    return current
}

function validateRequest(expected: ConnectionIdentity, leaseId: string): void {
    if (!expected || typeof expected.serverUrl !== 'string' || !expected.serverUrl ||
        typeof expected.token !== 'string' || !expected.token || typeof leaseId !== 'string' || !leaseId)
        throw new Error('reimport_identity_or_lease_required')
}

async function tokenDigest(token: string): Promise<string> {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}

async function readStoredPause(): Promise<BrowserWritePause | null> {
    const raw = (await browser.storage.local.get(BROWSER_WRITE_PAUSE_KEY))[BROWSER_WRITE_PAUSE_KEY]
    if (raw === undefined || raw === null) return null
    const p = raw as Partial<BrowserWritePause>
    if (typeof p.serverUrl !== 'string' || typeof p.tokenSHA256 !== 'string' ||
        typeof p.leaseId !== 'string' || typeof p.at !== 'number' || !Number.isFinite(p.at))
        throw new Error('reimport_pause_invalid')
    return p as BrowserWritePause
}

async function readActivePause(): Promise<BrowserWritePause | null> {
    const pause = await readStoredPause()
    if (!pause || Date.now() - pause.at < BROWSER_WRITE_PAUSE_TTL_MS) return pause
    // 被关闭的页面/被杀的 SW 不会永久锁住浏览器。仅失效，不借旧身份联网，也不重开同步。
    // 保留已失效的归属，便于稍后查到 completed 的同身份客户端安全清旧基线；新 lease 可覆盖它。
    return null
}

export function isBrowserWritePaused(): Promise<boolean> {
    return withControl(async () => (await readActivePause()) !== null)
}

export async function assertBrowserWritesAllowed(): Promise<void> {
    if (await isBrowserWritePaused()) throw new Error(BROWSER_WRITE_PAUSED)
}

/** 有些写者先在执行器外等网络（资料身份读取/收纳盒归位）。登记整个活动，不能只排空已入队的写入。 */
const activities = new Set<Promise<void>>()
export async function withBrowserWriteActivity<T>(fn: () => Promise<T>): Promise<T> {
    const finish = await withControl(async () => {
        if (await readActivePause()) throw new Error(BROWSER_WRITE_PAUSED)
        let resolve!: () => void
        const done = new Promise<void>(r => { resolve = r })
        activities.add(done)
        return () => { activities.delete(done); resolve() }
    })
    try {
        return await fn()
    } finally {
        finish()
    }
}

/** 先持久封门后调用；所有已准入活动（含尚未入执行器的网络等待）结束才停稳。 */
export async function drainBrowserWriteActivities(): Promise<void> {
    await Promise.all([...activities])
}

/** 与暂停建标共用短锁：在途 sync-on 不能把 pause 原子写下的 false 覆盖成 true。 */
export function setFavoritesSyncFlag(on: boolean, expected?: ConnectionIdentity): Promise<void> {
    return withControl(async () => {
        if (expected) await assertConnectionIdentity(expected)
        if (on && await readActivePause()) throw new Error(BROWSER_WRITE_PAUSED)
        if (expected) await assertConnectionIdentity(expected)
        if (on) {
            // 过期后用户主动开启代表新的同步意图，旧页面从此不能再拿失效 lease 清派生状态。
            await browser.storage.local.set({ favoritesSync: true, [BROWSER_WRITE_PAUSE_KEY]: null })
        } else {
            await saveConfig({ favoritesSync: false })
        }
    })
}

export function beginBrowserWritePause(expected: ConnectionIdentity, leaseId: string): Promise<BrowserWritePause> {
    return withControl(async () => {
        validateRequest(expected, leaseId)
        await assertConnectionIdentity(expected)
        const tokenSHA256 = await tokenDigest(expected.token!)
        const old = await readActivePause()
        if (old && (old.serverUrl !== expected.serverUrl || old.tokenSHA256 !== tokenSHA256 || old.leaseId !== leaseId))
            throw new Error(BROWSER_WRITE_PAUSED)
        const pause: BrowserWritePause = { serverUrl: expected.serverUrl, tokenSHA256, leaseId, at: Date.now() }
        await assertConnectionIdentity(expected)
        // 两个字段同次持久化：SW 就算此刻被杀，重启也不会在标记生效时把同步当作开启。
        await browser.storage.local.set({ [BROWSER_WRITE_PAUSE_KEY]: pause, favoritesSync: false })
        await assertConnectionIdentity(expected)
        return pause
    })
}

/** ACK 前、网络返回后再核对；被 release/过期/新轮次取代时不得假成功。 */
export function assertBrowserWritePause(expected: ConnectionIdentity, leaseId: string): Promise<void> {
    return withControl(async () => {
        validateRequest(expected, leaseId)
        const current = await assertConnectionIdentity(expected)
        const pause = await readActivePause()
        if (!pause || pause.leaseId !== leaseId || pause.serverUrl !== expected.serverUrl ||
            pause.tokenSHA256 !== await tokenDigest(expected.token!))
            throw new Error('reimport_pause_changed')
        if (current.favoritesSync !== false) throw new Error('reimport_sync_not_off')
    })
}

/** 仅解除本轮临时闸；同身份重连后可用服务端 current.clientKey 恢复释放，不依赖原页面。 */
export function releaseBrowserWritePause(
    expected: ConnectionIdentity,
    leaseId: string,
    committed = false,
): Promise<void> {
    return withControl(async () => {
        validateRequest(expected, leaseId)
        await assertConnectionIdentity(expected)
        const pause = await readStoredPause()
        if (!pause) return // 重复释放无副作用，尤其不能关掉用户后来主动开启的同步
        if (pause.leaseId !== leaseId || pause.serverUrl !== expected.serverUrl ||
            pause.tokenSHA256 !== await tokenDigest(expected.token!))
            throw new Error('reimport_pause_changed')
        if ((await assertConnectionIdentity(expected)).favoritesSync === true)
            throw new Error('reimport_sync_not_off')
        // 成功替换已换掉 app IDs。只有客户端确认 task.completed 才弃旧派生状态，
        // 否则下次手动开同步会用旧基线/outbox 复活旧结构；取消/失败不丢未发意图。
        const reset = committed ? {
            [SNAPSHOT_KEY]: null,
            [BOOKMARK_MAP_KEY]: {}, [FOLDER_MAP_KEY]: {}, [REVISIONS_KEY]: {},
            [GENERATION_KEY]: null, [ORDER_HASH_KEY]: null, [OUTBOX_KEY]: [], [REJECTED_KEY]: {},
            [RETRY_QUEUE_KEY]: [], [PENDING_DELETES_KEY]: null,
            [PENDING_BROWSER_DELETES_KEY]: null, [LEGACY_RECOVER_PENDING_KEY]: null,
            [INFO_KEY]: null, syncCursor: 0, mfSyncLastError: null,
        } : {}
        // 标记校验与删除共用短锁（CAS）；派生状态与解闸同次写，不暴露「已解闸+旧基线」。
        await browser.storage.local.set({ ...reset, [BROWSER_WRITE_PAUSE_KEY]: null, favoritesSync: false })
        await assertConnectionIdentity(expected)
    })
}

/** 共享一个整体停稳 deadline；超时不取消在途写入，更不能把未完成的动作当作 ACK。 */
export async function waitForBrowserWriteStep<T>(work: Promise<T>, deadline: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('reimport_pause_timeout')), Math.max(0, deadline - Date.now()))
        })
        const result = await Promise.race([work, timeout])
        if (Date.now() >= deadline) throw new Error('reimport_pause_timeout')
        return result
    } finally {
        if (timer !== undefined) clearTimeout(timer)
    }
}
