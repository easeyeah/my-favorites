/**
 * 同步引擎的持久化层（自 sync.ts 抽出）：chrome.storage 键、读写助手与持久队列
 * （pull 重试 / 保险丝挂起删除 / 出站 outbox / 终态拒绝）。引擎逻辑不在此文件。
 */
import { browser } from 'wxt/browser'
import { emptyBrowserDeletePlan, type BrowserDeletePlan, type OutOp, type RejectedRecord } from './sync-plan'
import type { SyncInfo } from './sync'

export const SNAPSHOT_KEY = 'mfSyncSnapshot'
export const BOOKMARK_MAP_KEY = 'mfSyncBookmarkMap'
export const FOLDER_MAP_KEY = 'mfSyncFolderMap'
export const INFO_KEY = 'mfSyncLastInfo'
/** pull 单条失败持久重试队列——事件「应用成功或已持久化入队」后才允许推进游标 */
export const RETRY_QUEUE_KEY = 'mfSyncRetryQueue'
/** 保险丝挂起的库侧删除事件持久队列——确认放行后重放，游标越过也不丢 */
export const PENDING_DELETES_KEY = 'mfSyncPendingDeletes'
/** 保险丝挂起的浏览器侧删除计划（叶子 + 目录树 = 一个确认单元） */
export const PENDING_BROWSER_DELETES_KEY = 'mfSyncPendingBrowserDeletes'
/** 旧版键（仅存 bookmark.delete 载荷）：读取时迁移到删除计划 */
export const LEGACY_RECOVER_PENDING_KEY = 'mfSyncRecoverPending'
/** 库侧修订缓存（appId → content_revision），操作生成时绑定 baseRevision 的依据 */
export const REVISIONS_KEY = 'mfSyncRevisions'
/** 库代际标识（与服务端 sync_meta.generation 比对，DB 替换判定） */
export const GENERATION_KEY = 'mfSyncGeneration'
export const ORDER_HASH_KEY = 'mfSyncOrderHash'
/** 出站操作队列：发送前落盘，成功 / 终态回执才出队 */
export const OUTBOX_KEY = 'mfSyncOutbox'
/** 终态拒绝记录（同指纹操作不无限重试） */
export const REJECTED_KEY = 'mfSyncRejected'
/** 出站操作最长保留：服务端回执保留 7 天，超期丢弃并按当前状态重新推导 */
const OUTBOX_MAX_AGE_MS = 6 * 86400_000

/** pull 变更事件原始形态（重试队列按原样持久化，重放走同一应用器） */
export interface PullItem {
    id?: number
    entity: string
    entity_id: string
    op: string
    payload: unknown
}
export interface RetryEntry {
    item: PullItem
    attempts: number
    lastError: string
    createdAt: number
}
/** 库侧挂起删除（库 → 浏览器方向的删除事件） */
export interface PendingDeletes {
    bookmarks: Array<{ id: string; url: string }>
    folders: Array<{ id: string; name: string }>
    at: number
}

// ---------- storage ----------
export async function readObj<T>(k: string, fallback: T): Promise<T> {
    return ((await browser.storage.local.get(k))[k] as T | undefined) ?? fallback
}
export async function getSyncInfo(): Promise<SyncInfo | undefined> {
    return (await browser.storage.local.get(INFO_KEY))[INFO_KEY] as SyncInfo | undefined
}
export async function setStorage(obj: Record<string, unknown>): Promise<void> {
    try {
        await browser.storage.local.set(obj)
    } catch {
        /* 存储写入失败不抛到引擎主路径（状态行另有 mfSyncLastError 记录） */
    }
}

/** 整轮失败可观测（D62③）——触发层兜底把错误写进 SyncInfo，options 不再停留陈旧 "ok" */
export async function markSyncError(err: unknown): Promise<void> {
    const info: SyncInfo = {
        at: Date.now(),
        phase: 'tick',
        ok: false,
        state: 'error',
        error: String(err).slice(0, 200),
    }
    await browser.storage.local.set({ [INFO_KEY]: info, mfSyncLastError: info.error ?? null }).catch(() => undefined)
}

