/**
 * options 页逻辑（DOM 操作版——页面自带样式，无需 React）。
 * 与 popup 共享 src/lib/api 的 storage 配置。
 * 服务与账号、浏览器同步与投递口留在本机；通知与隐私策略统一由管理台设置。
 */
import { iconPaths } from '@mf/shared'
import { browser } from 'wxt/browser'
import { getConfig, loginAccount, OFFICIAL_CLOUD_URL, registerAccount, saveConfig } from '../../src/lib/api'
import { importItems, newImportKey, type ImportStat } from '../../src/lib/ingest'
import type { BookmarkImportItem, TreeNode } from '../../src/lib/import'
import type { BrowserReimportCounts, BrowserReimportPreflight, BrowserReimportScope } from '@mf/shared'
import {
    BROWSER_REIMPORT_POLL_MS,
    BrowserReimportClient,
    BrowserReimportError,
    BrowserReimportRunner,
    isActiveReimportTask,
    readBrowserImportSource,
    reimportError,
    reimportOwnsSyncState,
    sameReimportIdentity,
    type BoundImportRequest,
} from '../../src/lib/browser-reimport'

const $ = (id: string) => document.getElementById(id) as HTMLInputElement

const msg = (el: HTMLElement, text: string, ok = true) => {
    el.textContent = text
    if (text) {
        const ns = 'http://www.w3.org/2000/svg'
        const svg = document.createElementNS(ns, 'svg')
        const path = document.createElementNS(ns, 'path')
        path.setAttribute('d', ok ? iconPaths.done : iconPaths.alert)
        svg.append(path)
        for (const [attr, value] of Object.entries({
            viewBox: '0 0 24 24', width: '15', height: '15', fill: 'none', stroke: 'currentColor',
            'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
        })) svg.setAttribute(attr, value)
        svg.style.verticalAlign = '-.18em'
        el.prepend(svg, ' ')
    }
    el.classList.toggle('ok', ok)
    el.classList.toggle('err', !ok)
}

// ---------- 服务形态（D67）：自建（默认）｜官方云；云 = 用户名 + 密码 ----------
const CLOUD_ERR: Record<string, string> = {
    invalid_password: '用户名或密码不对，再想想？',
    username_required: '请输入用户名',
    invalid_server_url: '服务地址需以 http:// 或 https:// 开头',
    username_taken: '这个用户名已被注册，换一个试试',
    invalid_username: '用户名需 3-32 位字母、数字、- 或 _',
    password_too_short_min_8: '密码至少 8 位',
    register_closed: '当前服务未开放注册，请联系系统管理员',
    setup_token_required: '全新实例的第一个账号需要部署引导凭据（服务器 data/bootstrap-token.txt 或 MF_SETUP_TOKEN）',
    user_limit_reached: '该实例用户数已达上限，请联系管理员',
    account_disabled: '该账号已被停用，请联系系统管理员',
    rate_limited: '尝试过于频繁，已被限速，稍后再试',
}

/** 云端错误细节 → 可行动文案 */
const cloudErrText = (e: unknown): string => {
    const raw = e instanceof Error ? e.message : String(e)
    return CLOUD_ERR[raw] ?? `操作失败：${raw}`
}

/** 服务状态：下拉当前选中项（OFFICIAL_CLOUD_URL / 条目 url / "__add__"） */
type ServerEntry = { url: string; label: string; mode?: 'self' | 'cloud' }

let entries: ServerEntry[] = []
let currentSel = OFFICIAL_CLOUD_URL
let lastActive = OFFICIAL_CLOUD_URL

const hostOf = (u: string): string => {
    try {
        return new URL(u).host
    } catch {
        return u
    }
}

async function loadEntries(): Promise<void> {
    const cfg = await getConfig()
    entries = cfg.servers ? [...cfg.servers] : []
    // 存量迁移：已有 serverUrl 且不在列表 → 作为一条自建服务入库（零迁移感）
    if (cfg.serverUrl && cfg.serverUrl !== OFFICIAL_CLOUD_URL && !entries.some(s => s.url === cfg.serverUrl)) {
        entries.unshift({ url: cfg.serverUrl, label: hostOf(cfg.serverUrl), mode: cfg.serverMode ?? 'self' })
        await saveConfig({ servers: entries })
    }
}

function renderSelect(sel: string): void {
    const el = $('server-select') as unknown as HTMLSelectElement
    el.innerHTML = ''
    const optCloud = document.createElement('option')
    optCloud.value = OFFICIAL_CLOUD_URL
    optCloud.textContent = '官方云（默认）'
    el.appendChild(optCloud)
    for (const s of entries) {
        const o = document.createElement('option')
        o.value = s.url
        o.textContent = s.mode === 'cloud' ? `${s.label}（云）` : s.label
        el.appendChild(o)
    }
    el.value = sel
    currentSel = el.value
}

function renderPanels(): void {
    $('add-toggle').setAttribute('aria-expanded', 'false')
    ;($('panel-add') as HTMLElement).style.display = 'none'
    ;($('panel-account') as HTMLElement).style.display = ''
    ;($('server-remove') as HTMLElement).style.display = currentSel === OFFICIAL_CLOUD_URL ? 'none' : '' // 官方云内置项不可删
}

/** D70：账号区二级切换——已登录隐藏整个表单（只留一行身份+说明），未登录才出表单 */
async function renderAccount(): Promise<void> {
    const cfg = await getConfig()
    const logged = Boolean(cfg.token)
    ;($('acct-in') as HTMLElement).style.display = logged ? '' : 'none'
    ;($('acct-out') as HTMLElement).style.display = logged ? 'none' : ''
    if (logged) {
        ;($('acct-name') as HTMLElement).textContent = cfg.accountName ?? '管理员'
    }
}

/** 选中即切换：持久化当前服务 + 换上该服务的令牌记忆（切换免重登） */
async function activate(sel: string): Promise<void> {
    invalidateBrowserImports() // 在切换配置的第一个 await 前作废旧任务链
    const cfg = await getConfig()
    const tokens = cfg.serverTokens ?? {}
    const entry = entries.find(s => s.url === sel)
    const mode: 'self' | 'cloud' = sel === OFFICIAL_CLOUD_URL ? 'cloud' : (entry?.mode ?? 'self')
    await saveConfig({
        serverUrl: sel,
        serverMode: mode,
        activeServer: sel,
        token: tokens[sel] ?? '',
    })
    lastActive = sel
    renderPanels()
    await renderAccount()
    void refreshServerOverview()
    void refreshCurrentBrowserReimport()
    await paintConnStatus()
}

async function selectChanged(): Promise<void> {
    if (browserImportIdentityBusy()) {
        ;($('server-select') as unknown as HTMLSelectElement).value = currentSel
        return
    }
    const sel = ($('server-select') as unknown as HTMLSelectElement).value
    renderSelect(sel)
    await activate(sel)
}

