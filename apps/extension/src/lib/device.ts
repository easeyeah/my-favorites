/**
 * A2 扩展侧基础设施（2026-11-17）：
 *  - 持久设备 ID（storage.local，首次生成）
 *  - 持久待发送操作队列（storage.local，SW 重启可恢复；A2-3）
 *  - 收件箱事件：先映射（/inbox/map）再处理（应用库 ID；A2-2）
 *  - 浏览器镜像操作执行（/browser/ops 拉取-执行-回执；A2-4 镜像模式 D20）
 *  - 监听循环保护：自己执行的移动不再触发收件箱处理（mirrorGuard）
 */
import { browser } from 'wxt/browser'
import {
    INBOX_FOLDER_TITLE,
    classifyBookmarkRoot,
    isBrowserPermanentFolderId,
    isVirtualBookmarkRootTitle,
    isVirtualLibraryFolderName,
} from '@mf/shared'
import { api, getConfig, saveConfig } from './api'
import { withBrowserExecutor } from './executor'
import { assertConnectionIdentity, type ConnectionIdentity } from './browser-write-pause'

const DEVICE_ID_KEY = 'mfDeviceId'
const PENDING_QUEUE_KEY = 'mfPendingOps'
const MIRROR_GUARD_KEY = 'mfMirrorGuard'

/** A2-1 持久设备 ID：每台设备安装唯一，永不复用其他设备的 */
export async function getDeviceId(opts: { register?: boolean } = {}): Promise<string> {
    const stored = (await browser.storage.local.get(DEVICE_ID_KEY))[DEVICE_ID_KEY] as string | undefined
    if (stored) return stored
    const id = crypto.randomUUID()
    await browser.storage.local.set({ [DEVICE_ID_KEY]: id })
    // 注册到服务端（失败不阻塞：后续请求会再注册）；身份绑定上报自己注册，不额外发隐式请求。
    if (opts.register !== false) {
        void api('/devices/register', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deviceId: id, label: navigator.userAgent.slice(0, 80) }),
        }).catch(() => undefined)
    }
    return id
}

/** D151：开关上报不得吞错，也不能把 api() 两次读配置拼成「旧地址 + 新令牌」。 */
export const DEVICE_SYNC_STATE_TIMEOUT_MS = 5000
let syncStateReports: Promise<unknown> = Promise.resolve()
export function reportDeviceSyncState(
    enabled: boolean,
    expected: ConnectionIdentity,
    signal?: AbortSignal,
): Promise<void> {
    const account = { serverUrl: expected.serverUrl, token: expected.token }
    const report = async (): Promise<void> => {
        signal?.throwIfAborted()
        await assertConnectionIdentity(account)
        const deviceId = await getDeviceId({ register: false })
        const current = await assertConnectionIdentity(account)
        if ((current.favoritesSync === true) !== enabled) throw new Error('sync_state_changed')
        const budget = AbortSignal.timeout(DEVICE_SYNC_STATE_TIMEOUT_MS)
        const requestSignal = signal ? AbortSignal.any([signal, budget]) : budget
        const res = await fetch(`${account.serverUrl.replace(/\/+$/, '')}/api/v1/devices/sync-state`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                ...(account.token ? { Authorization: `Bearer ${account.token}` } : {}),
            },
            body: JSON.stringify({ deviceId, enabled }),
            signal: requestSignal,
            credentials: 'omit',
            redirect: 'error',
            cache: 'no-store',
        })
        if (!res.ok) throw new Error(`device_sync_state_http_${res.status}`)
        const body = (await res.json()) as { ok?: unknown } | null
        requestSignal.throwIfAborted()
        if (body?.ok !== true) throw new Error('device_sync_state_invalid_response')
        const after = await assertConnectionIdentity(account)
        if ((after.favoritesSync === true) !== enabled) throw new Error('sync_state_changed')
    }
    // 已发起的 on 上报先落定，随后 off 才能成为服务端最后状态；迟到的 on 会因本地已关而拒绝。
    const run = syncStateReports.then(report, report)
    syncStateReports = run.catch(() => undefined)
    return run
}

