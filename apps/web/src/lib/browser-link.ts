import {
    sameServiceOrigin,
    type BrowserAction,
    type BrowserImportPayload,
    type BrowserMissingStatus,
    type BrowserReimportUiStatus,
    type BrowserStatus,
} from '@mf/shared'
import { api, clientHeaders, clientId, loadConfig, probeAuthorized, storeToken, type AdminConfig } from './api'
import { isMock } from './mock'

const KEY = 'mf-browser-id'
const RESUME = 'mf-browser-resume'
export const LOGOUT_NOTICE = 'mf-logout-notice'
// 覆盖账号验证、在途同步排空及撤销。插件无响应时仍须退出网页。
const LOGOUT_WAIT_MS = 15_000
// 本地唤醒插件只需生成挑战，超时后允许正常进入管理台。
const RESUME_WAIT_MS = 2000
export const CONNECT_HINT = '尚未连接当前浏览器。请安装或重新加载插件，已安装可直接连接。'
export class Disconnected extends Error {
    constructor() {
        super('当前浏览器已断开，可重新连接。')
    }
}
export class AccountMismatch extends Error {
    constructor() {
        super('插件使用了其他账号。请在插件账号菜单中断开原连接，或在管理台切换账号。')
    }
}
type ResponseData = { error?: string; code?: string }
type Runtime = {
    sendMessage: (id: string, message: object, cb: (result?: ResponseData) => void) => void
    lastError?: unknown
}
function send<T>(id: string, message: object) {
    const runtime = (window as Window & { chrome?: { runtime?: Runtime } }).chrome?.runtime
    return new Promise<T>((resolve, reject) => {
        if (!runtime?.sendMessage) return reject(new Error(CONNECT_HINT))
        runtime.sendMessage(id, message, result => {
            if (runtime.lastError || !result) reject(new Error(CONNECT_HINT))
            else if (result.error === 'disconnected') reject(new Disconnected())
            else if (typeof result.error === 'string' && result.error)
                reject(result.error === 'identity_mismatch' ? new AccountMismatch() : new Error(result.error))
            else resolve(result as T)
        })
    })
}

let launchPair: { extensionId: string; challenge: string } | undefined

// 只在插件启动链接上运行，普通页面加载不探测扩展、不自动登录。
export async function acceptLaunch() {
    const params = new URLSearchParams(location.hash.slice(1))
    const id = params.get('mf')
    if (!id || !/^[a-p]{32}$/.test(id) || isMock()) return
    const route = params.get('route') ?? 'overview'
    const challenge = params.get('challenge')
    if (route === 'pair' && challenge && /^[a-f0-9]{64}$/.test(challenge)) {
        launchPair = { extensionId: id, challenge }
        sessionStorage.setItem('mf-after-pair', 'overview')
        history.replaceState(null, '', PAIR_HASH)
        return
    }
    history.replaceState(
        null,
        '',
        '#' + (['overview', 'bookmarks', 'bookmarks?add=1', 'settings/browser'].includes(route) ? route : 'overview'),
    )
    if (route === 'overview') sessionStorage.setItem('mf-after-pair', 'overview')
    const cfg = loadConfig()
    if (!sameServiceOrigin(cfg.serverUrl, location.origin)) return
    localStorage.setItem(KEY, id)
    if (cfg.token && (await probeAuthorized(cfg)) !== 'unauthorized') {
        // 两端已登录时不覆盖网页身份。若账号冲突，先解释原因，避免误操作另一个库。
        try {
            await browserAction(cfg, 'status')
        } catch (e) {
            if (e instanceof AccountMismatch) history.replaceState(null, '', '#settings/browser')
        }
        return
    }
    const { code } = await send<{ code: string }>(id, { action: 'login' })
    const res = await fetch('/auth/browser-login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...clientHeaders() },
        body: JSON.stringify({ code, clientId: clientId() }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    })
    if (!res.ok) throw new Error('登录衔接失效')
    const { token } = await res.json()
    const current = loadConfig()
    if (token && current.token === cfg.token && current.serverUrl === cfg.serverUrl)
        storeToken(token, true, cfg.serverUrl)
}