/** 状态行：连接探测（3s 超时）+ 登录态徽章 + 身份名 */
async function paintConnStatus(): Promise<void> {
    const cfg = await getConfig()
    const dot = $('conn-dot')
    const url = $('conn-url')
    const badge = $('conn-badge')
    const state = $('conn-state')
    state.textContent = '检测中'
    url.textContent = cfg.serverUrl || '未配置'
    url.title = cfg.serverUrl
    if (cfg.token) {
        badge.textContent = `已登录 · ${cfg.accountName ?? '管理员'}`
        badge.classList.add('ok')
    } else {
        badge.textContent = '未登录'
        badge.classList.remove('ok')
    }
    if (!cfg.serverUrl) {
        dot.classList.remove('ok')
        state.textContent = '未配置'
        return
    }
    try {
        const res = await fetch(`${cfg.serverUrl.replace(/\/$/, '')}/healthz`, { signal: AbortSignal.timeout(3000) })
        const body = (await res.json()) as { ok: boolean; registrationOpen?: boolean; setupRequired?: boolean }
        const current = await getConfig()
        if (current.serverUrl !== cfg.serverUrl || current.token !== cfg.token) return
        const online = res.ok && body.ok === true
        dot.classList.toggle('ok', online)
        state.textContent = online ? '已连接' : '服务异常'
        // D73：与管理台同一注册策略；旧服务端无此字段时保持入口可见（服务端仍最终校验）。
        ;($('cloud-show-register') as HTMLElement).style.display = body.registrationOpen === false ? 'none' : ''
        // D134：全新生产实例首账号注册需引导凭据（与 setup 同等保护）
        ;($('cloud-setup-token-field') as HTMLElement).style.display = body.setupRequired === true ? '' : 'none'
        if (body.registrationOpen === false) {
            ;($('cloud-register') as HTMLElement).style.display = 'none'
            ;($('cloud-login-row') as HTMLElement).style.display = ''
        }
    } catch {
        const current = await getConfig()
        if (current.serverUrl !== cfg.serverUrl || current.token !== cfg.token) return
        dot.classList.remove('ok')
        state.textContent = '连接失败'
    }
}

/** D71：待同步状态行（本机队列积压 + 失败原因 → 可见的「为什么管理台没数据」） */
async function refreshInboxPending(): Promise<void> {
    browser.runtime.sendMessage(
        { type: 'inbox-status' },
        (res: { pending: number; lastError: string | null } | undefined) => {
            const el = $('inbox-pending') as HTMLElement
            if (res && res.pending > 0) {
                el.style.display = ''
                const why =
                    res.lastError?.includes('401') || res.lastError?.includes('unauthorized')
                        ? '未登录或令牌失效'
                        : (res.lastError ?? '未知原因')
                el.textContent = `${res.pending} 条待同步（${why}）——登录后 1 分钟内自动恢复`
            } else {
                el.style.display = 'none'
            }
        },
    )
}
void refreshInboxPending()
setInterval(() => void refreshInboxPending(), 15000)
// D71：队列/失败记录变化即时刷新（事件驱动，成功补投后警告秒级消失，不等 15s 轮询）
browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.mfPendingOps || changes.mfInboxLastError)) void refreshInboxPending()
})

$('server-select').addEventListener('change', () => void selectChanged())

// ---------- 添加服务端（探测 /healthz 自动判定形态） ----------
$('add-save').addEventListener('click', async () => {
    if (browserImportIdentityBusy()) return
    const el = $('msg-add')
    const raw = ($('add-url') as HTMLInputElement).value.trim().replace(/\/$/, '')
    if (!/^https?:\/\/[^\s/]+$/.test(raw)) {
        msg(el, '地址需以 http:// 或 https:// 开头', false)
        return
    }
    if (raw === OFFICIAL_CLOUD_URL || entries.some(s => s.url === raw)) {
        msg(el, '该服务已在列表中', false)
        return
    }
    msg(el, '探测中…')
    // 探测链沿用测试连接经验：原地址 → localhost 换 127.0.0.1（避开 IPv6 ::1 解析/代理 bypass 问题）
    const candidates = [raw]
    if (raw.includes('localhost')) candidates.push(raw.replace('localhost', '127.0.0.1'))
    let mode: 'self' | 'cloud' | null = null
    let finalUrl = raw
    let lastErr = ''
    for (const base of candidates) {
        try {
            const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(4000) })
            const body = (await res.json()) as { ok?: boolean; deployMode?: string }
            if (body.ok) {
                finalUrl = base
                mode = body.deployMode === 'cloud' ? 'cloud' : 'self'
                break
            }
            lastErr = `HTTP ${res.status}`
        } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err)
        }
    }
    if (!mode) {
        msg(el, `无法连接：${lastErr}（确认服务端已启动、地址正确）`, false)
        return
    }
    const label = ($('add-label') as HTMLInputElement).value.trim() || hostOf(finalUrl)
    entries.push({ url: finalUrl, label, mode })
    await saveConfig({ servers: entries })
    msg(el, '已添加服务，请使用用户名与密码登录')
    renderSelect(finalUrl)
    await activate(finalUrl)
})

$('add-toggle').addEventListener('click', () => {
    const showing = ($('panel-add') as HTMLElement).style.display !== 'none'
    $('add-toggle').setAttribute('aria-expanded', String(!showing))
    if (showing) {
        ;($('panel-add') as HTMLElement).style.display = 'none'
        ;($('panel-account') as HTMLElement).style.display = ''
        void renderAccount()
    } else {
        ;($('panel-add') as HTMLElement).style.display = ''
        ;($('panel-account') as HTMLElement).style.display = 'none'
        msg($('msg-add'), '')
    }
})

$('add-cancel').addEventListener('click', () => {
    renderSelect(lastActive)
    void activate(lastActive)
})

// ---------- 已选服务面板：打开管理台 / 测试连接 / 登录 / 删除 ----------

// 只带页面深链，不传递令牌；管理台保持独立登录。
async function openAdmin(hash: string, el: HTMLElement): Promise<void> {
    const { serverUrl } = await getConfig()
    if (!serverUrl) {
        msg(el, '请先添加服务端地址', false)
        return
    }
    try {
        await browser.tabs.create({ url: `${serverUrl.replace(/\/$/, '')}/#${hash}` })
    } catch (err) {
        msg(el, `无法打开管理台：${err instanceof Error ? err.message : String(err)}`, false)
    }
}

$('open-admin').addEventListener('click', () => void openAdmin('overview', $('msg-connect')))

$('test').addEventListener('click', async () => {
    const el = $('msg-connect')
    const cfg = await getConfig()
    const raw = cfg.serverUrl.replace(/\/$/, '')
    msg(el, '测试中…')

    /** 依次尝试：原地址 → localhost 换 127.0.0.1（避开 IPv6 ::1 解析/代理 bypass 问题） */
    const candidates = [raw]
    if (raw.includes('localhost')) {
        candidates.push(raw.replace('localhost', '127.0.0.1'))
    }
    let lastErr = ''
    for (const base of candidates) {
        try {
            const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(4000) })
            const body = (await res.json()) as { ok: boolean }
            if (body.ok) {
                msg(el, base === raw ? `连接成功：${base}` : `连接成功（${base} 可达）`)
                void refreshServerOverview()
                await paintConnStatus()
                return
            }
            lastErr = `HTTP ${res.status}`
        } catch (err) {
            lastErr = err instanceof Error ? err.message : String(err)
        }
    }
    const hint =
        lastErr.includes('Failed to fetch') || lastErr.includes('NetworkError')
            ? '网络层失败。排查：① Docker 服务端是否启动 ② 系统代理请将本地地址加入直连 ③ 换 127.0.0.1:端口 试试'
            : `服务端异常：${lastErr}`
    msg(el, `${hint}`, false)
})

// D70 切换账号：撤销当前令牌（服务端）+ 清本机记忆 → 回到登录表单
$('acct-switch').addEventListener('click', async () => {
    if (browserImportIdentityBusy()) return
    invalidateBrowserImports()
    const generation = importAccountGeneration
    const cfg = await getConfig()
    try {
        await fetch(`${cfg.serverUrl.replace(/\/$/, '')}/auth/logout`, {
            method: 'POST',
            headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
            signal: AbortSignal.timeout(5000),
            credentials: 'omit',
            redirect: 'error',
        })
    } catch {
        /* 离线也照常清本机；仅清同一身份，不能覆盖期间换上的新账号。 */
    }
    if (generation !== importAccountGeneration || !sameReimportIdentity(cfg, await getConfig())) return
    const tokens = { ...(cfg.serverTokens ?? {}) }
    delete tokens[cfg.serverUrl]
    await saveConfig({ token: '', serverTokens: tokens })
    await renderAccount()
    void refreshServerOverview()
    await paintConnStatus()
})