// ---------- A2-3 持久待发送操作队列 ----------

export interface PendingOp {
    /** 幂等键：同 op+bookmark 只保留一份 */
    key: string
    kind: 'inbox_map'
    payload: { browserBookmarkId: string; url: string; title: string }
    status: 'pending' | 'done'
    attempts: number
    lastError?: string
    createdAt: number
}

async function readQueue(): Promise<PendingOp[]> {
    return ((await browser.storage.local.get(PENDING_QUEUE_KEY))[PENDING_QUEUE_KEY] as PendingOp[] | undefined) ?? []
}

async function writeQueue(q: PendingOp[]): Promise<void> {
    await browser.storage.local.set({ [PENDING_QUEUE_KEY]: q })
}

/** 待处理队列长度（D71 诊断用：收纳盒兜底清扫的门控不能只看服务端 count——卡在本机队列的条目还没映射到服务器） */
export async function pendingOpsCount(): Promise<number> {
    const q = await readQueue()
    return q.filter(o => o.status === 'pending').length
}

/** 入队（幂等：key 相同且 pending → 不重复） */
export async function enqueueOp(op: Omit<PendingOp, 'status' | 'attempts' | 'createdAt'>): Promise<void> {
    const q = await readQueue()
    if (q.some(o => o.key === op.key && o.status === 'pending')) return
    q.push({ ...op, status: 'pending', attempts: 0, createdAt: Date.now() })
    await writeQueue(q)
}

/**
 * 队列驱动：逐条执行，服务端确认成功才移除；失败保留待重试。
 * SW 重启后调用本函数即可恢复（队列在 storage.local 持久）。
 */
export async function drainQueue(): Promise<{ done: number; left: number }> {
    const deviceId = await getDeviceId()
    let done = 0
    for (;;) {
        const q = await readQueue()
        const next = q.find(o => o.status === 'pending')
        if (!next) return { done, left: 0 }
        try {
            if (next.kind === 'inbox_map') {
                await api('/inbox/map', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({
                        deviceId,
                        browserBookmarkId: next.payload.browserBookmarkId,
                        url: next.payload.url,
                        title: next.payload.title,
                    }),
                })
            }
            // 服务端确认成功 → 移除（完成即消失，重复事件被 key 幂等去重）
            await writeQueue((await readQueue()).filter(o => o.key !== next.key))
            done++
        } catch (err) {
            // 失败：保留 + 记录，本轮终止（离线时等下次唤醒重试）
            const q2 = await readQueue()
            await writeQueue(
                q2.map(o =>
                    o.key === next.key ? { ...o, attempts: o.attempts + 1, lastError: String(err).slice(0, 200) } : o,
                ),
            )
            return { done, left: (await readQueue()).filter(o => o.status === 'pending').length }
        }
    }
}

// ---------- A2-4 镜像操作执行（含监听循环保护） ----------

/** 镜像保护窗：自己执行的浏览器移动在窗口内不触发收件箱处理 */
async function withMirrorGuard<T>(fn: () => Promise<T>): Promise<T> {
    await browser.storage.local.set({ [MIRROR_GUARD_KEY]: Date.now() })
    try {
        return await fn()
    } finally {
        // 保留标记一小段时间（onMoved 事件异步到达）
        setTimeout(() => void browser.storage.local.remove(MIRROR_GUARD_KEY), 3000)
    }
}

export async function isMirrorMove(): Promise<boolean> {
    // D81 §3-D-4：已同步设备无镜像写入（引擎是唯一浏览器写入者），5s 时间窗保护整体退役——
    // 旧实现窗口内用户真实 move 被误抑制（收纳盒漏投递），超窗则保护失效（回环）
    const { favoritesSync } = await getConfig()
    if (favoritesSync) return false
    const t = (await browser.storage.local.get(MIRROR_GUARD_KEY))[MIRROR_GUARD_KEY] as number | undefined
    return t !== undefined && Date.now() - t < 5000
}

interface MirrorMovePayload {
    folderName?: string
    appFolderId?: string
    folderPath?: string[]
    folderRoot?: string
    url?: string
    title?: string
    order?: string[]
}

