/**
 * background service worker —— 收件箱监听（F1.5）、右键收藏、埋点
 * MV3 约束：bookmarks 事件可唤醒 SW；所有监听注册必须包在 defineBackground 内
 * （构建期 WXT 用 mock browser 导入本模块提取 manifest，顶层 API 调用会报 not implemented）。
 */
import { browser } from 'wxt/browser'
import { INBOX_FOLDER_TITLE } from '@mf/shared'
import { api, fetchWeeklyReport, getConfig, getServerNotifyStyle, saveConfig, sendEvent } from '../src/lib/api'
import type { BookmarkDto, ExtensionConfig, SuggestDto } from '../src/lib/api'
import { decidePrivacy } from '../src/lib/privacy'
import { drainQueue, pendingOpsCount, enqueueOp, getDeviceId, isMirrorMove, runMirrorOps } from '../src/lib/device'
import {
    getSyncInfo,
    markSyncError,
    pauseForReimport,
    runSyncTick,
    scheduleSyncTick,
    setFavoritesSync,
    startEventStream,
} from '../src/lib/sync'
import { reconcileInboxMaterials } from '../src/lib/inbox-material'
import { withBrowserExecutor } from '../src/lib/executor'
import {
    isBrowserWritePaused,
    isBrowserWritePausedError,
    releaseBrowserWritePause,
    withBrowserWriteActivity,
    type ConnectionIdentity,
} from '../src/lib/browser-write-pause'
import { createSuggestCache, SUGGEST_CACHE_KEY, type SuggestCacheStore } from '../src/lib/suggest-cache'

const MENU_SAVE_ID = 'mf-save'
const MENU_INBOX_ID = 'mf-save-inbox'
const MENU_SNAPSHOT_ID = 'mf-snapshot'
const MENU_MATERIAL_ID = 'mf-save-material'
/** 浏览器书签栏收纳盒文件夹名（D36；与服务端 /inbox/setup 同名） */
const INBOX_TITLE = INBOX_FOLDER_TITLE

/** 页内轻提示（原型 02：收藏完成后的页面内 toast，非弹窗）。
 * executeScript func 不可引用外部闭包 → 自包含实现；撤销经 runtime 消息回后台（token 不进页面）。 */
function toastInPage(title: string, folderName: string, bookmarkId: string, duplicate?: boolean): void {
    try {
        const old = document.getElementById('mf-save-toast')
        old?.remove()
        const el = document.createElement('div')
        el.id = 'mf-save-toast'
        el.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;align-items:center;gap:10px;' +
            "background:#1c1c1f;color:#f3f4f6;padding:10px 14px;border-radius:12px;font:13px/1.5 -apple-system,'PingFang SC',sans-serif;" +
            'box-shadow:0 8px 24px rgba(0,0,0,.25);max-width:360px'
        const text = document.createElement('span')
        // 重复收藏命中既有书签：不提供「撤销」（撤销会删掉早已存在的旧收藏，超出用户直觉）
        text.innerHTML = duplicate
            ? `🔁 已收藏过（未重复）· <b style="color:#a5b4fc"></b>`
            : `✅ 已收藏到 <b style="color:#a5b4fc"></b>`
        ;(text.querySelector('b') as HTMLElement).textContent = folderName
        if (duplicate) {
            el.append(text)
            document.documentElement.append(el)
            setTimeout(() => el.remove(), 4000)
            void title
            void bookmarkId
            return
        }
        const undo = document.createElement('button')
        undo.textContent = '撤销'
        undo.style.cssText =
            'border:1px solid #4b5563;background:transparent;color:#d1d5db;border-radius:8px;padding:3px 10px;cursor:pointer;font-size:12px'
        undo.onclick = () => {
            void chrome.runtime.sendMessage({ type: 'undo-bookmark', bookmarkId })
            el.remove()
        }
        el.append(text, undo)
        document.documentElement.append(el)
        setTimeout(() => el.remove(), 4000)
    } catch {
        // 受限页面静默（chrome:// 等无法注入）
    }
    void title
}

function materialToastInPage(title: string, ok: boolean, detail: string): void {
    try {
        const old = document.getElementById('mf-material-toast')
        old?.remove()
        const el = document.createElement('div')
        el.id = 'mf-material-toast'
        el.style.cssText =
            'position:fixed;right:16px;bottom:16px;z-index:2147483647;max-width:360px;' +
            "background:#1c1c1f;color:#f3f4f6;padding:10px 14px;border-radius:12px;font:13px/1.5 -apple-system,'PingFang SC',sans-serif;" +
            'box-shadow:0 8px 24px rgba(0,0,0,.25)'
        const text = document.createElement('span')
        text.textContent = ok ? `资料已保存：${title}` : `资料保存失败：${detail}`
        el.append(text)
        document.documentElement.append(el)
        setTimeout(() => el.remove(), 5000)
    } catch {
        /* 受限页面静默 */
    }
    void title
}

interface PageCapture {
    title: string
    description: string | null
    favicon: string | null
    text: string | null
    ogImage: string | null
}