$('server-remove').addEventListener('click', async () => {
    if (browserImportIdentityBusy()) return
    const entry = entries.find(s => s.url === currentSel)
    const label = entry?.label ?? hostOf(currentSel)
    if (!window.confirm(`删除已保存的服务「${label}」？（只从列表移除并清除本机令牌，服务端数据不受影响）`)) return
    invalidateBrowserImports()
    entries = entries.filter(s => s.url !== currentSel)
    const cfg = await getConfig()
    const tokens = { ...(cfg.serverTokens ?? {}) }
    delete tokens[currentSel]
    await saveConfig({
        servers: entries,
        serverTokens: tokens,
        serverUrl: OFFICIAL_CLOUD_URL,
        serverMode: 'cloud',
        activeServer: OFFICIAL_CLOUD_URL,
        token: tokens[OFFICIAL_CLOUD_URL] ?? '',
    })
    renderSelect(OFFICIAL_CLOUD_URL)
    await activate(OFFICIAL_CLOUD_URL)
})

// ---------- D68 统一账号表单（一切服务通用：用户名+密码；注册切换） ----------
$('cloud-show-register').addEventListener('click', () => {
    ;($('cloud-register') as HTMLElement).style.display = ''
    ;($('cloud-login-row') as HTMLElement).style.display = 'none'
    msg($('msg-cloud'), '')
})
$('cloud-back-login').addEventListener('click', () => {
    ;($('cloud-register') as HTMLElement).style.display = 'none'
    ;($('cloud-login-row') as HTMLElement).style.display = ''
    msg($('msg-cloud'), '')
})

$('cloud-login').addEventListener('click', async () => {
    if (browserImportIdentityBusy()) return
    invalidateBrowserImports()
    const el = $('msg-cloud')
    const username = ($('cloud-user') as HTMLInputElement).value.trim()
    const password = ($('cloud-pw') as HTMLInputElement).value
    if (!username || !password) {
        msg(el, '请填写用户名与密码', false)
        return
    }
    msg(el, '登录中…')
    try {
        const r = await loginAccount(username, password)
        const cfg0 = await getConfig()
        await saveConfig({ serverTokens: { ...(cfg0.serverTokens ?? {}), [cfg0.serverUrl]: r.token } })
        await renderAccount() // D70：登录成功 → 表单整体隐藏，只留一行身份
        void refreshInboxPending()
        void refreshServerOverview()
        await paintConnStatus()
    } catch (e) {
        msg(el, `${cloudErrText(e)}`, false)
    }
})

$('cloud-register-btn').addEventListener('click', async () => {
    if (browserImportIdentityBusy()) return
    invalidateBrowserImports()
    const el = $('msg-cloud')
    const username = ($('cloud-user') as HTMLInputElement).value.trim()
    const password = ($('cloud-pw') as HTMLInputElement).value
    const confirmPw = ($('cloud-pw2') as HTMLInputElement).value
    if (!username || !password) {
        msg(el, '请填写用户名与密码', false)
        return
    }
    if (password !== confirmPw) {
        msg(el, '两次输入的密码不一致', false)
        return
    }
    msg(el, '注册中…')
    try {
        const tokenField = $('cloud-setup-token-field') as HTMLElement
        const setupToken =
            tokenField.style.display !== 'none' ? ($('cloud-setup-token') as HTMLInputElement).value.trim() : undefined
        const r = await registerAccount(username, password, setupToken || undefined)
        const cfg0 = await getConfig()
        await saveConfig({ serverTokens: { ...(cfg0.serverTokens ?? {}), [cfg0.serverUrl]: r.token } })
        await renderAccount()
        void refreshServerOverview()
        await paintConnStatus()
    } catch (e) {
        msg(el, `${cloudErrText(e)}`, false)
    }
})

// ---------- D46 收藏夹双向同步（总开关 + 立即同步 + 状态行 + 删除保险丝确认） ----------
interface SyncInfoView {
    at?: number
    phase?: string
    ok?: boolean
    /** ok 正常 / retrying 重试中（拉取重试或出站待发送）/ pending_confirm 删除待确认 / error 失败或存在被拒绝的操作 */
    state?: 'ok' | 'retrying' | 'pending_confirm' | 'error'
    error?: string
    retryCount?: number
    /** 出站队列：已落盘待发送 / 待重试的操作数（opId 不变，成功回执才出队） */
    outboxCount?: number
    /** 被服务端终态拒绝的操作数（不会自愈，需看原因） */
    rejectedCount?: number
    /** 本轮按约定策略（库侧现值优先）处理的真实并发冲突数 */
    conflicts?: number
    pendingDeleteCount?: number
    deleteGuard?: { side: 'browser' | 'library'; count: number }
    stats?: Record<string, number | undefined>
    alignMs?: number
}
const syncMaster = $('sync-master')
const syncStatusLine = $('sync-status-line')
const guardRow = $('sync-guard-row')
let syncActionInFlight = false // 开关/立即同步进行中：禁止状态刷新覆写 checkbox

/** 单次同步结果的一句话结论（各处提示共用，避免「无论成败都说成功」） */
function syncOutcomeText(info: SyncInfoView | undefined): string {
    if (!info) return '同步完成'
    if (info.state === 'pending_confirm') return `同步完成，${info.pendingDeleteCount ?? 0} 条删除等待你确认`
    if (info.state === 'retrying') {
        const n = (info.retryCount ?? 0) + (info.outboxCount ?? 0)
        return `同步完成，${n} 条变更尚未送达（将自动重试${info.error ? `：${info.error.slice(0, 60)}` : ''}）`
    }
    if (info.state === 'error') return `${info.error ?? '同步失败'}`
    return '同步完成'
}

function paintSyncStatus(info: SyncInfoView | undefined, on: boolean): void {
    if (!on) {
        syncStatusLine.textContent = '同步已关闭。开启后浏览器收藏夹将自动与管理台保持一致。'
        guardRow.style.display = 'none'
        return
    }
    const parts: string[] = []
    if (info?.at) parts.push(`上次同步 ${new Date(info.at).toLocaleString()}`)
    // 状态机如实呈现：待确认 / 重试中 / 被拒绝 / 失败，都不停留在「成功」假象上
    if (info?.state === 'pending_confirm') {
        parts.push(`${info.pendingDeleteCount ?? 0} 条删除待确认`)
    } else if (info?.state === 'retrying') {
        const n = (info.retryCount ?? 0) + (info.outboxCount ?? 0)
        parts.push(`${n} 条变更待重试${info.error ? `（${info.error.slice(0, 60)}）` : ''}`)
    } else if (info?.state === 'error' || (info && !info.ok && info.error !== 'sync_off')) {
        parts.push(`${info.error ?? '同步失败'}（被拒绝的操作不会自动重试，请检查后重新修改）`)
    }
    if ((info?.rejectedCount ?? 0) > 0 && info?.state !== 'error') parts.push(`${info!.rejectedCount} 条操作被拒绝`)
    if ((info?.conflicts ?? 0) > 0) parts.push(`${info!.conflicts} 处并发修改以管理台为准`)
    const s = info?.stats ?? {}
    const detail = [
        s.pulledApplied ? `库→浏览器 ${s.pulledApplied}` : '',
        s.pushedOk ? `浏览器→库 ${s.pushedOk}` : '',
        s.createdInBrowser ? `浏览器新建 ${s.createdInBrowser}` : '',
        s.deletedBrowser ? `浏览器删除 ${s.deletedBrowser}` : '',
        s.deletedLibrary ? `库删除 ${s.deletedLibrary}` : '',
    ]
        .filter(Boolean)
        .join(' · ')
    if (detail) parts.push(detail)
    if (info?.phase === 'align' && info.alignMs) parts.push(`对齐耗时 ${(info.alignMs / 1000).toFixed(1)}s`)
    syncStatusLine.textContent = parts.length > 0 ? parts.join(' ｜ ') : '同步已开启，等待首次收敛…'
    if (info?.deleteGuard || info?.state === 'pending_confirm') {
        guardRow.style.display = 'flex'
        const count = info?.pendingDeleteCount ?? info?.deleteGuard?.count ?? 0
        msg($('msg-sync'), `已暂停 ${count} 条待同步的删除操作。可取消并恢复，或确认执行全部待确认删除。`, false)
    } else {
        guardRow.style.display = 'none'
    }
}