interface LibFolderRow {
    id: string
    name: string
    parent_id: string | null
    root?: string
    is_system_inbox?: number
}

interface FolderIdentityRow {
    browser_folder_id: string
    app_folder_id: string
    app_exists: boolean
}

const MIRROR_FOLDER_TITLE = 'mf-整理'
const SYNC_FOLDER_TITLE = 'my-favorites 同步'

const browserRootIdOf = (root: string | undefined): string => (root === 'other' ? '2' : '1')

async function otherBrowserRootId(): Promise<string> {
    const tree = await browser.bookmarks.getTree().catch(() => [])
    const top = tree[0]?.children ?? tree
    return top.some(n => n.id === '3') ? '3' : '2'
}

interface BookmarkIdentityRow {
    browser_bookmark_id: string
    app_bookmark_id: string
    app_exists: boolean
    folder_id?: string | null
}

/** 在真实浏览器根下按完整路径找/建业务目录。优先目录身份，永不创建 mf-整理。 */
async function ensureLibraryFolderOnBrowser(
    path: string[],
    root: string | undefined,
    folders?: LibFolderRow[],
    identities?: FolderIdentityRow[],
): Promise<string> {
    let parentId = browserRootIdOf(root)
    const names = path.map(n => n.trim()).filter(Boolean)
    if (names.length === 0) return parentId
    let libraryParentId: string | null = null
    for (const name of names) {
        const libFolder = folders?.find(
            f => f.name === name && (f.parent_id ?? null) === libraryParentId && f.is_system_inbox !== 1,
        )
        const children = await browser.bookmarks.getChildren(parentId)
        const boundId = libFolder
            ? identities?.find(i => i.app_folder_id === libFolder.id && i.app_exists)?.browser_folder_id
            : undefined
        const byIdentity = boundId ? children.find(n => n.id === boundId && !n.url) : undefined
        const existing = byIdentity ?? children.find(n => !n.url && n.title === name)
        parentId = existing?.id ?? (await browser.bookmarks.create({ parentId, title: name })).id
        libraryParentId = libFolder?.id ?? libraryParentId
    }
    return parentId
}

function folderPathFromLibrary(folders: LibFolderRow[], folderId: string): { path: string[]; root: string } | undefined {
    const byId = new Map(folders.map(f => [f.id, f]))
    const path: string[] = []
    let cur = byId.get(folderId)
    const seen = new Set<string>()
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        path.unshift(cur.name)
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
    }
    const row = byId.get(folderId)
    if (!row || path.length === 0) return undefined
    return { path, root: row.root === 'other' ? 'other' : 'bar' }
}

async function resolveMirrorDestination(
    target: string,
    payload: MirrorMovePayload | null,
    folders: LibFolderRow[] | undefined,
): Promise<string> {
    const appFolderId = payload?.appFolderId ?? (target.startsWith('app-folder:') ? target.slice('app-folder:'.length) : undefined)
    if (appFolderId && Array.isArray(folders)) {
        const resolved = folderPathFromLibrary(folders, appFolderId)
        if (resolved) {
            const identities = await loadFolderIdentities()
            return ensureLibraryFolderOnBrowser(resolved.path, resolved.root, folders, identities)
        }
    }
    if (payload?.folderPath?.length) {
        return ensureLibraryFolderOnBrowser(payload.folderPath, payload.folderRoot, folders)
    }
    const folderName = payload?.folderName ?? (target.startsWith('mf-folder:') ? target.slice('mf-folder:'.length) : '')
    if (folderName && Array.isArray(folders)) {
        const matched = uniqueLibraryFolderByName(folders, folderName)
        const resolved = matched ? folderPathFromLibrary(folders, matched.id) : undefined
        if (resolved) {
            const identities = await loadFolderIdentities()
            return ensureLibraryFolderOnBrowser(resolved.path, resolved.root, folders, identities)
        }
    }
    throw new Error(`mirror_destination_unresolved:${folderName || target}`)
}

function uniqueLibraryFolderByName(folders: LibFolderRow[], name: string): LibFolderRow | undefined {
    const hits = folders.filter(f => f.name === name && f.is_system_inbox !== 1)
    return hits.length === 1 ? hits[0] : undefined
}