/** 在页面内执行的自包含捕获（executeScript func 不可引用外部闭包） */
function captureInPage(): PageCapture {
    const meta = (sel: string): string | null =>
        (document.querySelector(sel) as HTMLMetaElement | null)?.content ?? null
    const description = meta('meta[name="description"]') ?? meta('meta[property="og:description"]')
    const favicon = (document.querySelector('link[rel~="icon"]') as HTMLLinkElement | null)?.href ?? null
    // D61 资料库：og:image 作为视频封面/文章封面/图片主图线索（绝对 URL 上行，服务端 server_fetch 落盘）
    const ogRaw = meta('meta[property="og:image"]') ?? meta('meta[name="twitter:image"]')
    let ogImage: string | null = null
    if (ogRaw) {
        try {
            ogImage = new URL(ogRaw, location.href).toString()
        } catch {
            ogImage = null
        }
    }
    const root = document.querySelector('article') ?? document.body
    const text = (root?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 20000)
    return { title: document.title, description, favicon, text, ogImage }
}

async function saveFromTab(
    tab: chrome.tabs.Tab | undefined,
    overrideUrl?: string,
    opts: { folderId?: string; note?: string; snapshot?: boolean; userChoice?: boolean; titleHint?: string } = {},
): Promise<{ saved: boolean; bookmarkId?: string; folderName?: string } | null> {
    if (!tab?.id) return null
    const url = overrideUrl ?? tab.url
    if (!url || !/^https?:/.test(url)) return null
    // D136：右键收藏【链接】时目标页并未打开——不能拿当前标签页的正文/标题/快照冒充目标页
    // （此前隐私判定用链接 URL、捕获却读当前页，标题/正文来自错误页面）。链接上下文只存元数据，
    // 正文由服务端后续抓取/资料候选链路按目标 URL 补齐。
    const isLinkContext = Boolean(overrideUrl && tab.url && overrideUrl !== tab.url)

    // A1-2 隐私前置校验：在读取正文【前】判定（规则未加载 → 保守禁止，仅元数据）
    const readDecision = await decidePrivacy('read_content', url)
    let capture: PageCapture | null = null
    if (readDecision.allowed && !isLinkContext) {
        // 就地捕获（通道A：用户正在页面上，登录墙/内网/反爬全覆盖）
        // D97：优先 Readability 文件注入——MV3 隔离世界禁 eval，库代码不能经 func 序列化；
        // 未列出脚本写 data-mf-capture 属性回传，第二步 func 注入读取；失败回退 legacy func（innerText 全页兜底）
        try {
            await browser.scripting.executeScript({
                target: { tabId: tab.id },
                files: ['/capture-extractor.js'],
            })
            const [reader] = await browser.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => document.documentElement.getAttribute('data-mf-capture'),
            })
            const raw = (reader?.result as string | null) ?? null
            if (raw) capture = JSON.parse(raw) as PageCapture
        } catch {
            // 文件注入失败（受限页面/旧构建）：回退 legacy
        }
        if (!capture) {
            try {
                const [injection] = await browser.scripting.executeScript({
                    target: { tabId: tab.id },
                    func: captureInPage,
                })
                capture = (injection?.result as PageCapture | null) ?? null
            } catch {
                // 受限页面（chrome:// 等）：仅存元数据
            }
        }
        // 回收回传属性（best effort，失败不影响主流程）
        try {
            await browser.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => document.documentElement.removeAttribute('data-mf-capture'),
            })
        } catch {
            /* 清理失败静默 */
        }
    }

    const created = await api<BookmarkDto & { suggest?: { folderPath?: string[] }; materialized?: boolean }>(
        '/bookmarks',
        {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                url,
                title: capture?.title || (isLinkContext ? opts.titleHint || url : tab.title || url),
                ...(opts.folderId ? { folderId: opts.folderId } : {}),
                ...(opts.note ? { description: opts.note } : {}),
                ...(opts.userChoice ? { userChoice: true } : {}),
            }),
        },
    )
    void sendEvent('bookmark_saved')
    lastSavedBookmarkId = created.id

    // A1-2 上传前二次校验：上传【前】判定（禁止"先上传，再由服务端补校验"）
    if (capture) {
        const uploadDecision = await decidePrivacy('upload_content', url)
        if (uploadDecision.allowed) {
            void api('/content/capture', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    bookmarkId: created.id,
                    l2Text: capture.text,
                    description: capture.description,
                    faviconDataUrl: capture.favicon,
                    ...(capture.ogImage ? { ogImage: capture.ogImage } : {}),
                }),
            }).catch(() => undefined)
        }
    }

    // 原型 02：收藏完成后的页内轻提示（含撤销）。D91：命中已转资料的隐藏行 → 提示已在资料库
    const folderName = (created as { materialized?: boolean }).materialized
        ? '已在资料库'
        : opts.folderId
          ? ((await api<Array<{ id: string; name: string }>>('/folders', {}).catch(() => [])).find(
                f => f.id === opts.folderId,
            )?.name ?? '收藏夹')
          : ((created as { suggest?: { folderPath?: string[] } }).suggest?.folderPath?.join(' / ') ||
                '收纳盒 · AI 自动归类中')
    try {
        await browser.scripting.executeScript({
            target: { tabId: tab.id },
            func: toastInPage,
            args: [created.title, folderName, created.id, Boolean(created.duplicate)],
        })
    } catch {
        // 受限页面静默
    }

    // 原型 02 变体 A：「同时保存页面快照」开关（默认开）；链接上下文不快照（当前页 ≠ 目标页）
    if (opts.snapshot && !isLinkContext) {
        void snapshotById(tab, created.id).catch(() => undefined)
    }

    return { saved: !created.duplicate, bookmarkId: created.id, folderName }
}