async function refreshSyncStatus(): Promise<void> {
    const generation = importAccountGeneration
    await browser.runtime.sendMessage(
        { type: 'sync-status' },
        (res: { on?: boolean; info?: SyncInfoView } | undefined) => {
            if (generation !== importAccountGeneration) return
            if (!syncActionInFlight && !reimportOwnsSyncState(importSession?.runner.view ?? null)) syncMaster.checked = res?.on === true
            paintSyncStatus(res?.info, syncMaster.checked)
            updateImportControls()
        },
    )
}

syncMaster.addEventListener('change', async () => {
    if (syncActionInFlight || browserImportWritesBlocked()) { void refreshSyncStatus(); return }
    const generation = importAccountGeneration
    const on = syncMaster.checked
    syncActionInFlight = true
    updateImportControls()
    msg($('msg-sync'), on ? '正在全量对齐（首次可能需数十秒，请勿关闭本页）…' : '正在关闭…')
    // sendMessage 带回调时返回 undefined（非 Promise）——await 会立即 resolve，
    // 状态刷新必须放回调内（响应到达后），否则读到旧 SyncInfo
    await browser.runtime.sendMessage(
        { type: 'sync-set', on },
        (res: { info?: SyncInfoView; error?: string } | undefined) => {
            if (generation !== importAccountGeneration) return
            if (!res || res.error) {
                msg($('msg-sync'), `${res?.error ?? '同步服务不可达（先测试连接）'}`, false)
                syncActionInFlight = false
                void refreshSyncStatus()
                return
            }
            // 开启动作：收敛正常 → 明确「已开启并完成全量对齐」（含「同步完成」，兼容既有轮询断言）；
            // 未完全收敛 → 如实带出待重试/待确认
            const onText =
                res.info?.state === 'retrying' || res.info?.state === 'pending_confirm' || res.info?.state === 'error'
                    ? `已开启，${syncOutcomeText(res.info)}`
                    : '已开启并完成全量对齐，同步完成'
            msg($('msg-sync'), on ? onText : '已关闭同步（浏览器现有书签保留）')
            setTimeout(() => { if (generation === importAccountGeneration) $('msg-sync').textContent = '' }, on ? 8000 : 3000)
            syncActionInFlight = false
            void refreshSyncStatus()
        },
    )
})

$('sync-now').addEventListener('click', () => {
    if (syncActionInFlight || browserImportWritesBlocked()) return
    const generation = importAccountGeneration
    syncActionInFlight = true
    updateImportControls()
    msg($('msg-sync'), '同步中…')
    void browser.runtime.sendMessage(
        { type: 'sync-now' },
        (res: { info?: SyncInfoView; error?: string } | undefined) => {
            if (generation !== importAccountGeneration) return
            if (!res || res.error) {
                msg($('msg-sync'), `${res?.error ?? '同步服务不可达'}`, false)
                syncActionInFlight = false
                void refreshSyncStatus()
                return
            }
            msg($('msg-sync'), syncOutcomeText(res.info))
            setTimeout(() => { if (generation === importAccountGeneration) $('msg-sync').textContent = '' }, 6000)
            syncActionInFlight = false
            void refreshSyncStatus()
        },
    )
})

$('sync-cancel-delete').addEventListener('click', async () => {
    if (syncActionInFlight || browserImportWritesBlocked()) return
    const generation = importAccountGeneration
    syncActionInFlight = true
    updateImportControls()
    msg($('msg-sync'), '正在从保留侧恢复…')
    try {
        const res = (await browser.runtime.sendMessage({ type: 'sync-now', cancelDeletes: true })) as {
            info?: SyncInfoView
            error?: string
        }
        if (generation !== importAccountGeneration) return
        if (!res?.info || res.error) throw new Error(res?.error ?? '同步服务不可达')
        msg($('msg-sync'), res.info.state === 'ok' ? '已取消批量删除并恢复同步' : syncOutcomeText(res.info))
    } catch (err) {
        if (generation === importAccountGeneration) msg($('msg-sync'), '恢复失败，请重试。' + String(err), false)
    } finally {
        if (generation === importAccountGeneration) {
            syncActionInFlight = false
            updateImportControls()
            void refreshSyncStatus()
        }
    }
})

$('sync-confirm-delete').addEventListener('click', () => {
    if (syncActionInFlight || browserImportWritesBlocked()) return
    const generation = importAccountGeneration
    syncActionInFlight = true
    updateImportControls()
    msg($('msg-sync'), '正在执行确认的批量删除…')
    // 按确认范围执行：结果如实反馈——未完成的删除留在出站队列自动重试，不谎报「已放行」
    void browser.runtime.sendMessage(
        { type: 'sync-now', confirmDeletes: true },
        (res: { info?: SyncInfoView; error?: string } | undefined) => {
            if (generation !== importAccountGeneration) return
            syncActionInFlight = false
            if (!res || res.error) {
                msg($('msg-sync'), `${res?.error ?? '同步服务不可达，删除未执行'}`, false)
            } else {
                const info = res.info
                if (info?.state === 'retrying')
                    msg(
                        $('msg-sync'),
                        `已按确认范围提交删除，${(info.retryCount ?? 0) + (info.outboxCount ?? 0)} 条尚未完成（将自动重试）`,
                    )
                else if (info?.state === 'pending_confirm')
                    msg($('msg-sync'), `已执行确认的删除，仍有 ${info.pendingDeleteCount ?? 0} 条待确认`)
                else if (info?.state === 'error') msg($('msg-sync'), `${info.error ?? '部分删除未完成'}`, false)
                else msg($('msg-sync'), '已按确认范围删除并完成同步')
            }
            setTimeout(() => { if (generation === importAccountGeneration) $('msg-sync').textContent = '' }, 6000)
            void refreshSyncStatus()
        },
    )
})

// ---------- D151：两个中性入口，原生 dialog；任务真相只读服务端，不另存含令牌的任务记录 ----------
const missingDialog = document.getElementById('missing-dialog') as HTMLDialogElement
const reimportDialog = document.getElementById('browser-reimport-dialog') as HTMLDialogElement
const missingScope = document.getElementById('missing-scope') as HTMLSelectElement
const reimportScope = document.getElementById('browser-reimport-scope') as HTMLSelectElement
const pageImportMsg = $('msg-reimport')
const missingProgress = document.getElementById('missing-progress') as HTMLProgressElement
const reimportProgress = document.getElementById('browser-reimport-progress') as HTMLProgressElement
let importAccountGeneration = 0
interface ImportSession { client: BrowserReimportClient; runner: BrowserReimportRunner; account: string; generation: number }
let importSession: ImportSession | null = null
let importSessionPending: Promise<ImportSession> | null = null
let reimportPoll: ReturnType<typeof setTimeout> | undefined
let missingItems: BookmarkImportItem[] | null = null
let missingReading = false
let missingBusy = false
let missingReadGeneration = 0
let missingReadAbort: AbortController | null = null
let missingUploadAbort: AbortController | null = null
let missingCloseRequested = false
let missingStat: ImportStat | null = null
let missingKey = ''
let fullItems: BookmarkImportItem[] | null = null
let fullPreflight: BrowserReimportPreflight | null = null
let fullReading = false
let fullReadGeneration = 0
let fullReadAbort: AbortController | null = null
let fullPreviewMode = true
let fullMessage = ''
let fullError = false
let downloadingBackup = false