function libraryRootNames(folders: LibFolderRow[]): Set<string> {
    return new Set(folders.filter(f => !f.parent_id && f.is_system_inbox !== 1).map(f => f.name))
}

async function loadLibraryFolders(): Promise<LibFolderRow[] | undefined> {
    return api<LibFolderRow[]>('/folders').catch(() => undefined)
}

async function loadFolderIdentities(): Promise<FolderIdentityRow[]> {
    const deviceId = await getDeviceId({ register: false })
    const result = await api<{ identities: FolderIdentityRow[] }>(
        `/browser/folder-identities?deviceId=${encodeURIComponent(deviceId)}`,
        {},
    ).catch(() => ({ identities: [] as FolderIdentityRow[] }))
    return result.identities ?? []
}

function resolveLibraryFolderForBrowserNode(
    node: { id: string; title?: string },
    folders: LibFolderRow[],
    identities: FolderIdentityRow[],
): LibFolderRow | undefined {
    const bound = identities.find(i => i.browser_folder_id === node.id && i.app_exists)
    if (bound) {
        const row = folders.find(f => f.id === bound.app_folder_id)
        if (row) return row
    }
    return uniqueLibraryFolderByName(folders, (node.title ?? '').trim())
}

/** 把浏览器目录放到库内完整路径下。只合并/搬家，不删书签叶子。 */
async function placeFolderAtLibraryPath(
    folder: { id: string; title?: string },
    libFolder: LibFolderRow,
    folders: LibFolderRow[],
): Promise<boolean> {
    const resolved = folderPathFromLibrary(folders, libFolder.id)
    if (!resolved || resolved.path.length === 0) return false
    const parentPath = resolved.path.slice(0, -1)
    const identities = await loadFolderIdentities()
    const parentId = await ensureLibraryFolderOnBrowser(parentPath, resolved.root, folders, identities)
    if (parentId === folder.id) return false
    await mergeFolderInto(folder.id, parentId, (folder.title ?? libFolder.name).trim())
    return true
}

/** 拉取并执行浏览器镜像操作（每条回执）。D81 §3-D-1：统一执行器排队（与同步引擎串行） */
export function runMirrorOps(): Promise<{
    executed: number
    failed: number
    cancelled: number
    reorderedNodes: number
}> {
    return withBrowserExecutor(runMirrorOpsInner)
}

