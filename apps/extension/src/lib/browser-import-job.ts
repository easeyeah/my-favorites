/**
 * D151 / 数据管理收口：补入与重导在插件后台执行。
 * 管理台只拿条数、预检数量和进度，书签树不离开扩展。
 * 重导刷新只恢复状态，不自动续传或提交；补入中断后用同一幂等键续跑。
 */
import { browser } from 'wxt/browser'
import type {
    BrowserImportPayload,
    BrowserImportScope,
    BrowserMissingStatus,
    BrowserReimportPreflight,
    BrowserReimportTask,
    BrowserReimportUiStatus,
} from '@mf/shared'
import { getConfig } from './api'
import { releaseBrowserWritePause } from './browser-write-pause'
import {
    BrowserReimportClient,
    BrowserReimportError,
    BrowserReimportRunner,
    isActiveReimportTask,
    readBrowserImportSource,
    reimportError,
    type BoundImportRequest,
} from './browser-reimport'
import { importItems, newImportKey, type ImportStat } from './ingest'
import type { BookmarkImportItem, TreeNode } from './import'
import { hostOf } from './panel'
import { pauseForReimport, restoreFavoritesSyncAfterPause } from './sync'

const MISSING_JOB_KEY = 'mfMissingImport'
const SCOPES: BrowserImportScope[] = ['all', 'bar', 'other']

interface ImportSession {
    client: BrowserReimportClient
    runner: BrowserReimportRunner
    account: string
    generation: number
}

interface MissingJob {
    account: string
    scope: BrowserImportScope
    phase: BrowserMissingStatus['phase']
    sourceCount: number | null
    imported: number
    skipped: number
    invalid: number
    batch: number
    batches: number
    message: string
    error: boolean
    key?: string
}

let accountGeneration = 0
let session: ImportSession | null = null
let sessionPending: Promise<ImportSession> | null = null
let missingJob: MissingJob = idleMissing()
let missingItems: BookmarkImportItem[] | null = null
let missingRunning = false
let missingAbort: AbortController | null = null
let missingReadGeneration = 0
let fullItems: BookmarkImportItem[] | null = null
let fullPreflight: BrowserReimportPreflight | null = null
let fullScope: BrowserImportScope = 'all'
let fullPreviewMode = true
let fullReading = false
let fullReadGeneration = 0
let fullMessage = ''
let fullError = false
let jobsInstalled = false

function idleMissing(): MissingJob {
    return {
        account: '',
        scope: 'all',
        phase: 'idle',
        sourceCount: null,
        imported: 0,
        skipped: 0,
        invalid: 0,
        batch: 0,
        batches: 0,
        message: '',
        error: false,
    }
}

function parseScope(value: unknown): BrowserImportScope {
    return SCOPES.includes(value as BrowserImportScope) ? (value as BrowserImportScope) : 'all'
}

function importErrorText(error: unknown): string {
    const e = reimportError(error)
    if (e.code === 'library_changed')
        return '管理台数据已变化；请重新读取与预检，并核对新数量后再次确认。不会自动重试确认。'
    return `${e.hint}${e.code === 'request_failed' ? '' : `（${e.code}）`}`
}

function missingStatus(): BrowserMissingStatus {
    const { key: _key, ...status } = missingJob
    return status
}

function fromStat(phase: MissingJob['phase'], stat: ImportStat | null, extra: Partial<MissingJob> = {}): MissingJob {
    return {
        ...missingJob,
        phase,
        imported: stat?.imported ?? missingJob.imported,
        skipped: stat?.skipped ?? missingJob.skipped,
        invalid: stat?.invalid ?? missingJob.invalid,
        batch: stat?.batch ?? missingJob.batch,
        batches: stat?.batches ?? missingJob.batches,
        ...extra,
    }
}

async function persistMissing(next: MissingJob): Promise<BrowserMissingStatus> {
    missingJob = next
    await browser.storage.local.set({ [MISSING_JOB_KEY]: next })
    return missingStatus()
}

async function readMissingStore(): Promise<void> {
    const stored = await browser.storage.local.get(MISSING_JOB_KEY)
    const value = stored[MISSING_JOB_KEY]
    if (value && typeof value === 'object') missingJob = { ...idleMissing(), ...(value as MissingJob) }
}

const browserSource = async () => (await browser.bookmarks.getTree()) as unknown as TreeNode[]