function importErrorText(error: unknown): string {
    const e = reimportError(error)
    if (e.code === 'library_changed') return '管理台数据已变化；请重新读取与预检，并核对新数量后再次确认。不会自动重试确认。'
    return `${e.hint}${e.code === 'request_failed' ? '' : `（${e.code}）`}`
}
function browserImportWritesBlocked(): boolean {
    const view = importSession?.runner.view
    return missingBusy || Boolean(view?.busy || view?.commitLocked || view?.unknownCreate || view?.releaseError || isActiveReimportTask(view?.task ?? null) || fullPreflight?.activeTask)
}
function browserImportIdentityBusy(): boolean {
    return missingBusy || importSession?.runner.view.busy === true
}
function updateImportControls(): void {
    const blocked = browserImportWritesBlocked()
    $('reimport-run').disabled = blocked || missingReading || fullReading
    // 有活动任务时此按钮仍能打开详情，但不能开始另一轮。
    $('browser-reimport-run').disabled = missingBusy || missingReading || fullReading
    for (const id of ['sync-master', 'sync-now', 'sync-confirm-delete', 'sync-cancel-delete', 'inbox', 'sweep', 'inbox-parent'])
        $(id).disabled = blocked || syncActionInFlight
    for (const id of ['server-select', 'server-remove', 'acct-switch', 'cloud-login', 'cloud-register-btn', 'add-save'])
        $(id).disabled = browserImportIdentityBusy()
    $('missing-confirm').disabled = missingBusy || missingReading || !missingItems?.length || isActiveReimportTask(importSession?.runner.view.task ?? null)
    $('missing-refresh').disabled = missingBusy || missingReading
    missingScope.disabled = missingBusy
}
function paintCounts(counts: BrowserReimportCounts | null): void {
    for (const [id, value] of [
        ['reimport-count-bookmarks', counts?.bookmarks], ['reimport-count-folders', counts?.folders],
        ['reimport-count-materials', counts?.materials], ['reimport-count-private', counts?.privateBookmarks],
    ] as const) $(id).textContent = value === undefined ? '—' : String(value)
}
function reimportStateText(session: ImportSession): string {
    const view = session.runner.view
    const task = view.task
    if (view.commitLocked) return '正在提交：服务器正在备份并原子替换，不能取消、重复提交或关闭此对话框。请等待状态确认。'
    if (view.phase === 'pausing') return '正在停稳本机写入并确认设备同步已关闭…'
    if (view.phase === 'creating') return '正在创建暂存任务，管理台原库尚未替换…'
    if (view.phase === 'cancelling') return '正在取消暂存任务；收到服务器确认前不会把关闭当作已撤销。'
    if (view.phase === 'cancelled') return '已取消，未创建重导任务，管理台原库未替换。'
    if (view.unknownCreate) return '任务创建回包未确认，请刷新任务状态；不能重新确认，也不能假定任务不存在。'
    if (task?.state === 'uploading') return view.busy
        ? `暂存中：${task.received}/${task.total} 条。正式库未替换，双向同步保持关闭。`
        : `已暂存 ${task.received}/${task.total} 条，正式库未替换。刷新后不自动续传或提交；可取消后重新预检。`
    if (task?.state === 'completed' && task.report) return `重新导入完成：入库 ${task.report.imported} 条 · 重复跳过 ${task.report.skippedDuplicate} · 无效跳过 ${task.report.skippedInvalid} · 继承私密 ${task.report.privateRestored} 条。本次完成时双向同步保持关闭。`
    if (task?.state === 'failed') return `重新导入失败，原库未替换：${task.error?.hint ?? '请重新预检后再试。'}`
    if (task?.state === 'cancelled' || task?.state === 'expired') return `暂存任务已${task.state === 'cancelled' ? '取消' : '过期'}，管理台原库未替换；本次操作未自动重开双向同步。`
    if (view.phase === 'checking') return '正在读取服务器任务状态…'
    return ''
}
function paintReimport(session: ImportSession): void {
    if (session.generation !== importAccountGeneration) return
    const view = session.runner.view
    const task = view.task
    const active = isActiveReimportTask(task)
    let status = reimportStateText(session)
    if (view.error) status = `${importErrorText(view.error)}${status ? ` ${status}` : ''}`
    if (view.releaseError) status += ` ${importErrorText(view.releaseError)} 双向同步不会自动重开。`
    const backupInfo = task?.backup ? `服务器原始备份：${task.backup.filename}（${new Date(task.backup.createdAt).toLocaleString()}）` : ''
    if (!missingBusy) msg(pageImportMsg, `${status}${backupInfo ? ` ${backupInfo}` : ''}`, !view.error && !view.releaseError)
    if (active || view.phase === 'pausing' || view.phase === 'creating') syncMaster.checked = false
    if (reimportDialog.open) {
        paintCounts(fullPreviewMode ? fullPreflight?.counts ?? null : task?.before ?? null)
        $('browser-reimport-count-title').textContent = fullPreviewMode ? '将替换的全库数据' : '本次操作前的全库数据'
        if (!fullPreviewMode && task) {
            reimportScope.value = task.scope
            $('browser-reimport-source').textContent = `此前确认的来源有效链接：${task.total} 条 · 已暂存 ${task.received} 条`
        }
        const locked = view.commitLocked
        const pending = active || view.unknownCreate || locked
        $('browser-reimport-confirm').disabled = fullReading || view.busy || pending || Boolean(view.releaseError) || !fullItems?.length || !fullPreflight || Boolean(fullPreflight.activeTask)
        $('browser-reimport-confirm').hidden = !fullPreviewMode
        $('browser-reimport-cancel').disabled = locked || (view.busy && (view.phase === 'cancelling' || Boolean(task && !active)))
        $('browser-reimport-cancel').textContent = task && !active ? '关闭' : pending || view.busy ? '取消重新导入' : fullPreviewMode ? '取消' : '关闭'
        $('browser-reimport-refresh').disabled = fullReading || view.busy || downloadingBackup
        $('browser-reimport-refresh').textContent = pending || view.releaseError ? '刷新任务状态' : '重新读取与预检'
        reimportScope.disabled = view.busy || pending || !fullPreviewMode
        reimportDialog.setAttribute('closedby', locked ? 'none' : 'closerequest')
        $('browser-reimport-commit-note').textContent = locked ? '正在提交，请等待服务器确认结果；此时不能取消或关闭。' : ''
        const progressVisible = fullReading || view.busy || pending || (!fullPreviewMode && Boolean(task))
        $('browser-reimport-progress-wrap').hidden = !progressVisible
        $('browser-reimport-progress-label').textContent = locked ? '正在备份并提交' : '来源暂存进度'
        reimportProgress.max = Math.max(task?.total ?? fullItems?.length ?? 1, 1)
        if (!fullReading && task && !locked) reimportProgress.value = task.received
        else reimportProgress.removeAttribute('value')
        const detail = fullPreviewMode ? fullMessage : status
        msg($('browser-reimport-msg'), detail, fullPreviewMode ? !fullError : !view.error && !view.releaseError)
        const result = !fullPreviewMode && task && !active
        $('browser-reimport-result').hidden = !result
        $('browser-reimport-report').textContent = result ? reimportStateText(session) : ''
        $('browser-reimport-backup').textContent = backupInfo
        $('browser-reimport-download').hidden = !result || !task?.backup
        $('browser-reimport-download').disabled = downloadingBackup
    }
    updateImportControls()
    clearTimeout(reimportPoll)
    if (!view.busy && (active || view.commitLocked || view.unknownCreate)) {
        reimportPoll = setTimeout(async () => {
            if (session !== importSession || session.generation !== importAccountGeneration) return
            await session.runner.refresh() // 只读恢复；不续传、不确认、不延长服务器上传 TTL
        }, BROWSER_REIMPORT_POLL_MS)
    }
}