interface InboxInfo {
    serverId: string
    extId: string
}

/** 确保两端收纳盒存在：服务器目录 + 浏览器同名文件夹（D36 改名 + 原型 07 位置可调：书签栏/其他书签） */
function ensureInboxFolder(): Promise<InboxInfo> {
    return withBrowserWriteActivity(ensureInboxFolderInner)
}

async function ensureInboxFolderInner(): Promise<InboxInfo> {
    const server = await api<{ id: string }>('/inbox/setup', { method: 'POST' })
    // D151：setup 的改名/换父/补建也是浏览器写者；网络在锁外，真正出队时执行器再次查持久闸。
    return withBrowserExecutor(async () => {
        const { inboxExtId, inboxParent } = await getConfig()
        const parentId = inboxParent === '2' ? '2' : '1'
        if (inboxExtId) {
            const node = await browser.bookmarks.get(inboxExtId).catch(() => [])
            if (node[0]) {
                // D36：老安装的「📥 自动整理」在下次 setup 时改名为「📥 收纳盒」
                if (node[0].title !== INBOX_TITLE) {
                    await browser.bookmarks.update(inboxExtId, { title: INBOX_TITLE })
                }
                // 原型 07：投递口位置切换（书签栏 ↔ 其他书签）
                if (node[0].parentId !== parentId) {
                    await browser.bookmarks.move(inboxExtId, { parentId })
                }
                return { serverId: server.id, extId: inboxExtId }
            }
        }
        const created = await browser.bookmarks.create({ parentId, title: INBOX_TITLE })
        await saveConfig({ inboxExtId: created.id })
        return { serverId: server.id, extId: created.id }
    })
}

/** 两个「丢入收纳盒」入口共用完整写活动，pause 也要等在网络途中的收藏停稳。 */
function saveIntoInbox(url: string, title: string): Promise<BookmarkDto> {
    return withBrowserWriteActivity(async () => {
        const inbox = await ensureInboxFolderInner()
        const created = await api<BookmarkDto>('/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url, title, folderId: inbox.serverId }),
        })
        await withBrowserExecutor(async () => {
            const { inboxExtId } = await getConfig()
            if (inboxExtId) {
                await browser.bookmarks.create({
                    parentId: inboxExtId, title: created.title, url: created.url_canonical,
                })
            }
        })
        return created
    })
}

let lastSavedBookmarkId: string | null = null

// D133：建议缓存逻辑在 lib/suggest-cache.ts（注入缝可单测）；此处只装配 browser/api 依赖。
// '/bookmarks/suggest' 路径契约锁见 src/lib/suggest-contract.test.ts（读本文件）。
const getSuggestCached = createSuggestCache({
    request: (url, title, signal) =>
        api<SuggestDto>('/bookmarks/suggest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url, title }),
            signal,
        }),
    load: async () => {
        const raw = await browser.storage.local.get(SUGGEST_CACHE_KEY)
        const value = raw[SUGGEST_CACHE_KEY]
        return value && typeof value === 'object' && !Array.isArray(value) ? (value as SuggestCacheStore) : {}
    },
    save: cache => browser.storage.local.set({ [SUGGEST_CACHE_KEY]: cache }),
})

/** 就地捕获当前标签页 MHTML（A4-3 base64 解码；隐私校验由调用方完成） */
async function captureTabMhtml(tabId: number): Promise<ArrayBuffer | null> {
    return new Promise<ArrayBuffer | null>(resolve => {
        // wxt/browser shim 未实现 pageCapture，直接用 chrome 命名空间
        const pageCapture = (
            globalThis as unknown as {
                chrome: {
                    pageCapture: { captureMHTML: (opts: { tabId: number }, cb: (data?: string) => void) => void }
                }
            }
        ).chrome.pageCapture
        pageCapture.captureMHTML({ tabId }, (data?: string) => {
            if (!data) return resolve(null)
            // A4-3：Chrome/Edge captureMHTML 返回 base64 编码字符串（非原始 MHTML 文本）。
            // 直接 new Blob([data]) 会把 base64 字符当 UTF-8 字节存 → 文件损坏。
            // 正确路径：atob 解码为字节。若返回的已是明文 MHTML（未来规范变化），探测失败则按原文。
            try {
                const bin = atob(data)
                const bytes = new Uint8Array(bin.length)
                for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
                const head = new TextDecoder('latin1').decode(bytes.slice(0, 200))
                if (/content-type:\s*multipart|mime-version/i.test(head)) {
                    resolve(bytes.buffer)
                } else {
                    // 解码后不像 MHTML → 原文可能是明文（旧实现兼容）
                    resolve(new Blob([data]).arrayBuffer())
                }
            } catch {
                resolve(new Blob([data]).arrayBuffer())
            }
        })
    })
}