const demo: BrowserStatus = {
    version: '0.2.0',
    username: '演示账号',
    on: true,
    ready: true,
    paused: false,
    parent: '1',
    pending: 0,
    info: { state: 'ok', at: Date.now() },
}
const demoMissing: BrowserMissingStatus = {
    account: '127.0.0.1:3000 · 演示账号',
    scope: 'all',
    phase: 'ready',
    sourceCount: 12,
    imported: 0,
    skipped: 0,
    invalid: 0,
    batch: 0,
    batches: 0,
    message: '来源有效链接：12 条（仅 http/https）',
    error: false,
}
const demoReimport: BrowserReimportUiStatus = {
    account: '127.0.0.1:3000 · 演示账号',
    scope: 'all',
    sourceCount: 12,
    preview: true,
    counts: { bookmarks: 24, folders: 6, materials: 2, privateBookmarks: 1 },
    revision: 'mock-revision',
    task: null,
    phase: 'idle',
    busy: false,
    commitLocked: false,
    unknownCreate: false,
    canConfirm: true,
    canCancel: true,
    message: '来源 12 条有效链接；请核对全库数量与替换范围，再主动确认。尚未改动管理台或本机书签。',
    error: false,
    releaseError: null,
}

export function browserAction(cfg: AdminConfig, action: 'logout'): Promise<{ revoked: boolean }>
export function browserAction(cfg: AdminConfig, action: 'status'): Promise<BrowserStatus>
export function browserAction(
    cfg: AdminConfig,
    action: 'missing-preview' | 'missing-start' | 'missing-status' | 'missing-cancel',
    payload?: BrowserImportPayload,
): Promise<BrowserMissingStatus>
export function browserAction(
    cfg: AdminConfig,
    action: 'reimport-preview' | 'reimport-start' | 'reimport-status' | 'reimport-cancel',
    payload?: BrowserImportPayload,
): Promise<BrowserReimportUiStatus>
export function browserAction(cfg: AdminConfig, action: BrowserAction, payload?: BrowserImportPayload): Promise<unknown>
export async function browserAction(
    cfg: AdminConfig,
    action: BrowserAction,
    payload?: BrowserImportPayload,
): Promise<unknown> {
    if (isMock()) {
        if (action === 'enable' || action === 'disable') demo.on = action === 'enable'
        if (action === 'bar' || action === 'other') demo.parent = action === 'bar' ? '1' : '2'
        if (action === 'missing' || action === 'replace')
            throw new Error('演示模式不会打开本机插件，请在真实服务中操作。')
        if (action === 'missing-preview' || action === 'missing-status') {
            if (payload?.scope) demoMissing.scope = payload.scope
            demoMissing.sourceCount = payload?.scope === 'other' ? 0 : 12
            demoMissing.phase = demoMissing.sourceCount ? 'ready' : 'error'
            demoMissing.error = !demoMissing.sourceCount
            demoMissing.message = demoMissing.sourceCount
                ? `来源有效链接：${demoMissing.sourceCount} 条（仅 http/https）`
                : '所选范围没有有效链接，未开始补入。可换一个范围或取消。'
            return { ...demoMissing }
        }
        if (action === 'missing-start') {
            Object.assign(demoMissing, {
                phase: 'done',
                imported: 3,
                skipped: 9,
                invalid: 0,
                batch: 1,
                batches: 1,
                message: '补入完成：新增 3 条 · 已存在 9 条原样保留 · 无效跳过 0 条（未移动、未改目录）。',
                error: false,
            })
            return { ...demoMissing }
        }
        if (action === 'missing-cancel') {
            demoMissing.phase = 'stopped'
            demoMissing.message = '已停止后续批次，已确认新增 0 条；在途批次结果可能未确认，再次补入会按 URL 去重，不撤销已入库数据。'
            return { ...demoMissing }
        }
        if (action === 'reimport-status' && !demoReimport.preview) {
            return { ...demoReimport, counts: demoReimport.counts ? { ...demoReimport.counts } : null }
        }
        if (action === 'reimport-preview' || action === 'reimport-status') {
            if (payload?.scope) demoReimport.scope = payload.scope
            demoReimport.sourceCount = payload?.scope === 'other' ? 0 : 12
            demoReimport.preview = true
            demoReimport.task = null
            demoReimport.canConfirm = Boolean(demoReimport.sourceCount)
            demoReimport.error = !demoReimport.sourceCount
            demoReimport.message = demoReimport.sourceCount
                ? `来源 ${demoReimport.sourceCount} 条有效链接；请核对全库数量与替换范围，再主动确认。尚未改动管理台或本机书签。`
                : '所选范围没有有效链接，未创建任务，也不会清空管理台。请选择其他范围或取消。'
            return { ...demoReimport, counts: demoReimport.counts ? { ...demoReimport.counts } : null }
        }
        if (action === 'reimport-start') {
            demoReimport.preview = false
            demoReimport.canConfirm = false
            demoReimport.phase = 'done'
            demoReimport.message =
                '重新导入完成：入库 12 条 · 重复跳过 0 · 无效跳过 0 · 继承私密 1 条。完成后会按重导前的同步开关恢复。'
            demoReimport.task = {
                id: 'mock-reimport',
                clientKey: 'mock-key',
                deviceId: 'mock-device',
                scope: demoReimport.scope,
                state: 'completed',
                total: 12,
                received: 12,
                before: demoReimport.counts ?? { bookmarks: 24, folders: 6, materials: 2, privateBookmarks: 1 },
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                expiresAt: new Date().toISOString(),
                backup: { filename: 'pre-reimport-mock.json', createdAt: new Date().toISOString() },
                report: { imported: 12, skippedDuplicate: 0, skippedInvalid: 0, folders: 4, privateRestored: 1 },
                error: null,
            }
            return { ...demoReimport }
        }
        if (action === 'reimport-cancel') {
            demoReimport.preview = false
            demoReimport.canConfirm = false
            demoReimport.message = '已取消，未创建重导任务，管理台原库未替换。'
            return { ...demoReimport, task: null }
        }
        if (['import-preview', 'import-start', 'import-status', 'onboarding-done'].includes(action))
            throw new Error('演示模式不会打开本机插件，请在真实服务中操作。')
        return { ...demo }
    }
    const id = localStorage.getItem(KEY)
    if (!id || !cfg.token || !sameServiceOrigin(cfg.serverUrl, location.origin)) throw new Error(CONNECT_HINT)
    const { code } = await api<{ code: string }>(
        cfg,
        '/auth/browser-ticket',
        { method: 'POST', body: JSON.stringify({ action }) },
        5000,
    )
    return send(id, { action, code, ...payload })
}

