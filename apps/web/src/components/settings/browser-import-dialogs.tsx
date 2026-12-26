import { useEffect, useRef, useState } from 'react'
import type { BrowserImportScope, BrowserMissingStatus, BrowserReimportUiStatus } from '@mf/shared'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Btn, downloadBlob } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiDownloadBlob } from '@/lib/api'
import { browserAction } from '@/lib/browser-link'

const SCOPES: Array<[BrowserImportScope, string]> = [
    ['all', '完整书签树（默认）'],
    ['bar', '仅收藏夹栏'],
    ['other', '仅其他书签'],
]
const POLL_MS = 800

function ScopeSwitch({
    value,
    disabled,
    onChange,
}: {
    value: BrowserImportScope
    disabled?: boolean
    onChange: (scope: BrowserImportScope) => void
}) {
    return (
        <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-muted-foreground">来源范围</span>
            <div className="bg-muted flex flex-wrap gap-1 rounded-lg p-1">
                {SCOPES.map(([scope, label]) => (
                    <button
                        key={scope}
                        type="button"
                        disabled={disabled}
                        className={`rounded-md px-2.5 py-1 text-xs transition-colors disabled:opacity-50 ${
                            value === scope
                                ? 'bg-primary text-primary-foreground font-medium'
                                : 'text-muted-foreground hover:text-foreground'
                        }`}
                        onClick={() => onChange(scope)}
                    >
                        {label}
                    </button>
                ))}
            </div>
        </div>
    )
}