/** 对已收藏书签就地快照（popup 快照开关 / 右键菜单） */
async function snapshotById(tab: chrome.tabs.Tab | undefined, bookmarkId: string): Promise<boolean> {
    if (!tab?.id) return false
    // A1-2 快照前校验：隐私页面禁止 captureMHTML（读取行为本身就是敏感动作）
    const snapDecision = await decidePrivacy('snapshot', tab.url ?? '')
    if (!snapDecision.allowed) return false
    const mhtml = await captureTabMhtml(tab.id)
    if (!mhtml) return false
    const { uploadSnapshot, sendEvent: ev } = await import('../src/lib/api')
    await uploadSnapshot(bookmarkId, mhtml)
    void ev('snapshot_created')
    return true
}

/** F2.4 一键快照：pageCapture 原生 MHTML → 上传（先确保书签已收藏） */
async function snapshotCurrentTab(tab: chrome.tabs.Tab | undefined): Promise<{ ok: boolean }> {
    if (!tab?.id) return { ok: false }
    const save = await saveFromTab(tab)
    if (!save) return { ok: false }
    // 收藏已存在（重复）时拿不到新建 id → 先按 URL 反查
    let bookmarkId = save.bookmarkId ?? lastSavedBookmarkId
    if (!bookmarkId && tab.url) {
        // 按URL 精确查重（服务端索引命中，不拉列表遍历）
        try {
            const lookup = await api<{ found: boolean; bookmark?: { id: string } }>(
                `/bookmarks/by-url?url=${encodeURIComponent(tab.url)}`,
                {},
            )
            bookmarkId = lookup.found ? (lookup.bookmark?.id ?? null) : null
        } catch {
            bookmarkId = null
        }
    }
    if (!bookmarkId) return { ok: false }
    const ok = await snapshotById(tab, bookmarkId)
    return { ok }
}

// D46：F1.7「my-favorites 同步」单向补拷已退役——由收藏夹双向直接同步引擎（src/lib/sync.ts）取代。

// ---------- 收件箱监听（A2 改造：持久队列 + 身份映射 + 镜像） ----------

/** 事件入持久队列（A2-3：SW 重启不丢；A2-2：先映射再处理） */
async function onInboxEvent(childId: string): Promise<void> {
    const { inboxExtId } = await getConfig()
    if (!inboxExtId) return
    const node = await browser.bookmarks.get(childId).catch(() => [])
    const bm = node[0]
    if (!bm || bm.parentId !== inboxExtId || !bm.url) return
    // A2-5 循环保护：镜像执行引发的移动不再入队
    if (await isMirrorMove()) return
    await enqueueOp({
        key: `inbox_map:${childId}:${bm.url}`,
        kind: 'inbox_map',
        payload: { browserBookmarkId: childId, url: bm.url, title: bm.title ?? bm.url },
    })
    // D72：事件处理器内 SW 活跃，直接 flush（原 setTimeout 1.2s 在 SW 休眠时静默丢失，
    // 条目卡本机队列直到 1 分钟 alarm 兜底——用户窗口期内「管理台没数据」即此）。
    void flushInbox()
}

let flushTimer: ReturnType<typeof setTimeout> | null = null
function scheduleFlush(delayMs = 1200): void {
    if (flushTimer) clearTimeout(flushTimer)
    flushTimer = setTimeout(() => void flushInbox(), delayMs)
}

/** D72：flush 运行锁——MV3 的 setTimeout 在 SW 休眠时不可靠（定时器随 SW 死亡丢失，
 *  即时 flush 静默不执行），事件处理器内 SW 活跃，直接调用本函数可靠；锁防连续丢入并发重复 process。 */
let flushRunning = false

async function flushInbox(): Promise<void> {
    if (await isBrowserWritePaused()) return // D151：持久队列保留，临时停写期间不发起新归位
    if (flushRunning) {
        scheduleFlush(1500) // 已有 flush 在跑 → 稍后补一轮（幂等，漏不了）
        return
    }
    flushRunning = true
    try {
        await withBrowserWriteActivity(flushInboxInner)
    } catch (err) {
        if (!isBrowserWritePausedError(err)) throw err
    } finally {
        flushRunning = false
    }
}

/** 非核心通知单独限流；不占用整理/镜像的运行锁，不缓存任何账号的偏好。 */
let inboxNotificationRunning = false
async function notifyInboxSorted(count: number, account: Pick<ExtensionConfig, 'serverUrl' | 'token'>): Promise<void> {
    if (inboxNotificationRunning) return
    inboxNotificationRunning = true
    try {
        const style = await getServerNotifyStyle(account)
        if (style === null || style === 'silent') return
        // card 目前与 toast 相同：仅显示短暂归位角标，不承诺独立通知卡。
        await browser.action.setBadgeText({ text: `归位${count}` })
        setTimeout(() => {
            void browser.action
                .setBadgeText({ text: '' })
                .catch(() => console.warn('[notify] badge could not be cleared'))
        }, 5000)
    } catch {
        console.warn('[notify] completion notification could not be shown')
    } finally {
        inboxNotificationRunning = false
    }
}