async function runMirrorOpsInner(): Promise<{
    executed: number
    failed: number
    cancelled: number
    reorderedNodes: number
}> {
    const deviceId = await getDeviceId()
    let executed = 0
    let failed = 0
    let cancelled = 0
    let reorderedNodes = 0
    let ops: Array<{
        id: number
        op: string
        browser_bookmark_id: string | null
        target_browser_parent_id: string | null
        payload: MirrorMovePayload | null
    }>
    try {
        ops = (await api<{ ops: typeof ops }>(`/browser/ops?deviceId=${encodeURIComponent(deviceId)}`, {})).ops
        // D72 诊断：镜像拉取可见化（间歇性「节点滞留收纳盒」定位用）
        console.log(`[mirror] fetched ${ops.length} ops (device ${deviceId.slice(0, 8)})`)
        for (const o of ops) {
            console.log(`[mirror] op ${o.id} ${o.op} → ${o.target_browser_parent_id ?? '(无目标)'}`)
        }
    } catch (err) {
        console.log(`[mirror] fetch failed: ${String(err).slice(0, 80)}`)
        return { executed: 0, failed: 0, cancelled: 0, reorderedNodes: 0 } // 服务端不可达：下次再试
    }
    // D46：总开关状态决定旧镜像操作的处置（循环外读一次）
    const { favoritesSync = false, syncDeleteToBrowser = false } = await getConfig()
    // D81 §3-D-4（D80 Tier2-D）：已同步设备停发镜像 ops——服务端不再入队（device.sync_enabled），
    // 存量积压一律终结（含 remove/create），浏览器写入由同步引擎单一执行器负责。
    if (favoritesSync) {
        for (const o of ops) {
            await api(`/browser/ops/${o.id}/result`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status: 'cancelled', error: 'superseded_by_full_sync' }),
            }).catch(() => undefined)
            cancelled++
        }
        return { executed: 0, failed: 0, cancelled, reorderedNodes: 0 }
    }
    let folders: LibFolderRow[] | undefined
    if (ops.some(o => o.op === 'move')) {
        folders = await api<LibFolderRow[]>('/folders').catch(() => undefined)
    }
    for (const o of ops) {
        try {
            // 总开关开启时，放置/排序由同步引擎负责——旧镜像 move/reorder 操作直接终结，
            // 避免两套机制互相搬动同一节点（引擎每 tick 会按库状态收敛，结果一致且更完整）
            if (favoritesSync && (o.op === 'move' || o.op === 'reorder')) {
                await api(`/browser/ops/${o.id}/result`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ status: 'cancelled', error: 'superseded_by_full_sync' }),
                })
                cancelled++
                continue
            }
            const moveTarget = o.target_browser_parent_id ?? ''
            if (
                o.op === 'move' &&
                o.browser_bookmark_id &&
                (moveTarget.startsWith('app-folder:') || moveTarget.startsWith('mf-folder:'))
            ) {
                await withMirrorGuard(async () => {
                    const targetParent = await resolveMirrorDestination(moveTarget, o.payload, folders)
                    const node = await browser.bookmarks.get(o.browser_bookmark_id!).catch(() => [])
                    if (node[0]) {
                        await browser.bookmarks.move(o.browser_bookmark_id!, { parentId: targetParent })
                    }
                })
            } else if (o.op === 'reorder') {
                // D45：按管理台顺序就地重排——书签可能在自己的浏览器原生文件夹（导入而来），
                // 也可能在 mf-整理 镜像文件夹（归位移动而来）。一律「不搬家」：按各节点
                // 实际所在父文件夹分组，在组内按管理台顺序移到连续位次（置顶/新入库在前，
                // 未映射书签顺延其后）。绝不预建镜像文件夹（旧实现空跑也会建出空壳）。
                const order = o.payload?.order ?? []
                if (order.length > 0) {
                    const moved = await withMirrorGuard(async () => {
                        const seenPerParent = new Map<string, number>()
                        let n = 0
                        for (const nodeId of order) {
                            if (!nodeId) continue
                            const node = (await browser.bookmarks.get(nodeId).catch(() => []))[0]
                            const parentId = node?.parentId
                            if (!parentId || node?.url === undefined) continue // 仅书签叶子
                            const idx = seenPerParent.get(parentId) ?? 0
                            seenPerParent.set(parentId, idx + 1)
                            await browser.bookmarks.move(nodeId, { parentId, index: idx })
                            n++
                        }
                        return n
                    })
                    reorderedNodes += moved
                }
            } else if (o.op === 'remove' && o.browser_bookmark_id) {
                // D44 受控镜像删除（D46 起并入总开关）：未开启同步 → 显式回执 cancelled
                //（不留 pending：否则日后开启会「补删」历史删除，违背当时用户意图）
                if (!favoritesSync && !syncDeleteToBrowser) {
                    await api(`/browser/ops/${o.id}/result`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ status: 'cancelled', error: 'sync_delete_disabled' }),
                    })
                    cancelled++
                    continue
                }
                await withMirrorGuard(async () => {
                    const node = (await browser.bookmarks.get(o.browser_bookmark_id!).catch(() => []))[0]
                    // 只删书签叶子；节点已不存在视为已删（幂等），文件夹形态身份异常则不动
                    if (node?.url) await browser.bookmarks.remove(o.browser_bookmark_id!)
                })
            }
            await api(`/browser/ops/${o.id}/result`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status: 'done' }),
            })
            executed++
        } catch (err) {
            failed++
            void api(`/browser/ops/${o.id}/result`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ status: 'failed', error: String(err).slice(0, 200) }),
            }).catch(() => undefined)
        }
    }
    await pruneEmptyMirrorFolders().catch(err => {
        console.warn('[mirror] prune failed', err)
        return 0
    })
    return { executed, failed, cancelled, reorderedNodes }
}