export function MissingImportDialog({
    open,
    onOpenChange,
}: {
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const { cfg } = useShell()
    const [scope, setScope] = useState<BrowserImportScope>('all')
    const [status, setStatus] = useState<BrowserMissingStatus | null>(null)
    const [busy, setBusy] = useState(false)
    const poll = useRef<number>(0)

    const apply = (next: BrowserMissingStatus) => {
        setStatus(next)
        setScope(next.scope)
    }

    useEffect(() => {
        if (!open) return
        let active = true
        setBusy(true)
        void browserAction(cfg, 'missing-status')
            .then(current => {
                if (!active) return
                if (current.phase === 'uploading' || current.phase === 'done' || current.phase === 'stopped') {
                    apply(current)
                    return
                }
                return browserAction(cfg, 'missing-preview', { scope }).then(next => {
                    if (active) apply(next)
                })
            })
            .catch(error => {
                if (active)
                    setStatus({
                        account: '',
                        scope,
                        phase: 'error',
                        sourceCount: null,
                        imported: 0,
                        skipped: 0,
                        invalid: 0,
                        batch: 0,
                        batches: 0,
                        message: error instanceof Error ? error.message : '无法读取浏览器书签',
                        error: true,
                    })
            })
            .finally(() => {
                if (active) setBusy(false)
            })
        return () => {
            active = false
        }
        // 打开时按当前范围读取；范围切换走独立处理。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg, open])

    useEffect(() => {
        if (!open || status?.phase !== 'uploading') return
        const timer = window.setInterval(() => {
            void browserAction(cfg, 'missing-status')
                .then(apply)
                .catch(() => undefined)
        }, POLL_MS)
        poll.current = timer
        return () => window.clearInterval(timer)
    }, [cfg, open, status?.phase])

    const changeScope = async (next: BrowserImportScope) => {
        setScope(next)
        setBusy(true)
        try {
            apply(await browserAction(cfg, 'missing-preview', { scope: next }))
        } catch (error) {
            setStatus(prev =>
                prev
                    ? { ...prev, phase: 'error', message: error instanceof Error ? error.message : '读取失败', error: true }
                    : prev,
            )
        } finally {
            setBusy(false)
        }
    }

    const start = async () => {
        setBusy(true)
        try {
            apply(await browserAction(cfg, 'missing-start', { scope }))
        } catch (error) {
            setStatus(prev =>
                prev
                    ? { ...prev, phase: 'error', message: error instanceof Error ? error.message : '补入未完成', error: true }
                    : prev,
            )
        } finally {
            setBusy(false)
        }
    }

    const cancel = async () => {
        if (status?.phase === 'uploading') {
            setBusy(true)
            try {
                apply(await browserAction(cfg, 'missing-cancel'))
            } finally {
                setBusy(false)
            }
            return
        }
        onOpenChange(false)
    }

    const uploading = status?.phase === 'uploading'
    const done = status?.phase === 'done' || status?.phase === 'stopped'
    const processed = (status?.imported ?? 0) + (status?.skipped ?? 0) + (status?.invalid ?? 0)
    const cancelRef = useRef<HTMLButtonElement>(null)

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent
                className="flex max-h-[min(90vh,720px)] flex-col gap-4 overflow-hidden sm:max-w-lg"
                onOpenAutoFocus={event => {
                    if (!cancelRef.current) return
                    event.preventDefault()
                    cancelRef.current.focus()
                }}
            >
                <DialogHeader>
                    <DialogTitle>补入缺失书签</DialogTitle>
                    <DialogDescription>
                        只添加浏览器有、管理台没有的规范 URL。已有书签与目录原样保留，不移动、不清空，也不改本机书签。
                    </DialogDescription>
                </DialogHeader>
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto scroll-slim">
                {status?.account && <p className="text-xs text-muted-foreground">{status.account}</p>}
                <ScopeSwitch value={scope} disabled={busy || uploading} onChange={next => void changeScope(next)} />
                <p className="text-sm">
                    {status?.sourceCount == null ? '正在读取浏览器书签…' : `来源有效链接：${status.sourceCount} 条（仅 http/https）`}
                </p>
                {(uploading || done) && (
                    <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">补入进度</p>
                        <progress className="h-2 w-full" max={Math.max(status?.sourceCount ?? 1, 1)} value={processed} />
                    </div>
                )}
                {status?.message && status.phase !== 'ready' && status.phase !== 'reading' && (
                    <p role={status.error ? 'alert' : 'status'} className="text-sm">
                        {status.message}
                    </p>
                )}
                {status?.phase === 'ready' && status.error && (
                    <p role="alert" className="text-sm">
                        {status.message}
                    </p>
                )}
                <p className="text-xs text-muted-foreground">补入中可以停止后续批次；已成功补入的书签不会因关闭对话框而撤销。</p>
                </div>
                <DialogFooter>
                    <Button ref={cancelRef} variant="outline" size="sm" onClick={() => void cancel()}>
                        {uploading ? '停止后续批次' : done ? '关闭' : '取消'}
                    </Button>
                    <Btn disabled={busy || uploading} onClick={() => void changeScope(scope)}>
                        重新读取
                    </Btn>
                    <Btn
                        primary
                        disabled={busy || uploading || !status?.sourceCount || status.phase === 'done'}
                        onClick={() => void start()}
                    >
                        补入缺失书签
                    </Btn>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

export function BrowserReimportDialog({
    open,
    onOpenChange,
}: {
    open: boolean
    onOpenChange: (open: boolean) => void
}) {
    const { cfg } = useShell()
    const [scope, setScope] = useState<BrowserImportScope>('all')
    const [status, setStatus] = useState<BrowserReimportUiStatus | null>(null)
    const [busy, setBusy] = useState(false)
    const [downloading, setDownloading] = useState(false)
    const cancelRef = useRef<HTMLButtonElement>(null)
    const seq = useRef(0)

    const apply = (next: BrowserReimportUiStatus, token = seq.current) => {
        if (token !== seq.current) return
        setStatus(next)
        setScope(next.scope)
    }

    const load = async (previewScope?: BrowserImportScope) => {
        const token = ++seq.current
        setBusy(true)
        try {
            const current = await browserAction(cfg, 'reimport-status')
            if (
                current.task ||
                current.busy ||
                current.commitLocked ||
                current.unknownCreate ||
                current.releaseError
            ) {
                apply(current, token)
                return
            }
            apply(await browserAction(cfg, 'reimport-preview', { scope: previewScope ?? current.scope ?? scope }), token)
        } catch (error) {
            if (token !== seq.current) return
            setStatus({
                account: '',
                scope,
                sourceCount: null,
                preview: true,
                counts: null,
                revision: null,
                task: null,
                phase: 'error',
                busy: false,
                commitLocked: false,
                unknownCreate: false,
                canConfirm: false,
                canCancel: true,
                message: error instanceof Error ? error.message : '无法读取重导状态',
                error: true,
                releaseError: null,
            })
        } finally {
            setBusy(false)
        }
    }

    useEffect(() => {
        if (!open) return
        void load()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg, open])

    useEffect(() => {
        if (!open) return
        const taskState = status?.task?.state
        const terminal = taskState === 'completed' || taskState === 'failed' || taskState === 'cancelled' || taskState === 'expired'
        if (!status || status.preview || terminal) return
        if (!status.busy && !status.commitLocked && !status.unknownCreate && status.task?.state !== 'uploading' && status.task?.state !== 'committing')
            return
        const timer = window.setInterval(() => {
            const token = seq.current
            void browserAction(cfg, 'reimport-status')
                .then(next => apply(next, token))
                .catch(() => undefined)
        }, POLL_MS)
        return () => window.clearInterval(timer)
    }, [cfg, open, status?.busy, status?.commitLocked, status?.unknownCreate, status?.preview, status?.task?.state])

    const changeScope = async (next: BrowserImportScope) => {
        const token = ++seq.current
        setScope(next)
        setBusy(true)
        try {
            apply(await browserAction(cfg, 'reimport-preview', { scope: next }), token)
        } catch (error) {
            if (token !== seq.current) return
            setStatus(prev =>
                prev
                    ? { ...prev, message: error instanceof Error ? error.message : '预检失败', error: true, canConfirm: false }
                    : prev,
            )
        } finally {
            setBusy(false)
        }
    }

    const refresh = async () => {
        const taskState = status?.task?.state
        const live = taskState === 'uploading' || taskState === 'committing'
        if (live || status?.unknownCreate || status?.commitLocked || status?.releaseError) {
            const token = ++seq.current
            setBusy(true)
            try {
                apply(await browserAction(cfg, 'reimport-status'), token)
            } finally {
                setBusy(false)
            }
            return
        }
        await changeScope(scope)
    }

    const confirm = async () => {
        if (!status?.revision) return
        const token = ++seq.current
        setBusy(true)
        try {
            apply(await browserAction(cfg, 'reimport-start', { scope, revision: status.revision }), token)
        } catch (error) {
            if (token !== seq.current) return
            setStatus(prev =>
                prev
                    ? { ...prev, message: error instanceof Error ? error.message : '重新导入未开始', error: true }
                    : prev,
            )
        } finally {
            setBusy(false)
        }
    }

    const cancel = async () => {
        if (status?.commitLocked) return
        if (status?.preview && !status.task) {
            onOpenChange(false)
            return
        }
        const token = ++seq.current
        setBusy(true)
        try {
            const next = await browserAction(cfg, 'reimport-cancel')
            apply(next, token)
            if (!next.busy && next.task?.state !== 'uploading' && next.task?.state !== 'committing') onOpenChange(false)
        } catch (error) {
            if (token !== seq.current) return
            setStatus(prev =>
                prev
                    ? { ...prev, message: error instanceof Error ? error.message : '取消未完成', error: true }
                    : prev,
            )
        } finally {
            setBusy(false)
        }
    }

    const downloadBackup = async () => {
        const task = status?.task
        if (!task?.backup || downloading) return
        setDownloading(true)
        try {
            const blob = await apiDownloadBlob(cfg, `/bookmarks/reimport/tasks/${encodeURIComponent(task.id)}/backup`)
            downloadBlob(blob, task.backup.filename.split(/[\\/]/).pop() || 'favark-original-backup.json')
        } catch (error) {
            setStatus(prev =>
                prev
                    ? {
                          ...prev,
                          message: `备份下载失败：${error instanceof ApiError || error instanceof Error ? error.message : String(error)}`,
                          error: true,
                      }
                    : prev,
            )
        } finally {
            setDownloading(false)
        }
    }

    const counts = status?.counts
    const task = status?.task
    const active = task?.state === 'uploading' || task?.state === 'committing'
    const result = Boolean(task && !active && !status?.preview)
    const locked = Boolean(status?.commitLocked)
    const progressVisible = Boolean(status?.busy || active || (!status?.preview && task))

    return (
        <Dialog
            open={open}
            onOpenChange={next => {
                if (!next && locked) return
                onOpenChange(next)
            }}
        >
            <DialogContent
                className="flex max-h-[min(90vh,760px)] flex-col gap-4 overflow-hidden sm:max-w-lg"
                showCloseButton={!locked}
                onOpenAutoFocus={event => {
                    if (!cancelRef.current) return
                    event.preventDefault()
                    cancelRef.current.focus()
                }}
            >
                <DialogHeader>
                    <DialogTitle>从浏览器重新导入</DialogTitle>
                    <DialogDescription>
                        以选定来源中的有效链接和目录结构，替换整个管理台书签库。提交前可取消，完整暂存后才会备份并一次替换。
                    </DialogDescription>
                </DialogHeader>
                <div className="min-h-0 flex-1 space-y-4 overflow-y-auto scroll-slim">
                {status?.account && <p className="text-xs text-muted-foreground">{status.account}</p>}
                <ScopeSwitch
                    value={scope}
                    disabled={busy || Boolean(status?.busy) || !status?.preview || active}
                    onChange={next => void changeScope(next)}
                />
                <p className="text-sm">
                    {status?.sourceCount == null
                        ? '正在读取浏览器书签…'
                        : status.preview
                          ? `来源有效链接：${status.sourceCount} 条（仅 http/https）`
                          : `此前确认的来源有效链接：${task?.total ?? status.sourceCount} 条 · 已暂存 ${task?.received ?? 0} 条`}
                </p>
                <div>
                    <p className="text-sm font-medium">{status?.preview ? '将替换的全库数据' : '本次操作前的全库数据'}</p>
                    <dl className="mt-2 grid grid-cols-2 gap-2 text-sm">
                        {(
                            [
                                ['全部书签', counts?.bookmarks],
                                ['目录', counts?.folders],
                                ['资料', counts?.materials],
                                ['其中私密书签', counts?.privateBookmarks],
                            ] as const
                        ).map(([label, value]) => (
                            <div key={label} className="bg-muted rounded-lg px-3 py-2">
                                <dt className="text-xs text-muted-foreground">{label}</dt>
                                <dd className="font-medium tabular-nums">{value === undefined ? '—' : value}</dd>
                            </div>
                        ))}
                    </dl>
                </div>
                <div className="space-y-2 text-xs text-muted-foreground">
                    <p>
                        <strong className="text-foreground">来源范围不限制整库清空。</strong>
                        即使只选收藏夹栏，也会替换管理台全部书签（含私密、隐藏和归档）、非系统目录、资料、正文缓存、身份映射与收纳盒状态。
                    </p>
                    <ul className="list-disc space-y-1 pl-4">
                        <li>服务器自动保存清空前的原始 JSON 备份；备份失败不替换，不自动下载或弹出文件。</li>
                        <li>不修改本机浏览器书签；不抓取正文、不调用 AI，也不会自动整理。</li>
                        <li>保留账号、设置、隐私规则、系统收纳盒和历史版本；同规范 URL 的原私密标记会继承。</li>
                        <li>执行前停稳本机写入，双向同步保持关闭，不自动重开。</li>
                        <li>整次替换不提供普通版本撤销；需要恢复时主动下载备份，在管理台导入 JSON（非完整实例恢复）。</li>
                    </ul>
                </div>
                {progressVisible && (
                    <div className="space-y-1">
                        <p className="text-xs text-muted-foreground">{locked ? '正在备份并提交' : '来源暂存进度'}</p>
                        <progress
                            className="h-2 w-full"
                            max={Math.max(task?.total ?? status?.sourceCount ?? 1, 1)}
                            {...(task && !locked ? { value: task.received } : {})}
                        />
                    </div>
                )}
                {status?.message && (
                    <p role={status.error ? 'alert' : 'status'} className="text-sm">
                        {status.message}
                    </p>
                )}
                {locked && <p className="text-xs text-muted-foreground">正在提交，请等待服务器确认结果；此时不能取消或关闭。</p>}
                {result && task && (
                    <div className="space-y-2">
                        <p className="text-sm font-medium">重新导入结果</p>
                        {task.backup && (
                            <p className="text-xs text-muted-foreground">
                                服务器原始备份：{task.backup.filename}（{new Date(task.backup.createdAt).toLocaleString()}）
                            </p>
                        )}
                    </div>
                )}
                </div>
                <DialogFooter>
                    <Button
                        ref={cancelRef}
                        variant="outline"
                        size="sm"
                        disabled={locked || (Boolean(status?.busy) && status?.phase === 'cancelling')}
                        onClick={() => void cancel()}
                    >
                        {task && !active ? '关闭' : active || status?.busy ? '取消重新导入' : status?.preview ? '取消' : '关闭'}
                    </Button>
                    <Btn disabled={busy || Boolean(status?.busy) || downloading} onClick={() => void refresh()}>
                        {active || status?.unknownCreate || status?.releaseError ? '刷新任务状态' : '重新读取与预检'}
                    </Btn>
                    {result && task?.backup && (
                        <Btn disabled={downloading} onClick={() => void downloadBackup()}>
                            下载本次原始备份
                        </Btn>
                    )}
                    {status?.preview && (
                        <Btn danger disabled={busy || !status.canConfirm} onClick={() => void confirm()}>
                            备份并重新导入
                        </Btn>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