async function flushInboxInner(): Promise<void> {
    // A2-2/A2-3：先把积压事件映射成应用库书签（服务端确认才出队）
    const drained = await drainQueue()
    // 映射完成后处理收件箱（应用库 ID）；带 deviceId 以生成镜像操作（A2-4）
    try {
        const deviceId = await getDeviceId()
        const notificationAccount = await getConfig()
        let movedCount = 0
        const inbox = await api<{ id: string }>('/inbox/setup', { method: 'POST' })
        const inboxItems = await api<Array<{ id: string }>>(`/bookmarks?folderId=${inbox.id}&limit=100`, {})
        if (inboxItems.length > 0) {
            const result = await api<{
                moved: Array<{ id: string; to: string }>
                left: Array<{ id: string; reason: string }>
            }>('/inbox/process', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ bookmarkIds: inboxItems.map(b => b.id), deviceId }),
            })
            if (result.moved.length > 0) {
                void sendEvent('inbox_auto_sorted', { count: result.moved.length })
                movedCount = result.moved.length
                // A2-4：立即执行镜像（把浏览器节点也移进对应目录）
                await runMirrorOps()
                // D72：归位后立即触发同步引擎（若开启）——镜像 move 在同步开启时会让位引擎
                //（superseded_by_full_sync），而引擎遍历豁免收纳盒子树，两边互相让位会让浏览器
                // 收纳盒节点永久滞留（用户实测「库里已归位、浏览器收纳盒还在」）。引擎按身份
                // 映射/URL 能找到节点并移入目标目录，这里主动踢一脚，不等 1 分钟 tick。
                const { favoritesSync } = await getConfig()
                if (favoritesSync) scheduleSyncTick(0)
            }
        }
        // A2-5：无论是否有移动，顺带执行可能积压的镜像操作
        await runMirrorOps()
        await reconcileInboxMaterials()
        // D71：成功即清失败痕迹（角标/记录）
        await browser.action.setBadgeText({ text: '' })
        await browser.storage.local.set({ mfInboxLastError: null })
        // 整理与镜像已经完成：偏好读取失败/超时不能阻塞核心流程或误标整理失败。
        if (movedCount > 0) void notifyInboxSorted(movedCount, notificationAccount)
    } catch (err) {
        if (isBrowserWritePausedError(err)) return // 在途归位遇到暂停，不回执未执行的镜像动作
        // 服务端不可达/未授权：事件留在持久队列，等下次唤醒（A2 验收：离线不丢操作）。
        // D71（D62 规范③）：失败必须可观测——角标 ⚠ + 原因落 storage（options 状态行展示），
        // 此前静默吞掉导致「浏览器收纳盒有条目、管理台空空如也」而用户毫不知情。
        const reason = String(err).slice(0, 200)
        await browser.storage.local.set({ mfInboxLastError: reason })
        void browser.action.setBadgeBackgroundColor({ color: '#d97706' })
        void browser.action.setBadgeText({ text: '!' })
    }
    void drained
}

/**
 * D57：收纳盒定时清扫兜底。即时 flush（丢入后 1.2s）可能因 MV3 SW 被杀 / 网络抖动 /
 * LLM 超时而静默失败，条目卡 pending；此函数由独立 alarm 周期调用，确保最终一定分类。
 * 用服务端 /inbox/count 门控（不依赖客户端 inboxExtId 是否失配、不会误建收纳盒）。
 */
async function maybeSweepInbox(): Promise<void> {
    try {
        await withBrowserWriteActivity(maybeSweepInboxInner)
    } catch (err) {
        if (!isBrowserWritePausedError(err)) console.warn('[inbox-sweep] failed:', String(err).slice(0, 200))
    }
}

async function maybeSweepInboxInner(): Promise<void> {
    try {
        const { count } = await api<{ count: number }>('/inbox/count', {})
        // D71 门控修复：卡在本机持久队列的条目还没映射到服务器（count=0），
        // 旧闸「count>0 才 flush」会让它们登录后也永久卡死——本机有积压同样要 flush。
        const pending = await pendingOpsCount()
        if (count > 0 || pending > 0) await flushInbox()
    } catch {
        // 服务端不可达：下个周期再试
    } finally {
        // D91：转换后服务端盒计数已归零，仍须收敛浏览器投递口，不能沿用 count>0 门控。
        await reconcileInboxMaterials()
    }
}

