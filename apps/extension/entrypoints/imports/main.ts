import { msg, hostOf } from '../../src/lib/panel'
import { openAdminPage } from '../../src/lib/open-admin'
import { browser } from 'wxt/browser'
import { getConfig } from '../../src/lib/api'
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
    type BoundImportRequest,
} from '../../src/lib/browser-reimport'

const $ = (id: string) => document.getElementById(id) as HTMLInputElement

const missingDialog = document.getElementById('missing-dialog') as HTMLDialogElement
const reimportDialog = document.getElementById('browser-reimport-dialog') as HTMLDialogElement
const missingScope = document.getElementById('missing-scope') as HTMLSelectElement
const reimportScope = document.getElementById('browser-reimport-scope') as HTMLSelectElement
const pageImportMsg = $('msg-reimport')
const missingProgress = document.getElementById('missing-progress') as HTMLProgressElement
const reimportProgress = document.getElementById('browser-reimport-progress') as HTMLProgressElement
let importAccountGeneration = 0
interface ImportSession {
    client: BrowserReimportClient
    runner: BrowserReimportRunner
    account: string
    generation: number
}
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
    if (e.code === 'library_changed')
        return '管理台数据已变化；请重新读取与预检，并核对新数量后再次确认。不会自动重试确认。'
    return `${e.hint}${e.code === 'request_failed' ? '' : `（${e.code}）`}`
}
function browserImportWritesBlocked(): boolean {
    const view = importSession?.runner.view
    return (
        missingBusy ||
        Boolean(
            view?.busy ||
            reimportOwnsSyncState(view ?? null) ||
            view?.releaseError ||
            fullPreflight?.activeTask,
        )
    )
}
function updateImportControls(): void {
    const blocked = browserImportWritesBlocked()
    $('reimport-run').disabled = blocked || missingReading || fullReading
    // 有活动任务时此按钮仍能打开详情，但不能开始另一轮。
    $('browser-reimport-run').disabled = missingBusy || missingReading || fullReading
    $('missing-confirm').disabled =
        missingBusy ||
        missingReading ||
        !missingItems?.length ||
        isActiveReimportTask(importSession?.runner.view.task ?? null)
    $('missing-refresh').disabled = missingBusy || missingReading
    missingScope.disabled = missingBusy
}
function paintCounts(counts: BrowserReimportCounts | null): void {
    for (const [id, value] of [
        ['reimport-count-bookmarks', counts?.bookmarks],
        ['reimport-count-folders', counts?.folders],
        ['reimport-count-materials', counts?.materials],
        ['reimport-count-private', counts?.privateBookmarks],
    ] as const)
        $(id).textContent = value === undefined ? '—' : String(value)
}
function reimportStateText(session: ImportSession): string {
    const view = session.runner.view
    const task = view.task
    if (view.commitLocked)
        return '正在提交：服务器正在备份并原子替换，不能取消、重复提交或关闭此对话框。请等待状态确认。'
    if (view.phase === 'pausing') return '正在停稳本机写入并确认设备同步已关闭…'
    if (view.phase === 'creating') return '正在创建暂存任务，管理台原库尚未替换…'
    if (view.phase === 'cancelling') return '正在取消暂存任务；收到服务器确认前不会把关闭当作已撤销。'
    if (view.phase === 'cancelled') return '已取消，未创建重导任务，管理台原库未替换。'
    if (view.unknownCreate) return '任务创建回包未确认，请刷新任务状态；不能重新确认，也不能假定任务不存在。'
    if (task?.state === 'uploading')
        return view.busy
            ? `暂存中：${task.received}/${task.total} 条。正式库未替换，双向同步保持关闭。`
            : `已暂存 ${task.received}/${task.total} 条，正式库未替换。刷新后不自动续传或提交；可取消后重新预检。`
    if (task?.state === 'completed' && task.report)
        return `重新导入完成：入库 ${task.report.imported} 条 · 重复跳过 ${task.report.skippedDuplicate} · 无效跳过 ${task.report.skippedInvalid} · 继承私密 ${task.report.privateRestored} 条。本次完成时双向同步保持关闭。`
    if (task?.state === 'failed') return `重新导入失败，原库未替换：${task.error?.hint ?? '请重新预检后再试。'}`
    if (task?.state === 'cancelled' || task?.state === 'expired')
        return `暂存任务已${task.state === 'cancelled' ? '取消' : '过期'}，管理台原库未替换；本次操作未自动重开双向同步。`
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
    const backupInfo = task?.backup
        ? `服务器原始备份：${task.backup.filename}（${new Date(task.backup.createdAt).toLocaleString()}）`
        : ''
    if (!missingBusy)
        msg(pageImportMsg, `${status}${backupInfo ? ` ${backupInfo}` : ''}`, !view.error && !view.releaseError)
    if (reimportDialog.open) {
        paintCounts(fullPreviewMode ? (fullPreflight?.counts ?? null) : (task?.before ?? null))
        $('browser-reimport-count-title').textContent = fullPreviewMode ? '将替换的全库数据' : '本次操作前的全库数据'
        if (!fullPreviewMode && task) {
            reimportScope.value = task.scope
            $('browser-reimport-source').textContent =
                `此前确认的来源有效链接：${task.total} 条 · 已暂存 ${task.received} 条`
        }
        const locked = view.commitLocked
        const pending = active || view.unknownCreate || locked
        $('browser-reimport-confirm').disabled =
            fullReading ||
            view.busy ||
            pending ||
            Boolean(view.releaseError) ||
            !fullItems?.length ||
            !fullPreflight ||
            Boolean(fullPreflight.activeTask)
        $('browser-reimport-confirm').hidden = !fullPreviewMode
        $('browser-reimport-cancel').disabled =
            locked || (view.busy && (view.phase === 'cancelling' || Boolean(task && !active)))
        $('browser-reimport-cancel').textContent =
            task && !active ? '关闭' : pending || view.busy ? '取消重新导入' : fullPreviewMode ? '取消' : '关闭'
        $('browser-reimport-refresh').disabled = fullReading || view.busy || downloadingBackup
        $('browser-reimport-refresh').textContent = pending || view.releaseError ? '刷新任务状态' : '重新读取与预检'
        reimportScope.disabled = view.busy || pending || !fullPreviewMode
        reimportDialog.setAttribute('closedby', locked ? 'none' : 'closerequest')
        $('browser-reimport-commit-note').textContent = locked
            ? '正在提交，请等待服务器确认结果；此时不能取消或关闭。'
            : ''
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
    if (importSession) {
        await importSession.client.checkIdentity()
        return importSession
    }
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
            client,
            generation,
            account: `${hostOf(cfg.serverUrl)} · ${cfg.accountName ?? '当前账号'}`,
            runner: new BrowserReimportRunner(client, deviceId, () => paintReimport(session)),
        }
        if (generation !== importAccountGeneration) {
            client.abort()
            throw new BrowserReimportError('account_changed', '服务或账号已变化，请重新打开。')
        }
        importSession = session
        return session
    })()
    importSessionPending = pending
    try {
        return await pending
    } finally {
        if (importSessionPending === pending) importSessionPending = null
    }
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
    if (missingDialog.open) missingDialog.close()
    if (reimportDialog.open) reimportDialog.close()
    for (const id of [
        'missing-account',
        'missing-msg',
        'browser-reimport-account',
        'browser-reimport-msg',
        'browser-reimport-report',
        'browser-reimport-backup',
        'browser-reimport-commit-note',
    ])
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
        if (generation === importAccountGeneration)
            msg(pageImportMsg, `任务状态不可用：${importErrorText(error)}`, false)
    }
}
browser.storage.onChanged.addListener((changes, area) => {
    if (
        area !== 'local' ||
        !['serverUrl', 'token'].some(key => changes[key] && changes[key].oldValue !== changes[key].newValue)
    )
        return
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
const browserSource = async () => (await browser.bookmarks.getTree()) as unknown as TreeNode[]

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
        const source = await session.client.local(
            () => readBrowserImportSource(browserSource, missingScope.value as BrowserReimportScope),
            controller.signal,
        )
        if (readGeneration !== missingReadGeneration || generation !== importAccountGeneration || !missingDialog.open)
            return
        missingItems = source
        $('missing-account').textContent = session.account
        $('missing-source').textContent = `来源有效链接：${source.length} 条（仅 http/https）`
        if (!source.length) msg($('missing-msg'), '所选范围没有有效链接，未开始补入。可换一个范围或取消。', false)
    } catch (error) {
        if (readGeneration !== missingReadGeneration || generation !== importAccountGeneration || !missingDialog.open)
            return
        $('missing-source').textContent = '来源未读取成功（数量未知）'
        msg($('missing-msg'), `读取失败：${importErrorText(error)}`, false)
    } finally {
        if (readGeneration === missingReadGeneration && generation === importAccountGeneration) {
            missingReading = false
            updateImportControls()
        }
    }
}
$('reimport-run').addEventListener('click', () => {
    if (browserImportWritesBlocked() || missingDialog.open) return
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
        const stat = await importItems(
            source,
            missingKey,
            progress => {
                if (generation !== importAccountGeneration) return
                missingStat = progress
                missingProgress.value = progress.imported + progress.skipped + progress.invalid
                const text = `补入中：第 ${progress.batch}/${progress.batches} 批 · 新增 ${progress.imported} 条 · 已存在 ${progress.skipped} 条`
                msg($('missing-msg'), text)
                msg(pageImportMsg, text)
            },
            missingStat,
            { request, deviceId: session.runner.deviceId },
        )
        if (generation !== importAccountGeneration) return
        const text = `补入完成：新增 ${stat.imported} 条 · 已存在 ${stat.skipped} 条原样保留 · 无效跳过 ${stat.invalid} 条（未移动、未改目录）。`
        msg($('missing-msg'), text)
        msg(pageImportMsg, text)
        missingItems = null
        $('missing-cancel').textContent = '关闭'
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
    const current = () =>
        readGeneration === fullReadGeneration && generation === importAccountGeneration && reimportDialog.open
    try {
        const session = await sessionForImports()
        if (!current()) return
        $('browser-reimport-account').textContent = session.account
        if (
            isActiveReimportTask(session.runner.view.task) ||
            session.runner.view.commitLocked ||
            session.runner.view.unknownCreate
        ) {
            fullPreviewMode = false
            await session.runner.refresh()
            return
        }
        const scope = reimportScope.value as BrowserReimportScope
        const source = await session.client.local(
            () => readBrowserImportSource(browserSource, scope),
            controller.signal,
        )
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
        } else
            fullMessage = `来源 ${source.length} 条有效链接；请核对全库数量与替换范围，再主动确认。尚未改动管理台或本机书签。`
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
    if (missingBusy || missingReading || reimportDialog.open) return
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
        if (
            session.runner.view.task ||
            session.runner.view.unknownCreate ||
            session.runner.view.commitLocked ||
            session.runner.view.error
        ) {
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
    if (
        session &&
        (isActiveReimportTask(session.runner.view.task) ||
            session.runner.view.unknownCreate ||
            session.runner.view.commitLocked ||
            session.runner.view.releaseError)
    ) {
        fullPreviewMode = false
        await session.runner.refresh()
    } else await prepareFullImport()
})
$('browser-reimport-confirm').addEventListener('click', async () => {
    const session = importSession
    if (
        !session ||
        fullReading ||
        browserImportWritesBlocked() ||
        !fullPreflight ||
        !fullItems?.length ||
        fullPreflight.activeTask
    )
        return
    const source = fullItems
    const preflight = fullPreflight
    const scope = reimportScope.value as BrowserReimportScope
    fullPreviewMode = false
    fullPreflight = null // revision 只能用于本次显式确认；过期后必须重新预检和确认
    const key = newImportKey('browser-reimport') // 同一个 nonce 贯穿停稳、续租、任务与释放
    await session.runner.start({ items: source, scope, preflight, key })
})
async function cancelFullImport(): Promise<void> {
    const session = importSession
    if (!session) {
        reimportDialog.close()
        return
    }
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
    if (
        !view.error &&
        !view.releaseError &&
        !view.unknownCreate &&
        !isActiveReimportTask(view.task) &&
        !view.commitLocked
    )
        reimportDialog.close()
}
reimportDialog.addEventListener('cancel', event => {
    const view = importSession?.runner.view
    if (
        view?.commitLocked ||
        view?.busy ||
        view?.unknownCreate ||
        isActiveReimportTask(view?.task ?? null) ||
        view?.releaseError
    ) {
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
    if (fullPreviewMode) {
        fullPreflight = null
        fullItems = null
    }
    updateImportControls()
})
$('browser-reimport-open-admin').addEventListener('click', async () => {
    const session = importSession
    if (!session) return
    try {
        await session.client.local(async () => {
            await openAdminPage('bookmarks')
        })
    } catch (error) {
        if (session === importSession)
            msg($('browser-reimport-msg'), `打开管理台失败：${importErrorText(error)}`, false)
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
        if (session === importSession) {
            downloadingBackup = false
            $('browser-reimport-download').disabled = false
        }
    }
})

if (location.hash === '#missing') $('reimport-run').click()
else if (location.hash === '#replace') $('browser-reimport-run').click()
else void refreshCurrentBrowserReimport()