async function localImportDeviceId(): Promise<string> {
    const stored = await browser.storage.local.get('mfDeviceId')
    if (typeof stored.mfDeviceId === 'string' && stored.mfDeviceId) return stored.mfDeviceId
    const id = crypto.randomUUID()
    await browser.storage.local.set({ mfDeviceId: id })
    return id
}

function invalidateSession(): void {
    ++accountGeneration
    session?.client.abort()
    session = null
    sessionPending = null
    missingAbort?.abort()
    missingItems = null
    fullItems = null
    fullPreflight = null
    missingRunning = false
    fullReading = false
}

async function sessionForImports(): Promise<ImportSession> {
    if (session) {
        await session.client.checkIdentity()
        return session
    }
    if (sessionPending) return sessionPending
    const generation = accountGeneration
    const pending = (async () => {
        const cfg = await getConfig()
        const client = new BrowserReimportClient(cfg, {
            readConfig: getConfig,
            sendMessage: async message => {
                try {
                    if (message.type === 'reimport-pause') await pauseForReimport(message.expected, message.leaseId)
                    else {
                        await releaseBrowserWritePause(message.expected, message.leaseId, message.committed === true)
                        await restoreFavoritesSyncAfterPause()
                    }
                    return { ok: true }
                } catch (error) {
                    return { error: error instanceof Error ? error.message : String(error).slice(0, 200) }
                }
            },
            isCurrent: () => generation === accountGeneration,
        })
        const deviceId = await client.local(localImportDeviceId)
        const next: ImportSession = {
            client,
            generation,
            account: `${hostOf(cfg.serverUrl)} · ${cfg.accountName ?? '当前账号'}`,
            runner: new BrowserReimportRunner(client, deviceId),
        }
        if (generation !== accountGeneration) {
            client.abort()
            throw new BrowserReimportError('account_changed', '服务或账号已变化，请重新打开。')
        }
        session = next
        return next
    })()
    sessionPending = pending
    try {
        return await pending
    } finally {
        if (sessionPending === pending) sessionPending = null
    }
}

function reimportStateText(current: ImportSession, task = current.runner.view.task): string {
    const view = current.runner.view
    if (view.commitLocked)
        return '正在提交：服务器正在备份并原子替换，不能取消、重复提交或关闭此对话框。请等待状态确认。'
    if (view.phase === 'pausing') return '正在停稳本机写入并确认设备同步已关闭…'
    if (view.phase === 'creating') return '正在创建暂存任务，管理台原库尚未替换…'
    if (view.phase === 'cancelling') return '正在取消暂存任务；收到服务器确认前不会把关闭当作已撤销。'
    if (view.phase === 'cancelled') return '已取消，未创建重导任务，管理台原库未替换。'
    if (view.unknownCreate) return '任务创建回包未确认，请刷新任务状态；不能重新确认，也不能假定任务不存在。'
    if (task?.state === 'uploading')
        return view.busy
            ? `暂存中：${task.received}/${task.total} 条。正式库未替换，双向同步已暂停。`
            : `已暂存 ${task.received}/${task.total} 条，正式库未替换。刷新后不自动续传或提交；可取消后重新预检。`
    if (task?.state === 'completed' && task.report)
        return `重新导入完成：入库 ${task.report.imported} 条 · 重复跳过 ${task.report.skippedDuplicate} · 无效跳过 ${task.report.skippedInvalid} · 继承私密 ${task.report.privateRestored} 条。完成后会按重导前的同步开关恢复。`
    if (task?.state === 'failed') return `重新导入失败，原库未替换：${task.error?.hint ?? '请重新预检后再试。'}`
    if (task?.state === 'cancelled' || task?.state === 'expired')
        return `暂存任务已${task.state === 'cancelled' ? '取消' : '过期'}，管理台原库未替换；同步将按操作前的开关恢复。`
    if (view.phase === 'checking') return '正在读取服务器任务状态…'
    return ''
}