/** device getter 的首次注册会走动态 api()；这里仅使用同一个本地 ID，不发额外网络请求。 */
async function localImportDeviceId(): Promise<string> {
    const stored = await browser.storage.local.get('mfDeviceId')
    if (typeof stored.mfDeviceId === 'string' && stored.mfDeviceId) return stored.mfDeviceId
    const id = crypto.randomUUID()
    await browser.storage.local.set({ mfDeviceId: id })
    return id
}
async function sessionForImports(): Promise<ImportSession> {
    if (importSession) { await importSession.client.checkIdentity(); return importSession }
    if (importSessionPending) return importSessionPending
    const generation = importAccountGeneration
    const pending = (async () => {
        const cfg = await getConfig()
        const client = new BrowserReimportClient(cfg, {
            readConfig: getConfig,
            sendMessage: async message => await browser.runtime.sendMessage(message),
            isCurrent: () => generation === importAccountGeneration,
        })
        const deviceId = await client.local(localImportDeviceId)
        const session: ImportSession = {
            client, generation, account: `${hostOf(cfg.serverUrl)} · ${cfg.accountName ?? '当前账号'}`,
            runner: new BrowserReimportRunner(client, deviceId, () => paintReimport(session)),
        }
        if (generation !== importAccountGeneration) { client.abort(); throw new BrowserReimportError('account_changed', '服务或账号已变化，请重新打开。') }
        importSession = session
        return session
    })()
    importSessionPending = pending
    try { return await pending } finally { if (importSessionPending === pending) importSessionPending = null }
}
/** 自身切服/登出在 await 前失效；storage 事件还覆盖其他页面换号与 A→B→A。 */
function invalidateBrowserImports(): void {
    ++importAccountGeneration
    importSession?.client.abort()
    importSession = null
    importSessionPending = null
    clearTimeout(reimportPoll)
    missingReadAbort?.abort()
    missingUploadAbort?.abort()
    fullReadAbort?.abort()
    ++missingReadGeneration
    ++fullReadGeneration
    missingItems = fullItems = null
    fullPreflight = null
    missingBusy = missingReading = fullReading = downloadingBackup = false
    syncActionInFlight = false
    if (missingDialog.open) missingDialog.close()
    if (reimportDialog.open) reimportDialog.close()
    for (const id of ['missing-account', 'missing-msg', 'browser-reimport-account', 'browser-reimport-msg', 'browser-reimport-report', 'browser-reimport-backup', 'browser-reimport-commit-note'])
        $(id).textContent = ''
    $('browser-reimport-result').hidden = true
    $('browser-reimport-download').hidden = true
    $('browser-reimport-confirm').disabled = true
    paintCounts(null)
    msg(pageImportMsg, '')
    updateImportControls()
}
async function refreshCurrentBrowserReimport(): Promise<void> {
    const generation = importAccountGeneration
    try {
        const session = await sessionForImports()
        await session.runner.refresh()
    } catch (error) {
        if (generation === importAccountGeneration) msg(pageImportMsg, `任务状态不可用：${importErrorText(error)}`, false)
    }
}
browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !['serverUrl', 'token'].some(key => changes[key] && changes[key].oldValue !== changes[key].newValue)) return
    invalidateBrowserImports()
    void refreshCurrentBrowserReimport()
})
window.addEventListener('pagehide', () => {
    // 页面离开不等于撤销服务端任务；下次 GET current 恢复，绝不自动 commit。
    ++importAccountGeneration
    importSession?.client.abort()
    missingReadAbort?.abort()
    missingUploadAbort?.abort()
    fullReadAbort?.abort()
    clearTimeout(reimportPoll)
})
function requestDialogClose(dialog: HTMLDialogElement): void {
    const native = dialog as HTMLDialogElement & { requestClose?: () => void }
    if (typeof native.requestClose === 'function') native.requestClose()
    else if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close()
}
const browserSource = async () => await browser.bookmarks.getTree() as unknown as TreeNode[]

// 补入共用 welcome 的 ingest 内核，仅注入身份绑定请求，不改变原来的分批/幂等/断点口径。
async function readMissingSource(): Promise<void> {
    const readGeneration = ++missingReadGeneration
    const generation = importAccountGeneration
    missingReadAbort?.abort()
    const controller = new AbortController()
    missingReadAbort = controller
    missingItems = null
    missingStat = null
    missingKey = newImportKey('options-missing')
    missingReading = true
    $('missing-source').textContent = '正在读取浏览器书签…'
    msg($('missing-msg'), '')
    $('missing-progress-wrap').hidden = true
    updateImportControls()
    try {
        const session = await sessionForImports()
        const source = await session.client.local(() => readBrowserImportSource(browserSource, missingScope.value as BrowserReimportScope), controller.signal)
        if (readGeneration !== missingReadGeneration || generation !== importAccountGeneration || !missingDialog.open) return
        missingItems = source
        $('missing-account').textContent = session.account
        $('missing-source').textContent = `来源有效链接：${source.length} 条（仅 http/https）`
        if (!source.length) msg($('missing-msg'), '所选范围没有有效链接，未开始补入。可换一个范围或取消。', false)
    } catch (error) {
        if (readGeneration !== missingReadGeneration || generation !== importAccountGeneration || !missingDialog.open) return
        $('missing-source').textContent = '来源未读取成功（数量未知）'
        msg($('missing-msg'), `读取失败：${importErrorText(error)}`, false)
    } finally {
        if (readGeneration === missingReadGeneration && generation === importAccountGeneration) { missingReading = false; updateImportControls() }
    }
}
$('reimport-run').addEventListener('click', () => {
    if (browserImportWritesBlocked() || syncActionInFlight || missingDialog.open) return
    missingScope.value = 'all'
    $('missing-account').textContent = ''
    missingCloseRequested = false
    $('missing-cancel').textContent = '取消'
    missingDialog.showModal()
    void readMissingSource()
})
missingScope.addEventListener('change', () => void readMissingSource())
$('missing-refresh').addEventListener('click', () => void readMissingSource())
$('missing-confirm').addEventListener('click', async () => {
    if (missingBusy || missingReading || !missingItems?.length || browserImportWritesBlocked()) return
    missingBusy = true // 同帧锁，配置/读取均在锁后 await
    missingCloseRequested = false
    const generation = importAccountGeneration
    const controller = new AbortController()
    missingUploadAbort = controller
    const source = missingItems
    $('missing-progress-wrap').hidden = false
    missingProgress.max = source.length
    missingProgress.value = (missingStat?.imported ?? 0) + (missingStat?.skipped ?? 0) + (missingStat?.invalid ?? 0)
    updateImportControls()
    try {
        const session = await sessionForImports()
        const request: BoundImportRequest = async <T>(path: string, init?: RequestInit & { idempotencyKey?: string }) =>
            await session.client.request<T>(path, { ...init, signal: controller.signal })
        const stat = await importItems(source, missingKey, progress => {
            if (generation !== importAccountGeneration) return
            missingStat = progress
            missingProgress.value = progress.imported + progress.skipped + progress.invalid
            const text = `补入中：第 ${progress.batch}/${progress.batches} 批 · 新增 ${progress.imported} 条 · 已存在 ${progress.skipped} 条`
            msg($('missing-msg'), text)
            msg(pageImportMsg, text)
        }, missingStat, { request, deviceId: session.runner.deviceId })
        if (generation !== importAccountGeneration) return
        const text = `补入完成：新增 ${stat.imported} 条 · 已存在 ${stat.skipped} 条原样保留 · 无效跳过 ${stat.invalid} 条（未移动、未改目录）。`
        msg($('missing-msg'), text)
        msg(pageImportMsg, text)
        missingItems = null
        $('missing-cancel').textContent = '关闭'
        void refreshServerOverview()
    } catch (error) {
        if (generation !== importAccountGeneration) return
        const text = controller.signal.aborted
            ? `已停止后续批次，已确认新增 ${missingStat?.imported ?? 0} 条；在途批次结果可能未确认，再次补入会按 URL 去重，不撤销已入库数据。`
            : `补入中断：${importErrorText(error)} 已确认的批次保留，可重试未确认批次。`
        msg($('missing-msg'), text, false)
        msg(pageImportMsg, text, false)
    } finally {
        if (generation === importAccountGeneration) {
            missingBusy = false
            updateImportControls()
            if (missingCloseRequested && missingDialog.open) missingDialog.close()
        }
    }
})
missingDialog.addEventListener('cancel', event => {
    if (!missingBusy) return // 读取/确认阶段沿用原生 Esc 关闭
    event.preventDefault()
    missingCloseRequested = true
    missingUploadAbort?.abort()
    msg($('missing-msg'), '正在停止后续批次；已补入的内容不会因关闭而撤销。')
})
$('missing-cancel').addEventListener('click', () => requestDialogClose(missingDialog))
missingDialog.addEventListener('close', () => {
    missingDialog.returnValue = ''
    ++missingReadGeneration
    missingReadAbort?.abort()
    missingReading = false
    updateImportControls()
})