async function moveChildren(fromId: string, toId: string): Promise<void> {
    const children = await browser.bookmarks.getChildren(fromId).catch(() => [])
    for (const child of children) {
        await browser.bookmarks.move(child.id, { parentId: toId }).catch(() => undefined)
    }
}

async function mergeFolderInto(fromId: string, toParentId: string, title: string): Promise<void> {
    const siblings = await browser.bookmarks.getChildren(toParentId).catch(() => [])
    const existing = siblings.find(n => !n.url && n.id !== fromId && n.title === title)
    if (existing) {
        await moveChildren(fromId, existing.id)
        const leftover = await browser.bookmarks.getChildren(fromId).catch(() => [])
        if (leftover.length === 0) await browser.bookmarks.removeTree(fromId).catch(() => undefined)
        return
    }
    await browser.bookmarks.move(fromId, { parentId: toParentId }).catch(() => undefined)
}

/**
 * D233 返工：永久根只认 Chromium id `0/1/2/3`。
 * 栏上的业务目录即使叫「收藏夹」也不得拆开。处理过程目录按库路径归位，禁止摊到书签栏。
 * 不删除书签叶子。同步开关关闭时也要跑。
 */
export async function pruneEmptyMirrorFolders(): Promise<number> {
    let pruned = 0
    const isEmptyFolder = async (id: string): Promise<boolean> =>
        (await browser.bookmarks.getChildren(id).catch(() => [])).length === 0

    const removeIfEmpty = async (id: string): Promise<boolean> => {
        if (!(await isEmptyFolder(id))) return false
        await browser.bookmarks.removeTree(id).catch(() => undefined)
        pruned++
        return true
    }

    const relocateOtherRootCopies = async (parentId: string): Promise<void> => {
        const children = await browser.bookmarks.getChildren(parentId).catch(() => [])
        for (const n of children) {
            if (n.url || isBrowserPermanentFolderId(n.id) || !(n.title ?? '').trim()) continue
            if (classifyBookmarkRoot({ title: n.title }) !== 'other') continue
            const destRoot = await otherBrowserRootId()
            if (n.id === destRoot) continue
            await moveChildren(n.id, destRoot)
            await removeIfEmpty(n.id)
        }
    }

    const removeEmptyVirtualShells = async (parentId: string): Promise<void> => {
        const children = await browser.bookmarks.getChildren(parentId).catch(() => [])
        for (const n of children) {
            if (n.url || isBrowserPermanentFolderId(n.id) || !(n.title ?? '').trim()) continue
            if (!isVirtualBookmarkRootTitle(n.title, 0) && !isVirtualLibraryFolderName(n.title)) continue
            await removeIfEmpty(n.id)
        }
    }

    await relocateOtherRootCopies('1')
    await relocateOtherRootCopies('2')
    await removeEmptyVirtualShells('1')
    await removeEmptyVirtualShells('2')

    const barChildren = await browser.bookmarks.getChildren('1').catch(() => [])
    const syncRoot = barChildren.find(n => !n.url && n.title === SYNC_FOLDER_TITLE)
    if (syncRoot) await removeIfEmpty(syncRoot.id)

    const folders = await loadLibraryFolders()
    const identities = folders ? await loadFolderIdentities() : []
    const mirrorRoot = (await browser.bookmarks.getChildren('1').catch(() => [])).find(
        n => !n.url && n.title === MIRROR_FOLDER_TITLE,
    )
    if (mirrorRoot && folders) {
        const children = await browser.bookmarks.getChildren(mirrorRoot.id).catch(() => [])
        for (const child of children) {
            if (child.url) {
                const untidy = await ensureLibraryFolderOnBrowser(['未整理'], 'bar', folders, identities)
                await browser.bookmarks.move(child.id, { parentId: untidy }).catch(() => undefined)
                continue
            }
            const libFolder = resolveLibraryFolderForBrowserNode(child, folders, identities)
            if (!libFolder) continue
            await placeFolderAtLibraryPath(child, libFolder, folders)
        }
        await removeIfEmpty(mirrorRoot.id)
    }

    await repairFlattenedBarFolders(folders, identities)
    return pruned
}