function snapshotReimport(current: ImportSession | null, overlay?: BrowserReimportTask | null): BrowserReimportUiStatus {
    const view = current?.runner.view
    const task = overlay ?? view?.task ?? null
    const active = isActiveReimportTask(task)
    const pending = Boolean(active || view?.unknownCreate || view?.commitLocked)
    let message = current ? reimportStateText(current, task) : fullMessage
    if (view?.error) message = `${importErrorText(view.error)}${message ? ` ${message}` : ''}`
    if (view?.releaseError) message += ` ${importErrorText(view.releaseError)} 双向同步不会自动重开。`
    if (fullPreviewMode && fullMessage) message = fullMessage
    else if (!fullPreviewMode && !message) message = fullMessage
    const counts = fullPreviewMode ? (fullPreflight?.counts ?? task?.before ?? null) : (task?.before ?? fullPreflight?.counts ?? null)
    const canConfirm =
        fullPreviewMode &&
        !fullReading &&
        !view?.busy &&
        !pending &&
        !view?.releaseError &&
        Boolean(fullItems?.length) &&
        Boolean(fullPreflight) &&
        !fullPreflight?.activeTask
    return {
        account: current?.account ?? '',
        scope: task && !fullPreviewMode ? task.scope : fullScope,
        sourceCount: task && !fullPreviewMode ? task.total : (fullItems?.length ?? null),
        preview: fullPreviewMode,
        counts,
        revision: fullPreflight?.revision ?? null,
        task,
        phase: view?.phase ?? (fullReading ? 'checking' : 'idle'),
        busy: Boolean(fullReading || view?.busy),
        commitLocked: Boolean(view?.commitLocked),
        unknownCreate: Boolean(view?.unknownCreate),
        canConfirm,
        canCancel: !view?.commitLocked,
        message,
        error: Boolean(fullPreviewMode ? fullError : view?.error || view?.releaseError || fullError),
        releaseError: view?.releaseError ? importErrorText(view.releaseError) : null,
    }
}

async function prepareFullImport(scope: BrowserImportScope): Promise<BrowserReimportUiStatus> {
    const readGeneration = ++fullReadGeneration
    const generation = accountGeneration
    fullScope = scope
    fullPreviewMode = true
    fullItems = null
    fullPreflight = null
    fullReading = true
    fullMessage = '正在读取浏览器书签，再获取服务器真实预检…'
    fullError = false
    const current = () => readGeneration === fullReadGeneration && generation === accountGeneration
    try {
        const currentSession = await sessionForImports()
        if (current()) {
            if (
                isActiveReimportTask(currentSession.runner.view.task) ||
                currentSession.runner.view.commitLocked ||
                currentSession.runner.view.unknownCreate
            ) {
                fullPreviewMode = false
                await currentSession.runner.refresh()
            } else {
                const source = await currentSession.client.local(() => readBrowserImportSource(browserSource, scope))
                if (current()) {
                    fullItems = source
                    const preflight = await currentSession.client.preflight()
                    if (current()) {
                        fullPreflight = preflight
                        if (preflight.activeTask) {
                            fullMessage = '当前账号已有活动重导任务，不能新建。请先处理已有任务，再重新预检。'
                            fullError = true
                            if (preflight.activeTask.deviceId === currentSession.runner.deviceId) {
                                fullPreviewMode = false
                                await currentSession.runner.refresh()
                            }
                        } else if (!source.length) {
                            fullMessage = '所选范围没有有效链接，未创建任务，也不会清空管理台。请选择其他范围或取消。'
                            fullError = true
                        } else {
                            fullMessage = `来源 ${source.length} 条有效链接；请核对全库数量与替换范围，再主动确认。尚未改动管理台或本机书签。`
                        }
                    }
                }
            }
        }
    } catch (error) {
        if (current()) {
            fullError = true
            fullMessage = `无法确认来源或预检：${importErrorText(error)}`
            fullPreflight = null
        }
    } finally {
        // 先结束 reading 再拍快照：try 里 return 会先算返回值再跑 finally，界面会一直停在 busy。
        if (current()) fullReading = false
    }
    return snapshotReimport(session)
}

export function installBrowserImportJobs(): void {
    if (jobsInstalled) return
    jobsInstalled = true
    browser.storage.onChanged.addListener((changes, area) => {
        if (
            area !== 'local' ||
            !['serverUrl', 'token'].some(key => changes[key] && changes[key].oldValue !== changes[key].newValue)
        )
            return
        invalidateSession()
        missingJob = idleMissing()
        void browser.storage.local.remove(MISSING_JOB_KEY)
    })
}