export default defineBackground((): void => {
    browser.runtime.onInstalled.addListener(details => {
        // 原型 02：右键菜单三条入口（收藏 / 收纳盒 / 快照）
        browser.contextMenus.create({
            id: MENU_SAVE_ID,
            title: '⭐ 收藏到 my-favorites…',
            contexts: ['page', 'link'],
        })
        browser.contextMenus.create({
            id: MENU_INBOX_ID,
            title: '📥 收藏到收纳盒（不想分类）',
            contexts: ['page', 'link'],
        })
        browser.contextMenus.create({
            id: MENU_SNAPSHOT_ID,
            title: '📸 给当前页拍快照',
            contexts: ['page'],
        })
        browser.contextMenus.create({
            id: MENU_MATERIAL_ID,
            title: '📚 收藏到资料',
            contexts: ['page', 'link'],
        })
        void sendEvent('install')
        // A1-2：安装即拉取隐私规则（服务端不可达时保留本地缓存；unknown/stale 一律保守拒绝敏感动作）
        void (async () => {
            const { syncPrivacyRules } = await import('../src/lib/privacy')
            await syncPrivacyRules()
        })()
        // 原型 01：安装引导（每设备一次；Aha 流程 = 导入 → 快整理 → 设为新标签页）
        if (details.reason === 'install') {
            void (async () => {
                const { onboarded } = await browser.storage.local.get(['onboarded'])
                if (!onboarded) {
                    await browser.storage.local.set({ onboarded: true })
                    void browser.tabs.create({ url: 'welcome.html' })
                }
            })()
        }
    })

    // 原型 02：Ctrl+Shift+S / Cmd+Shift+S 快速收藏
    browser.commands?.onCommand.addListener(command => {
        if (command !== 'quick-save') return
        void (async () => {
            try {
                const tab = (await browser.tabs.query({ active: true, currentWindow: true }))[0]
                await saveFromTab(tab)
            } catch (err) {
                // 离线/服务不可达：角标闪错提示（无页内权限时轻提示注入会失败，角标是唯一可达反馈）
                console.warn('[bg] quick-save failed:', String(err))
                void browser.action
                    .setBadgeText({ text: '×' })
                    .then(() => setTimeout(() => void browser.action.setBadgeText({ text: '' }), 4000))
            }
        })()
    })

    // F5.5 体检角标（留存钩子④；§10③ 正名：数据源是 /health-report 体检 JSON，无周报 job）：每日首次启动 SW 时检查一次
    void (async () => {
        // A1-2：每日首启刷新隐私规则（修订版本同步）
        const { syncPrivacyRules } = await import('../src/lib/privacy')
        await syncPrivacyRules().catch(() => undefined) // 服务不可达：保留本地缓存按超期判定，不让 SW 抛未处理拒绝
        const today = new Date().toISOString().slice(0, 10)
        const { reportReadDate } = await getConfig()
        if (reportReadDate === today) return
        const report = await fetchWeeklyReport()
        if (report && (report.findings.dead ?? 0) + (report.findings.suspect ?? 0) > 0) {
            await saveConfig({ reportReadDate: today })
            void browser.action.setBadgeText({
                text: `体检:${report.findings.dead ?? 0}死${report.findings.suspect ?? 0}疑`,
            })
            setTimeout(() => void browser.action.setBadgeText({ text: '' }), 10_000)
            void sendEvent('weekly_report_clicked', { via: 'badge' })
        }
    })()

    // 右键收藏（activeTab 已由用户点击授予 → 可就地捕获）
    browser.contextMenus.onClicked.addListener((info, tab) => {
        if (info.menuItemId === MENU_SAVE_ID) {
            void saveFromTab(tab, info.linkUrl ?? info.pageUrl ?? undefined, {
                titleHint: (info as { linkText?: string }).linkText,
            })
        } else if (info.menuItemId === MENU_INBOX_ID) {
            void (async () => {
                try {
                    const target = info.linkUrl ?? info.pageUrl ?? tab?.url
                    if (!target || !/^https?:/.test(target)) return
                    const created = await saveIntoInbox(
                        target, (info as { linkText?: string }).linkText || tab?.title || target,
                    )
                    void sendEvent('bookmark_saved')
                    if (tab?.id) {
                        await browser.scripting
                            .executeScript({
                                target: { tabId: tab.id },
                                func: toastInPage,
                                args: [created.title, '收纳盒（AI 自动归类）', created.id, Boolean(created.duplicate)],
                            })
                            .catch(() => undefined)
                    }
                } catch (err) {
                    console.warn('[bg] inbox save failed:', String(err))
                }
            })()
        } else if (info.menuItemId === MENU_SNAPSHOT_ID) {
            void snapshotCurrentTab(tab)
        } else if (info.menuItemId === MENU_MATERIAL_ID) {
            void (async () => {
                try {
                    const target = info.linkUrl ?? info.pageUrl ?? tab?.url
                    if (!target || !/^https?:/.test(target)) return
                    const created = await api<BookmarkDto>('/bookmarks', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ url: target, title: tab?.title ?? target }),
                    })
                    const result = await api<{ status: 'created' | 'already'; type: string }>(
                        '/materials/convert',
                        {
                            method: 'POST',
                            headers: { 'content-type': 'application/json' },
                            body: JSON.stringify({ bookmarkId: created.id }),
                        },
                    )
                    if (tab?.id) {
                        await browser.scripting.executeScript({
                            target: { tabId: tab.id },
                            func: materialToastInPage,
                            args: [created.title, true, result.type],
                        }).catch(() => undefined)
                    }
                } catch (err) {
                    const message = err instanceof Error ? err.message : String(err)
                    let detail = '请稍后重试'
                    if (message.includes('privacy_domain')) detail = '该页面受隐私规则保护'
                    else if (message.includes('insufficient_text') || message.includes('content_too_thin'))
                        detail = '未能提取到足够正文（页面可能以脚本渲染）'
                    else if (message.includes('crawl_failed')) detail = '页面抓取失败'
                    else if (message.includes('material_dismissed')) detail = '该资料已移出，可从资料页恢复'
                    else if (message.includes('bookmark_archived')) detail = '书签已归档'
                    else if (message.includes('invalid_url')) detail = '链接格式不受支持'
                    else if (message.includes('stale_candidate')) detail = '页面刚被整理，请重试'
                    if (tab?.id) {
                        await browser.scripting.executeScript({
                            target: { tabId: tab.id },
                            func: materialToastInPage,
                            args: [tab.title ?? info.linkUrl ?? info.pageUrl ?? '当前页面', false, detail],
                        }).catch(() => undefined)
                    }
                    console.warn('[bg] material save failed:', message)
                }
            })()
        }
    })

    browser.bookmarks.onCreated.addListener((_id, bookmark) => {
        void (async () => {
            if (await isMirrorMove()) return // A2-5：镜像执行不触发处理
            const { inboxExtId } = await getConfig()
            if (inboxExtId && bookmark.parentId === inboxExtId) {
                await onInboxEvent(bookmark.id)
            }
        })()
    })

    browser.bookmarks.onMoved.addListener((id, info) => {
        void (async () => {
            if (await isMirrorMove()) return // A2-5：镜像移动不触发处理（监听循环保护）
            const { inboxExtId } = await getConfig()
            if (inboxExtId && info.parentId === inboxExtId) {
                await onInboxEvent(id)
            }
            // A2-5：用户手动把书签移出镜像目录 → 记录用户手动归类（不自动移回）
            // 当前实现不处理移出场景的自动重排（用户手动优先），仅确保不误处理
        })()
    })

    // D46：书签任何变动（增删改移动）→ 防抖触发双向同步 tick（关闭时 runSyncTick 自动空转）
    const touchSync = () => void scheduleSyncTick()
    browser.bookmarks.onCreated.addListener(touchSync)
    browser.bookmarks.onMoved.addListener(touchSync)
    browser.bookmarks.onRemoved.addListener((id, info) => {
        touchSync()
        // D79：用户删盒内节点 = 取消「待分类」条目 → 服务端守卫取消（ifInbox）。
        // 否则库内条目仍在，D78 入口收敛会补建节点（僵尸复活）。已归位条目不走此路
        //（其节点在基线内，删除由引擎 diff 推送）；409=竞态窗口内已归位 → 交普通删除同步。
        void (async () => {
            try {
                const { inboxExtId } = await getConfig()
                if (!inboxExtId || info.parentId !== inboxExtId) return
                if (await isMirrorMove()) return // 镜像 remove（D44）不是用户取消
                const deviceId = await getDeviceId()
                const idn = await api<{ identities: Array<{ app_bookmark_id: string }> }>(
                    `/browser/identities?deviceId=${encodeURIComponent(deviceId)}&browserId=${encodeURIComponent(id)}`,
                    {},
                )
                const appId = idn.identities[0]?.app_bookmark_id
                if (!appId) return
                await api(`/bookmarks/${appId}?ifInbox=1`, { method: 'DELETE' }).catch((e: unknown) => {
                    if (!String(e).includes('not_in_inbox')) console.warn('[inbox-cancel]', String(e).slice(0, 100))
                })
            } catch (err) {
                console.warn('[inbox-cancel] failed:', String(err).slice(0, 100))
            }
        })()
    })
    browser.bookmarks.onChanged.addListener(touchSync)

    // D46：同步周期收敛；D57：收纳盒定时清扫兜底（独立于同步开关）
    browser.alarms.onAlarm.addListener(alarm => {
        // D74：mf-sync-kick = scheduleSyncTick 的一次性兜底 alarm（SW 休眠丢 setTimeout 时唤醒推送）
        // D81 §3-B：失败不再静默——runSyncTick 内部已写错误状态，外层兜底同样落 SyncInfo
        if (alarm.name === 'mf-sync-tick' || alarm.name === 'mf-sync-kick') {
            void runSyncTick().catch(err => void markSyncError(err))
        }
        if (alarm.name === 'mf-inbox-sweep') void maybeSweepInbox()
    })

    // A2-3：SW 每次启动恢复持久队列 + 镜像操作（内存队列丢失 ≠ 操作丢失）
    void (async () => {
        // D57：收纳盒定时清扫兜底 alarm（独立于同步开关，常驻）。暂停跨 SW 重启保留，
        // alarm 仍挂着以便临时租约过期后恢复；暂停期间不处理持久队列/镜像/资料撤下。
        if (!(await browser.alarms.get('mf-inbox-sweep'))) {
            await browser.alarms.create('mf-inbox-sweep', { periodInMinutes: 1 })
        }
        if (await isBrowserWritePaused()) return
        const drainResult = await drainQueue()
        if (drainResult.done > 0) {
            void flushInbox() // D72：SW 启动期活跃，直接 flush（原 setTimeout(0) 同样不可靠）
        }
        await runMirrorOps()
        void maybeSweepInbox() // 启动即补扫一遍（含上次 SW 被杀时卡 pending 的条目）
        // D46/D50：开关开着但告警/SSE 循环丢了（SW 重启、浏览器重启）→ 补挂 + 重连 + 延迟补一轮
        const { favoritesSync } = await getConfig()
        if (favoritesSync) {
            if (!(await browser.alarms.get('mf-sync-tick'))) {
                await browser.alarms.create('mf-sync-tick', { periodInMinutes: 1 })
            }
            startEventStream()
            scheduleSyncTick(15_000)
        }
    })().catch(err => {
        if (!isBrowserWritePausedError(err)) console.warn('[bg] resume failed:', String(err).slice(0, 200))
    })

    // ---------- 消息路由（popup/options → background） ----------
    browser.runtime.onMessage.addListener((msg: { type: string } & Record<string, unknown>, _sender, sendResponse) => {
        void (async () => {
            // 兜底：任何分支抛错（服务不可达等）必须回包，否则 popup 卡在"进行中"且 SW 未处理拒绝反复重启
            try {
                if (msg.type === 'save-current') {
                    const tab = (await browser.tabs.query({ active: true, currentWindow: true }))[0]
                    // 原型 02 变体 A：popup 指定目录 + 备注 + 快照开关
                    const opts = msg as { folderId?: string; note?: string; snapshot?: boolean; userChoice?: boolean }
                    sendResponse(
                        (await saveFromTab(tab, undefined, {
                            folderId: opts.folderId,
                            note: opts.note,
                            snapshot: opts.snapshot,
                            userChoice: opts.userChoice,
                        })) ?? { saved: false },
                    )
                } else if (msg.type === 'undo-bookmark') {
                    // 页内轻提示「撤销」：删除刚收藏的书签（用户手动动作，非 AI 代删——红线③不受影响）
                    const bookmarkId = (msg as { bookmarkId?: string }).bookmarkId
                    if (!bookmarkId) return sendResponse({ ok: false })
                    try {
                        await api(`/bookmarks/${bookmarkId}`, { method: 'DELETE' })
                        sendResponse({ ok: true })
                    } catch (err) {
                        sendResponse({ ok: false, error: String(err) })
                    }
                } else if (msg.type === 'save-to-inbox') {
                    const tab = (await browser.tabs.query({ active: true, currentWindow: true }))[0]
                    if (!tab?.url) return sendResponse({ saved: false })
                    const created = await saveIntoInbox(tab.url, tab.title ?? tab.url)
                    void sendEvent('bookmark_saved')
                    sendResponse({ saved: !created.duplicate })
                } else if (msg.type === 'setup-inbox') {
                    sendResponse(await ensureInboxFolder())
                } else if (msg.type === 'inbox-status') {
                    // D71：options 状态行数据源（待同步队列 + 上次失败原因）
                    const pending = await pendingOpsCount()
                    const { mfInboxLastError } = await browser.storage.local.get('mfInboxLastError')
                    sendResponse({ pending, lastError: (mfInboxLastError as string | null) ?? null })
                } else if (msg.type === 'sweep-inbox') {
                    // 原型 07「立即清扫」：手动触发整箱归位 + 镜像同步（与 D57 定时清扫同路径）
                    try {
                        const result = await withBrowserWriteActivity(async () => {
                            const deviceId = await getDeviceId()
                            const inbox = await ensureInboxFolderInner()
                            const items = await api<Array<{ id: string }>>(
                                `/bookmarks?folderId=${inbox.serverId}&limit=200`,
                                {},
                            )
                            const processed = items.length > 0
                                ? await api<{ moved: Array<{ id: string }> }>('/inbox/process', {
                                      method: 'POST',
                                      headers: { 'content-type': 'application/json' },
                                      body: JSON.stringify({ bookmarkIds: items.map(b => b.id), deviceId }),
                                  })
                                : { moved: [] }
                            await runMirrorOps()
                            return processed
                        })
                        if (result.moved.length > 0) {
                            void sendEvent('inbox_auto_sorted', { count: result.moved.length, via: 'manual_sweep' })
                        }
                        sendResponse({ moved: result.moved.length })
                    } catch (err) {
                        sendResponse({ moved: 0, error: String(err) })
                    }
                } else if (msg.type === 'reimport-pause' || msg.type === 'reimport-release') {
                    const { expected, leaseId, committed } = msg as unknown as {
                        expected: ConnectionIdentity
                        leaseId: string
                        committed?: boolean
                    }
                    if (msg.type === 'reimport-pause') await pauseForReimport(expected, leaseId)
                    else await releaseBrowserWritePause(expected, leaseId, committed === true)
                    sendResponse({ ok: true })
                } else if (msg.type === 'sync-set') {
                    // D46 总开关：开 = 立即全量对齐；关 = 停止引擎（浏览器数据保留）
                    try {
                        const info = await setFavoritesSync(msg.on === true)
                        sendResponse({ info })
                    } catch (err) {
                        sendResponse({ error: String(err).slice(0, 200) })
                    }
                } else if (msg.type === 'sync-now') {
                    try {
                        const info = await runSyncTick({ confirmDeletes: msg.confirmDeletes === true })
                        sendResponse({ info })
                    } catch (err) {
                        sendResponse({ error: String(err).slice(0, 200) })
                    }
                } else if (msg.type === 'sync-status') {
                    const { favoritesSync } = await getConfig()
                    sendResponse({ on: favoritesSync === true, info: await getSyncInfo() })
                } else if (msg.type === 'snapshot-current') {
                    const tab = (await browser.tabs.query({ active: true, currentWindow: true }))[0]
                    sendResponse(await snapshotCurrentTab(tab))
                } else if (msg.type === 'popup-suggest') {
                    const payload = msg as { url?: string; title?: string }
                    if (!payload.url) return sendResponse({ error: 'url_required' })
                    try {
                        const suggest = await getSuggestCached(payload.url, payload.title ?? '')
                        sendResponse({ suggest })
                    } catch (err) {
                        sendResponse({ error: String(err).slice(0, 200) })
                    }
                }
            } catch (err) {
                // 兜底回包：任何未捕获异常都回 {error}，popup 不再卡死、SW 不产生未处理拒绝
                sendResponse({ error: String(err).slice(0, 200) })
            }
        })()
        return true // async sendResponse
    })
})