async function loadBookmarkIdentities(): Promise<BookmarkIdentityRow[]> {
    const deviceId = await getDeviceId({ register: false })
    const result = await api<{ identities: BookmarkIdentityRow[] }>(
        `/browser/identities?deviceId=${encodeURIComponent(deviceId)}`,
        {},
    ).catch(() => ({ identities: [] as BookmarkIdentityRow[] }))
    return result.identities ?? []
}

function isLibraryRootFolder(folder: LibFolderRow): boolean {
    return !folder.parent_id && folder.is_system_inbox !== 1
}

/**
 * 把误摊到书签栏的目录收回库内完整路径。
 * 先认目录身份；同名不再作为放弃理由。栏上不是库内根目录的文件夹，
 * 把书签按书签身份送回各自原目录，避免同名合并后无法拆开。
 */
async function repairFlattenedBarFolders(
    folders: LibFolderRow[] | undefined,
    identities: FolderIdentityRow[],
): Promise<void> {
    if (!folders) return
    const bookmarkIdentities = await loadBookmarkIdentities()
    const bookmarkFolderByBrowserId = new Map(
        bookmarkIdentities
            .filter(i => i.app_exists && i.folder_id)
            .map(i => [i.browser_bookmark_id, i.folder_id!]),
    )
    const rootIds = new Set(folders.filter(isLibraryRootFolder).map(f => f.id))
    const rootNames = libraryRootNames(folders)

    const dissolveBarFolder = async (folder: { id: string; title?: string }): Promise<void> => {
        const children = await browser.bookmarks.getChildren(folder.id).catch(() => [])
        for (const child of children) {
            if (child.url) {
                const folderId = bookmarkFolderByBrowserId.get(child.id)
                const resolved = folderId ? folderPathFromLibrary(folders, folderId) : undefined
                if (!resolved) continue
                const dest = await ensureLibraryFolderOnBrowser(resolved.path, resolved.root, folders, identities)
                if (dest !== folder.id) await browser.bookmarks.move(child.id, { parentId: dest }).catch(() => undefined)
                continue
            }
            const libFolder = resolveLibraryFolderForBrowserNode(child, folders, identities)
            if (libFolder) await placeFolderAtLibraryPath(child, libFolder, folders)
        }
        const leftover = await browser.bookmarks.getChildren(folder.id).catch(() => [])
        if (leftover.length === 0) await browser.bookmarks.removeTree(folder.id).catch(() => undefined)
    }

    const barChildren = await browser.bookmarks.getChildren('1').catch(() => [])
    const candidates = barChildren.filter(n => {
        const title = (n.title ?? '').trim()
        if (n.url || !title || isBrowserPermanentFolderId(n.id)) return false
        if (title === MIRROR_FOLDER_TITLE || title === SYNC_FOLDER_TITLE) return false
        if (title === INBOX_FOLDER_TITLE || title === '收纳盒') return false
        const libFolder = resolveLibraryFolderForBrowserNode(n, folders, identities)
        if (libFolder && rootIds.has(libFolder.id)) return false
        if (!libFolder) {
            const nameHits = folders.filter(f => f.name === title && f.is_system_inbox !== 1)
            if (nameHits.length === 0) return false
            if (rootNames.has(title) && nameHits.length === 1 && isLibraryRootFolder(nameHits[0]!)) return false
        }
        return true
    })
    candidates.sort((a, b) => {
        const depth = (node: { id: string; title?: string }) => {
            const lib = resolveLibraryFolderForBrowserNode(node, folders, identities)
            return lib ? (folderPathFromLibrary(folders, lib.id)?.path.length ?? 99) : 99
        }
        return depth(b) - depth(a)
    })
    for (const child of candidates) {
        const libFolder = resolveLibraryFolderForBrowserNode(child, folders, identities)
        if (libFolder?.parent_id) {
            await placeFolderAtLibraryPath(child, libFolder, folders)
            continue
        }
        await dissolveBarFolder(child)
    }
}