// D202 只在用户进入连接流程后接收工具栏插件的临时挑战。
export const PAIR_HASH = '#settings/browser?pair=1'
export const CONNECTION_CHANGED = 'mf-connection-changed'
export function pairedBefore() {
    return !!localStorage.getItem(KEY)
}
export function listenForPair(
    cfg: AdminConfig,
    onError: (message: string) => void,
    onAuto: (running: boolean) => void,
) {
    if (
        isMock() ||
        !cfg.token ||
        !sameServiceOrigin(cfg.serverUrl, location.origin) ||
        location.pathname !== '/' ||
        location.search ||
        window.top !== window
    )
        return
    let pending = ''
    let active = true
    const authorize = async (challenge: string, extensionId: string, auto: boolean) => {
        if (location.hash !== PAIR_HASH || !/^[a-f0-9]{64}$/.test(challenge) || !/^[a-p]{32}$/.test(extensionId)) return
        pending = challenge + extensionId
        const reply = (ok: boolean) =>
            window.dispatchEvent(new CustomEvent('mf-pair-reply', { detail: { challenge, ok } }))
        try {
            await api(
                cfg,
                '/auth/browser-ticket',
                {
                    method: 'POST',
                    redirect: 'error',
                    body: JSON.stringify({ action: 'pair', challenge, extensionId }),
                },
                5000,
            )
            if (!active || location.hash !== PAIR_HASH) return
            if (auto) {
                await send(extensionId, { action: 'pair', code: challenge })
                if (active && location.hash === PAIR_HASH) connected(challenge, extensionId)
            } else reply(true)
        } catch (e) {
            reply(false)
            if (active) {
                if (auto) onAuto(false)
                onError(
                    e instanceof AccountMismatch
                        ? '登录账号已更换，插件未自动连接。'
                        : '未能自动连接，请检查登录状态并打开工具栏插件。',
                )
            }
        }
    }
    const start = (event: Event) => {
        const { challenge, extensionId } = (event as CustomEvent).detail ?? {}
        void authorize(challenge, extensionId, false)
    }
    const finish = (event: Event) => {
        const { challenge, extensionId } = (event as CustomEvent).detail ?? {}
        connected(challenge, extensionId)
    }
    const connected = (challenge: string, extensionId: string) => {
        if (
            !pending ||
            location.hash !== PAIR_HASH ||
            pending !== challenge + extensionId ||
            !/^[a-p]{32}$/.test(extensionId)
        )
            return
        pending = ''
        localStorage.removeItem(RESUME)
        localStorage.setItem(KEY, extensionId)
        onAuto(false)
        window.dispatchEvent(new Event(CONNECTION_CHANGED))
    }
    // 跳过 StrictMode 已清理的挂载，只消费一次本次页面启动携带的摘要。
    queueMicrotask(() => {
        if (!active || !launchPair || location.hash !== PAIR_HASH) return
        const { challenge, extensionId } = launchPair
        launchPair = undefined
        onAuto(true)
        void authorize(challenge, extensionId, true)
    })
    window.addEventListener('mf-pair-start', start)
    window.addEventListener('mf-pair-finish', finish)
    return () => {
        active = false
        window.removeEventListener('mf-pair-start', start)
        window.removeEventListener('mf-pair-finish', finish)
    }
}