async function prepareFullImport(): Promise<void> {
    const readGeneration = ++fullReadGeneration
    const generation = importAccountGeneration
    fullReadAbort?.abort()
    const controller = new AbortController()
    fullReadAbort = controller
    fullPreviewMode = true
    fullItems = null
    fullPreflight = null
    fullReading = true
    fullMessage = '正在读取浏览器书签，再获取服务器真实预检…'
    fullError = false
    $('browser-reimport-source').textContent = '正在读取浏览器书签…'
    paintCounts(null)
    $('browser-reimport-confirm').disabled = true
    if (importSession) paintReimport(importSession)
    updateImportControls()
    const current = () => readGeneration === fullReadGeneration && generation === importAccountGeneration && reimportDialog.open
    try {
        const session = await sessionForImports()
        if (!current()) return
        $('browser-reimport-account').textContent = session.account
        if (isActiveReimportTask(session.runner.view.task) || session.runner.view.commitLocked || session.runner.view.unknownCreate) {
            fullPreviewMode = false
            await session.runner.refresh()
            return
        }
        const scope = reimportScope.value as BrowserReimportScope
        const source = await session.client.local(() => readBrowserImportSource(browserSource, scope), controller.signal)
        if (!current()) return
        fullItems = source
        $('browser-reimport-source').textContent = `来源有效链接：${source.length} 条（仅 http/https）`
        // 先读来源再预检；不从概览或缓存猜全库/私密数量。
        const preflight = await session.client.preflight(controller.signal)
        if (!current()) return
        fullPreflight = preflight
        if (preflight.activeTask) {
            fullMessage = '当前账号已有活动重导任务，不能新建。请先处理已有任务，再重新预检。'
            fullError = true
            if (preflight.activeTask.deviceId === session.runner.deviceId) {
                fullPreviewMode = false
                await session.runner.refresh()
            }
        } else if (!source.length) {
            fullMessage = '所选范围没有有效链接，未创建任务，也不会清空管理台。请选择其他范围或取消。'
            fullError = true
        } else fullMessage = `来源 ${source.length} 条有效链接；请核对全库数量与替换范围，再主动确认。尚未改动管理台或本机书签。`
    } catch (error) {
        if (!current()) return
        fullError = true
        fullMessage = `无法确认来源或预检：${importErrorText(error)}`
        if (fullItems === null) $('browser-reimport-source').textContent = '来源未读取成功（数量未知）'
        fullPreflight = null
    } finally {
        if (current()) {
            fullReading = false
            if (importSession) paintReimport(importSession)
            else msg($('browser-reimport-msg'), fullMessage, !fullError)
            updateImportControls()
        }
    }
}
$('browser-reimport-run').addEventListener('click', async () => {
    if (missingBusy || missingReading || syncActionInFlight || reimportDialog.open) return
    fullPreviewMode = false
    fullItems = null
    fullPreflight = null
    fullMessage = ''
    fullReading = true
    fullError = false
    reimportScope.value = 'all'
    reimportDialog.setAttribute('closedby', importSession?.runner.view.commitLocked ? 'none' : 'closerequest')
    $('browser-reimport-cancel').disabled = importSession?.runner.view.commitLocked === true
    $('browser-reimport-result').hidden = true
    $('browser-reimport-download').hidden = true
    $('browser-reimport-confirm').hidden = true
    $('browser-reimport-confirm').disabled = true
    $('browser-reimport-account').textContent = ''
    $('browser-reimport-source').textContent = '正在读取任务状态…'
    paintCounts(null)
    reimportDialog.showModal()
    const generation = importAccountGeneration
    try {
        const session = await sessionForImports()
        if (generation !== importAccountGeneration || !reimportDialog.open) return
        $('browser-reimport-account').textContent = session.account
        if (!session.runner.view.busy) await session.runner.refresh()
        if (generation !== importAccountGeneration || !reimportDialog.open) return
        fullReading = false
        if (session.runner.view.task || session.runner.view.unknownCreate || session.runner.view.commitLocked || session.runner.view.error) {
            paintReimport(session) // 恢复旧任务和备份，不自动续传，也不要求用户再确认旧 commit
        } else await prepareFullImport()
    } catch (error) {
        if (generation !== importAccountGeneration || !reimportDialog.open) return
        fullReading = false
        fullPreviewMode = true
        fullError = true
        fullMessage = importErrorText(error)
        msg($('browser-reimport-msg'), fullMessage, false)
        $('browser-reimport-refresh').disabled = false
        updateImportControls()
    }
})
reimportScope.addEventListener('change', () => void prepareFullImport())
$('browser-reimport-refresh').addEventListener('click', async () => {
    const session = importSession
    if (fullReading || session?.runner.view.busy) return
    if (session && (isActiveReimportTask(session.runner.view.task) || session.runner.view.unknownCreate || session.runner.view.commitLocked || session.runner.view.releaseError)) {
        fullPreviewMode = false
        await session.runner.refresh()
    } else await prepareFullImport()
})
$('browser-reimport-confirm').addEventListener('click', async () => {
    const session = importSession
    if (!session || fullReading || browserImportWritesBlocked() || !fullPreflight || !fullItems?.length || fullPreflight.activeTask) return
    const source = fullItems
    const preflight = fullPreflight
    const scope = reimportScope.value as BrowserReimportScope
    fullPreviewMode = false
    fullPreflight = null // revision 只能用于本次显式确认；过期后必须重新预检和确认
    const key = newImportKey('browser-reimport') // 同一个 nonce 贯穿停稳、续租、任务与释放
    await session.runner.start({ items: source, scope, preflight, key })
    if (session.generation === importAccountGeneration) {
        void refreshSyncStatus()
        if (session.runner.view.task?.state === 'completed') void refreshServerOverview()
    }
})
async function cancelFullImport(): Promise<void> {
    const session = importSession
    if (!session) { reimportDialog.close(); return }
    if (session.runner.view.commitLocked) {
        msg($('browser-reimport-msg'), '正在提交，不能取消或关闭；请等待服务器确认结果。', false)
        return
    }
    if (session.runner.view.busy && session.runner.view.task && !isActiveReimportTask(session.runner.view.task)) {
        msg($('browser-reimport-msg'), '服务器结果已确认，正在解除本轮临时暂停，请稍候再关闭。')
        return
    }
    await session.runner.cancel()
    if (session !== importSession || !reimportDialog.open) return
    const view = session.runner.view
    if (!view.error && !view.releaseError && !view.unknownCreate && !isActiveReimportTask(view.task) && !view.commitLocked)
        reimportDialog.close()
}
reimportDialog.addEventListener('cancel', event => {
    const view = importSession?.runner.view
    if (view?.commitLocked || view?.busy || view?.unknownCreate || isActiveReimportTask(view?.task ?? null) || view?.releaseError) {
        event.preventDefault()
        void cancelFullImport() // 先取消服务器暂存；不能把普通关闭等同于已撤销
    }
})
$('browser-reimport-cancel').addEventListener('click', () => requestDialogClose(reimportDialog))
reimportDialog.addEventListener('close', () => {
    reimportDialog.returnValue = ''
    ++fullReadGeneration
    fullReadAbort?.abort()
    fullReading = false
    if (fullPreviewMode) { fullPreflight = null; fullItems = null }
    updateImportControls()
})
$('browser-reimport-open-admin').addEventListener('click', async () => {
    const session = importSession
    if (!session) return
    try {
        await session.client.local(async () => { await browser.tabs.create({ url: `${session.client.identity.serverUrl.replace(/\/+$/, '')}/#bookmarks` }) })
    } catch (error) {
        if (session === importSession) msg($('browser-reimport-msg'), `打开管理台失败：${importErrorText(error)}`, false)
    }
})
$('browser-reimport-download').addEventListener('click', async () => {
    const session = importSession
    const task = session?.runner.view.task
    if (!session || !task?.backup || downloadingBackup) return
    downloadingBackup = true
    $('browser-reimport-download').disabled = true
    try {
        // 只有这个主动点击处理器创建 download，不导出重建后的当前库，不自动触发任何下载。
        const blob = await session.client.backup(task.id)
        await session.client.checkIdentity()
        if (session !== importSession) return
        const url = URL.createObjectURL(blob)
        const anchor = document.createElement('a')
        anchor.href = url
        anchor.download = task.backup.filename.split(/[\\/]/).pop() || 'my-favorites-original-backup.json'
        anchor.hidden = true
        document.body.appendChild(anchor)
        anchor.click()
        anchor.remove()
        const BACKUP_DOWNLOAD_URL_TTL_MS = 60_000 // 留出浏览器接管附件的时间，再释放 Blob 引用
        setTimeout(() => URL.revokeObjectURL(url), BACKUP_DOWNLOAD_URL_TTL_MS)
        msg($('browser-reimport-msg'), '已请求下载本次清空前的原始备份（不是重建后的当前库导出）。')
    } catch (error) {
        if (session === importSession) msg($('browser-reimport-msg'), `备份下载失败：${importErrorText(error)}`, false)
    } finally {
        if (session === importSession) { downloadingBackup = false; $('browser-reimport-download').disabled = false }
    }
})