export async function previewMissingImport(payload: BrowserImportPayload = {}): Promise<BrowserMissingStatus> {
    await readMissingStore()
    if (missingRunning || missingJob.phase === 'uploading') return missingImportStatus()
    const scope = parseScope(payload.scope)
    const readGeneration = ++missingReadGeneration
    const generation = accountGeneration
    missingItems = null
    await persistMissing({
        ...idleMissing(),
        scope,
        phase: 'reading',
        message: '正在读取浏览器书签…',
    })
    try {
        const current = await sessionForImports()
        const source = await current.client.local(() => readBrowserImportSource(browserSource, scope))
        if (readGeneration !== missingReadGeneration || generation !== accountGeneration) return missingStatus()
        missingItems = source
        return persistMissing({
            ...missingJob,
            account: current.account,
            scope,
            phase: 'ready',
            sourceCount: source.length,
            message: source.length
                ? `来源有效链接：${source.length} 条（仅 http/https）`
                : '所选范围没有有效链接，未开始补入。可换一个范围或取消。',
            error: !source.length,
        })
    } catch (error) {
        if (readGeneration !== missingReadGeneration || generation !== accountGeneration) return missingStatus()
        return persistMissing({
            ...missingJob,
            scope,
            phase: 'error',
            sourceCount: null,
            message: `读取失败：${importErrorText(error)}`,
            error: true,
        })
    }
}

async function runMissingImport(scope: BrowserImportScope, resume: boolean): Promise<void> {
    if (missingRunning) return
    missingRunning = true
    const generation = accountGeneration
    const controller = new AbortController()
    missingAbort = controller
    try {
        const current = await sessionForImports()
        const view = current.runner.view
        if (
            !resume &&
            (view.busy ||
                isActiveReimportTask(view.task) ||
                view.releaseError ||
                view.commitLocked ||
                view.unknownCreate)
        ) {
            await persistMissing({
                ...missingJob,
                phase: 'error',
                message: '当前有进行中的导入或重导，请完成后再补入。',
                error: true,
            })
            return
        }
        const source = missingItems ?? (await current.client.local(() => readBrowserImportSource(browserSource, scope)))
        missingItems = source
        if (!source.length) {
            await persistMissing({
                ...missingJob,
                account: current.account,
                scope,
                phase: 'error',
                sourceCount: 0,
                message: '所选范围没有有效链接，未开始补入。可换一个范围或取消。',
                error: true,
            })
            return
        }
        const key = resume && missingJob.key ? missingJob.key : newImportKey('options-missing')
        const resumeFrom =
            resume && missingJob.batch > 0
                ? {
                      total: source.length,
                      imported: missingJob.imported,
                      skipped: missingJob.skipped,
                      invalid: missingJob.invalid,
                      batch: missingJob.batch,
                      batches: missingJob.batches,
                  }
                : null
        await persistMissing(
            fromStat('uploading', resumeFrom, {
                account: current.account,
                scope,
                sourceCount: source.length,
                key,
                message: '正在补入缺失书签…',
                error: false,
            }),
        )
        const request: BoundImportRequest = (path, init) => current.client.request(path, { ...init, signal: controller.signal })
        const stat = await importItems(
            source,
            key,
            progress => {
                if (generation !== accountGeneration) return
                void persistMissing(
                    fromStat('uploading', progress, {
                        message: `补入中：第 ${progress.batch}/${progress.batches} 批 · 新增 ${progress.imported} 条 · 已存在 ${progress.skipped} 条`,
                    }),
                )
            },
            resumeFrom,
            { request, deviceId: current.runner.deviceId },
        )
        if (generation !== accountGeneration) return
        missingItems = null
        await persistMissing(
            fromStat('done', stat, {
                key,
                message: `补入完成：新增 ${stat.imported} 条 · 已存在 ${stat.skipped} 条原样保留 · 无效跳过 ${stat.invalid} 条（未移动、未改目录）。`,
                error: false,
            }),
        )
    } catch (error) {
        if (generation !== accountGeneration) return
        const aborted = controller.signal.aborted
        await persistMissing({
            ...missingJob,
            phase: aborted ? 'stopped' : 'error',
            message: aborted
                ? `已停止后续批次，已确认新增 ${missingJob.imported} 条；在途批次结果可能未确认，再次补入会按 URL 去重，不撤销已入库数据。`
                : `补入中断：${importErrorText(error)} 已确认的批次保留，可重试未确认批次。`,
            error: true,
        })
    } finally {
        if (generation === accountGeneration) missingRunning = false
        if (missingAbort === controller) missingAbort = null
    }
}