// 先用仍有效的网页会话签发一次性操作票。插件从不把自己的登录凭据交给网页。
export async function logoutBrowser(cfg: AdminConfig): Promise<string> {
    if (isMock() || !pairedBefore()) return ''
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const result = await Promise.race([
            browserAction(cfg, 'logout'),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('logout_timeout')), LOGOUT_WAIT_MS)
            }),
        ])
        localStorage.setItem(RESUME, '1')
        return result.revoked ? '' : '插件已在本机退出，服务端未确认撤销。请到用户中心检查登录会话。'
    } catch (e) {
        if (e instanceof Disconnected) return ''
        if (e instanceof AccountMismatch) return '插件登录的是其他账号，已保留该连接。'
        if (e instanceof Error && e.message === 'reimport_paused')
            return '重导期间插件仍保持登录。请先处理重导任务，再从插件账号菜单断开。'
        return '无法确认插件是否退出，请打开工具栏插件检查，必要时从账号菜单断开。'
    } finally {
        clearTimeout(timer)
    }
}

// 只有上次成功联动退出后，主动提交登录表单才发起新的配对。普通刷新和插件主动断开不触发。
export async function resumeBrowser(cfg: AdminConfig) {
    const extensionId = localStorage.getItem(KEY)
    if (
        isMock() ||
        launchPair ||
        !extensionId ||
        !localStorage.getItem(RESUME) ||
        !sameServiceOrigin(cfg.serverUrl, location.origin) ||
        location.search ||
        location.pathname !== '/' ||
        window.top !== window
    )
        return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
        const { challenge } = await Promise.race([
            send<{ challenge: string }>(extensionId, { action: 'resume' }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('resume_timeout')), RESUME_WAIT_MS)
            }),
        ])
        if (!/^[a-f0-9]{64}$/.test(challenge) || loadConfig().token !== cfg.token) return
        launchPair = { challenge, extensionId }
        history.replaceState(null, '', PAIR_HASH)
    } catch {
        console.warn('未能恢复插件连接，可在管理台点击连接浏览器。')
    } finally {
        clearTimeout(timer)
    }
}