$('inbox').addEventListener('click', async () => {
    const el = $('msg-inbox')
    await browser.runtime.sendMessage({ type: 'setup-inbox' }, () => {
        msg(el, '收纳盒已创建（书签栏可见「收纳盒」）')
    })
})

// ---------- 原型 07：投递口位置 / 立即清扫 ----------
const parentSel = $('inbox-parent') as unknown as HTMLSelectElement

async function loadInboxParent(): Promise<void> {
    const { inboxParent } = await browser.storage.local.get(['inboxParent'])
    parentSel.value = (inboxParent as string) ?? '1'
}
void loadInboxParent()

parentSel.addEventListener('change', async () => {
    await browser.storage.local.set({ inboxParent: parentSel.value })
    await browser.runtime.sendMessage({ type: 'setup-inbox' }, () => {
        msg($('msg-inbox'), parentSel.value === '2' ? '已移到「其他书签」下' : '已移到书签栏')
    })
})

$('sweep').addEventListener('click', async () => {
    const el = $('msg-inbox')
    msg(el, '清扫中…')
    await browser.runtime.sendMessage({ type: 'sweep-inbox' }, (res: { moved?: number } | undefined) => {
        msg(el, `已归位 ${res?.moved ?? 0} 条（可在 popup「收纳盒」查看/撤销）`)
    })
})

// ---------- 管理台统一设置入口 ----------
$('open-notification-settings').addEventListener('click', () => void openAdmin('settings/notify', $('msg-settings')))
$('open-privacy-settings').addEventListener('click', () => void openAdmin('settings/privacy', $('msg-settings')))

// ---------- 自动概览：与连接探测并行，切服务/账号取消旧请求，失败可见 ----------
let overviewGeneration = 0
let overviewController: AbortController | undefined

async function refreshServerOverview(): Promise<void> {
    const generation = ++overviewGeneration
    overviewController?.abort()
    const controller = new AbortController()
    overviewController = controller
    const statsEl = $('stats')
    const modelEl = $('about-model')
    const refresh = $('refresh')
    const showStatsMessage = (text: string) => {
        const hint = document.createElement('p')
        hint.className = 'stats-message'
        hint.textContent = text
        statsEl.replaceChildren(hint)
    }
    refresh.disabled = true
    statsEl.setAttribute('aria-busy', 'true')
    showStatsMessage('正在加载概览…')
    modelEl.textContent = '正在加载…'

    try {
        const cfg = await getConfig()
        if (generation !== overviewGeneration) return
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
        const headers = cfg.token ? { Authorization: `Bearer ${cfg.token}` } : undefined
        // 同一次配置快照绑定地址与令牌，避免切服期间把旧令牌发往新服务。
        const read = async <T>(pathname: string): Promise<T> => {
            const res = await fetch(`${cfg.serverUrl.replace(/\/$/, '')}/api/v1${pathname}`, { headers, signal })
            if (!res.ok)
                throw new Error(
                    res.status === 401 || res.status === 403 ? '请先登录或重新登录' : `服务端返回 HTTP ${res.status}`,
                )
            return (await res.json()) as T
        }
        await Promise.all([
            (async () => {
                try {
                    const stats = await read<{ total: number; folders: number; navSites: number }>('/stats')
                    if (generation !== overviewGeneration) return
                    const items = [
                        ['书签', stats.total],
                        ['目录', stats.folders],
                        ['导航站', stats.navSites],
                    ] as const
                    statsEl.replaceChildren(
                        ...items.map(([label, value]) => {
                            const item = document.createElement('dl')
                            const term = document.createElement('dt')
                            const count = document.createElement('dd')
                            term.textContent = label
                            count.textContent = String(value)
                            item.append(term, count)
                            return item
                        }),
                    )
                } catch (err) {
                    if (generation !== overviewGeneration) return
                    showStatsMessage(
                        `概览加载失败：${err instanceof Error ? err.message : String(err)}。可点击刷新重试。`,
                    )
                } finally {
                    if (generation === overviewGeneration) statsEl.setAttribute('aria-busy', 'false')
                }
            })(),
            (async () => {
                try {
                    const rows =
                        await read<Array<{ purpose_models: Record<string, string>; enabled: number }>>(
                            '/settings/providers',
                        )
                    if (generation !== overviewGeneration) return
                    const active = rows.find(r => r.enabled === 1)
                    const model = active
                        ? (active.purpose_models['organize'] ?? Object.values(active.purpose_models)[0])
                        : null
                    modelEl.textContent = model ?? '未配置，使用规则引擎'
                } catch (err) {
                    if (generation !== overviewGeneration) return
                    modelEl.textContent = `暂不可用：${err instanceof Error ? err.message : String(err)}`
                }
            })(),
        ])
    } catch (err) {
        if (generation !== overviewGeneration) return
        const reason = err instanceof Error ? err.message : String(err)
        showStatsMessage(`概览加载失败：${reason}`)
        modelEl.textContent = `暂不可用：${reason}`
    } finally {
        if (generation === overviewGeneration) {
            refresh.disabled = false
            statsEl.setAttribute('aria-busy', 'false')
        }
    }
}

$('refresh').addEventListener('click', () => void refreshServerOverview())
$('about-version').textContent = `扩展 v${browser.runtime.getManifest().version}`

// 状态机与监听器全部装好后再启动，避免初始 storage 回调命中尚未初始化的账号代数。
void (async () => {
    await loadEntries()
    const cfg = await getConfig()
    const initial =
        cfg.serverUrl && (cfg.serverUrl === OFFICIAL_CLOUD_URL || entries.some(s => s.url === cfg.serverUrl))
            ? cfg.serverUrl
            : (entries[0]?.url ?? OFFICIAL_CLOUD_URL)
    renderSelect(initial)
    await activate(initial)
    void refreshSyncStatus()
})()