export async function beginMissingImport(payload: BrowserImportPayload = {}): Promise<BrowserMissingStatus> {
    await readMissingStore()
    const scope = parseScope(payload.scope ?? missingJob.scope)
    if (!missingRunning) void runMissingImport(scope, false)
    for (let i = 0; i < 80; i++) {
        if (['uploading', 'done', 'stopped', 'error'].includes(missingJob.phase)) return missingStatus()
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    return missingStatus()
}

export async function missingImportStatus(): Promise<BrowserMissingStatus> {
    await readMissingStore()
    if (!missingRunning && missingJob.phase === 'uploading') void runMissingImport(missingJob.scope, true)
    return missingStatus()
}

export async function cancelMissingImport(): Promise<BrowserMissingStatus> {
    if (missingRunning) {
        missingAbort?.abort()
        await persistMissing({
            ...missingJob,
            message: '正在停止后续批次；已补入的内容不会因关闭而撤销。',
        })
        for (let i = 0; i < 40 && missingRunning; i++) await new Promise(resolve => setTimeout(resolve, 25))
    }
    return missingStatus()
}

export async function previewBrowserReimport(payload: BrowserImportPayload = {}): Promise<BrowserReimportUiStatus> {
    const current = session
    if (current?.runner.view.busy || isActiveReimportTask(current?.runner.view.task ?? null))
        return snapshotReimport(current)
    return prepareFullImport(parseScope(payload.scope))
}

export async function browserReimportStatus(): Promise<BrowserReimportUiStatus> {
    const generation = accountGeneration
    try {
        const current = await sessionForImports()
        if (generation !== accountGeneration) return snapshotReimport(null)
        if (!current.runner.view.busy) await current.runner.refresh()
        if (generation !== accountGeneration) return snapshotReimport(null)
        let overlay: BrowserReimportTask | null | undefined
        if (current.runner.view.busy && current.runner.view.task?.id) {
            overlay = await current.client.task(current.runner.view.task.id).catch(() => current.runner.view.task)
        }
        if (
            overlay ||
            current.runner.view.task ||
            current.runner.view.unknownCreate ||
            current.runner.view.commitLocked ||
            current.runner.view.error
        ) {
            fullPreviewMode = false
            return snapshotReimport(current, overlay)
        }
        if (!fullReading && fullPreviewMode && fullPreflight) return snapshotReimport(current)
        if (!fullReading && !fullPreviewMode) return prepareFullImport(fullScope)
        return snapshotReimport(current)
    } catch (error) {
        fullError = true
        fullMessage = importErrorText(error)
        return snapshotReimport(session)
    }
}

export async function beginBrowserReimport(payload: BrowserImportPayload = {}): Promise<BrowserReimportUiStatus> {
    const current = await sessionForImports()
    if (missingRunning) {
        fullError = true
        fullMessage = '正在补入缺失书签，请完成后再重新导入。'
        return snapshotReimport(current)
    }
    const scope = parseScope(payload.scope ?? fullScope)
    if (scope !== fullScope || !fullItems?.length || !fullPreflight) await prepareFullImport(scope)
    const revision = typeof payload.revision === 'string' ? payload.revision : ''
    if (!fullPreflight || !fullItems?.length || fullPreflight.activeTask) return snapshotReimport(current)
    if (!revision || revision !== fullPreflight.revision) {
        await prepareFullImport(scope)
        fullError = true
        fullMessage = '管理台数据已变化；请重新读取与预检，并核对新数量后再次确认。不会自动重试确认。'
        return snapshotReimport(session)
    }
    const source = fullItems
    const preflight = fullPreflight
    fullPreviewMode = false
    fullPreflight = null
    const key = newImportKey('browser-reimport')
    void current.runner.start({ items: source, scope, preflight, key })
    for (let i = 0; i < 40; i++) {
        if (current.runner.view.busy || current.runner.view.phase !== 'idle') return snapshotReimport(current)
        await new Promise(resolve => setTimeout(resolve, 25))
    }
    return snapshotReimport(current)
}

export async function cancelBrowserReimport(): Promise<BrowserReimportUiStatus> {
    const current = session ?? (await sessionForImports())
    if (current.runner.view.commitLocked) {
        current.runner.view.error = new BrowserReimportError(
            'already_committing',
            '正在提交，不能取消或关闭；请等待服务器确认结果。',
        )
        return snapshotReimport(current)
    }
    await current.runner.cancel()
    fullPreviewMode = false
    return snapshotReimport(current)
}