// ---------- 持久队列 ----------
export async function readRetryQueue(): Promise<RetryEntry[]> {
    return await readObj<RetryEntry[]>(RETRY_QUEUE_KEY, [])
}
export async function writeRetryQueue(q: RetryEntry[]): Promise<void> {
    await setStorage({ [RETRY_QUEUE_KEY]: q })
}
/** 失败事件入队（幂等：同 change id 不重复；无 id 的合成事件按 entity+entity_id+op 去重） */
export async function enqueueRetry(item: PullItem, reason: string): Promise<void> {
    const q = await readRetryQueue()
    const dup = q.some(e =>
        item.id !== undefined
            ? e.item.id === item.id
            : e.item.entity === item.entity && e.item.entity_id === item.entity_id && e.item.op === item.op,
    )
    if (!dup) q.push({ item, attempts: 1, lastError: reason.slice(0, 200), createdAt: Date.now() })
    await writeRetryQueue(q)
}
export async function readPendingDeletes(): Promise<PendingDeletes> {
    return await readObj<PendingDeletes>(PENDING_DELETES_KEY, { bookmarks: [], folders: [], at: 0 })
}
export async function writePendingDeletes(p: PendingDeletes): Promise<void> {
    await setStorage({ [PENDING_DELETES_KEY]: p })
}
export async function readBrowserPlan(): Promise<BrowserDeletePlan> {
    const plan = await readObj<BrowserDeletePlan | null>(PENDING_BROWSER_DELETES_KEY, null)
    if (plan && Array.isArray(plan.leaves) && Array.isArray(plan.folders)) return plan
    // 旧键迁移：D81 首版 recover 挂起队列只有 bookmark.delete 载荷
    const legacy = await readObj<Array<{ browserId?: string }>>(LEGACY_RECOVER_PENDING_KEY, [])
    if (Array.isArray(legacy) && legacy.length > 0) {
        const migrated: BrowserDeletePlan = {
            leaves: legacy.filter(m => m.browserId).map(m => ({ browserId: m.browserId!, appId: '', url: '' })),
            folders: [],
            at: Date.now(),
        }
        await setStorage({ [PENDING_BROWSER_DELETES_KEY]: migrated, [LEGACY_RECOVER_PENDING_KEY]: null })
        return migrated
    }
    return emptyBrowserDeletePlan()
}
export async function writeBrowserPlan(p: BrowserDeletePlan): Promise<void> {
    await setStorage({ [PENDING_BROWSER_DELETES_KEY]: p })
}
export async function readOutbox(): Promise<OutOp[]> {
    const raw = await readObj<OutOp[]>(OUTBOX_KEY, [])
    if (!Array.isArray(raw)) return []
    const cutoff = Date.now() - OUTBOX_MAX_AGE_MS
    // 回执保留期之后的恢复方式：超期未决操作丢弃，按当前状态重新推导——其回执可能已被服务端裁剪，
    // 重放不再幂等；已确认基线未推进，下一轮 diff 会按现状重新生成（带新的 baseRevision）
    return raw.filter(
        o => o && typeof o.opId === 'string' && typeof o.createdAt === 'number' && o.createdAt >= cutoff && o.mut,
    )
}
export async function writeOutbox(q: OutOp[]): Promise<void> {
    // 出站操作必须确认落盘后才可发送；配额/存储失败不能被当成 fire-and-forget。
    await browser.storage.local.set({ [OUTBOX_KEY]: q })
}
export async function readRejected(): Promise<Record<string, RejectedRecord>> {
    return await readObj<Record<string, RejectedRecord>>(REJECTED_KEY, {})
}
export async function writeRejected(r: Record<string, RejectedRecord>): Promise<void> {
    await setStorage({ [REJECTED_KEY]: r })
}
