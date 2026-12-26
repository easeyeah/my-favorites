import { useEffect, useRef, useState } from 'react'
import { Archive, BookMarked, Loader2, Sparkles, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Btn, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall, type Bookmark, type FolderTreeNode } from '@/lib/api'
import { isMock } from '@/lib/mock'
import { consumeSse } from '@/lib/sse'
import { scanReasonLabel } from '@/lib/material-labels'

interface ScanFailure {
    id: string
    title: string
    url: string
    reason: string
}

/** 抓取失败原因 → 人话（界面不裸露 cache.fail_reason 原始串） */

export function MaterialScanDialog({
    folder,
    open,
    onOpenChange,
    onChanged,
}: {
    folder: FolderTreeNode | null
    open: boolean
    onOpenChange: (open: boolean) => void
    onChanged: () => void
}) {
    const { cfg } = useShell()
    const [running, setRunning] = useState(false)
    const [done, setDone] = useState(false)
    const [progress, setProgress] = useState({ done: 0, total: 0, created: 0, notContent: 0, skipped: 0 })
    const [current, setCurrent] = useState('')
    const [failed, setFailed] = useState<ScanFailure[]>([])
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [remaining, setRemaining] = useState(0)
    const [err, setErr] = useState<string | null>(null)
    const [stopped, setStopped] = useState(false)
    const [confirmDelete, setConfirmDelete] = useState(false)
    const [busyAction, setBusyAction] = useState(false)
    const abortRef = useRef<AbortController | null>(null)
    // 本运行次计数（供中止时估算剩余——服务端 done 事件未到也能露出「继续扫描」）
    const countsRef = useRef({ done: 0, total: 0 })
    const folderId = folder?.id ?? null

    // 关闭即中止在途扫描（D62：用户发起的显式长任务必须可中止），并按目录重置状态
    useEffect(() => {
        if (open) return
        abortRef.current?.abort()
        abortRef.current = null
        setRunning(false)
        setDone(false)
        setProgress({ done: 0, total: 0, created: 0, notContent: 0, skipped: 0 })
        setCurrent('')
        setFailed([])
        setSelected(new Set())
        setRemaining(0)
        setErr(null)
        setStopped(false)
        setConfirmDelete(false)
    }, [open])

    const mergeFailed = (rows: ScanFailure[]) => {
        if (rows.length === 0) return
        setFailed(prev => {
            const seen = new Set(prev.map(f => f.id))
            return [...prev, ...rows.filter(r => !seen.has(r.id))]
        })
        setSelected(prev => {
            const next = new Set(prev)
            for (const r of rows) next.add(r.id)
            return next
        })
    }

    const start = async () => {
        if (!folderId || running) return
        setRunning(true)
        setDone(false)
        setErr(null)
        setStopped(false)
        setConfirmDelete(false)
        setRemaining(0)
        countsRef.current = { done: 0, total: 0 }
        const controller = new AbortController()
        abortRef.current = controller
        const onEvent = (event: string, payload: Record<string, unknown>) => {
            if (event === 'item') {
                const it = payload as unknown as {
                    id: string
                    title: string
                    url?: string
                    status: 'created' | 'not_content' | 'failed'
                    reason?: string
                    done: number
                    total: number
                }
                setCurrent(it.title)
                countsRef.current = { done: it.done, total: it.total }
                setProgress(p => ({
                    done: it.done,
                    total: it.total,
                    created: p.created + (it.status === 'created' ? 1 : 0),
                    notContent: p.notContent + (it.status === 'not_content' ? 1 : 0),
                    skipped: p.skipped,
                }))
                if (it.status === 'failed') {
                    mergeFailed([
                        { id: it.id, title: it.title, url: it.url ?? '', reason: it.reason ?? 'crawl_failed' },
                    ])
                }
            } else if (event === 'done') {
                const d = payload as unknown as { skipped?: number; failed?: ScanFailure[]; remaining?: number }
                setRemaining(Number(d.remaining ?? 0))
                setProgress(p => ({ ...p, skipped: Math.max(p.skipped, Number(d.skipped ?? 0)) }))
                mergeFailed(d.failed ?? [])
                onChanged()
            } else if (event === 'error') {
                throw new Error(String(payload.error ?? '扫描失败'))
            }
        }
        try {
            if (isMock()) {
                // D139：mock 重后端动态加载
                const { mockMaterialScanStream } = await import('@/lib/mock/backend')
                for await (const ev of mockMaterialScanStream(folderId, 30)) {
                    if (controller.signal.aborted) break
                    onEvent(ev.event, ev.data)
                }
                // mock 无 fetch 异常，手动对齐真实模式的中止语义（停止态 + remaining 估算 + 提示）
                if (controller.signal.aborted) {
                    setStopped(true)
                    setRemaining(prev => Math.max(prev, countsRef.current.total - countsRef.current.done))
                    toast.info('已停止提取：已完成的结果已入库')
                }
            } else {
                const base = cfg.serverUrl.replace(/\/+$/, '')
                const res = await fetch(
                    `${base}/api/v1/materials/scan/stream?folderId=${encodeURIComponent(folderId)}&includeSubfolders=1&limit=30`,
                    {
                        headers: cfg.token ? { authorization: `Bearer ${cfg.token}` } : {},
                        signal: controller.signal,
                    },
                )
                await consumeSse(res, onEvent)
            }
        } catch (e) {
            if (controller.signal.aborted) {
                setStopped(true)
                // 服务端 done 事件未到，用本运行次计数估算剩余，保证「继续扫描」仍可见
                setRemaining(prev => Math.max(prev, countsRef.current.total - countsRef.current.done))
                toast.info('已停止提取：已完成的结果已入库')
            } else setErr(e instanceof Error ? e.message : String(e))
        } finally {
            if (abortRef.current === controller) abortRef.current = null
            setRunning(false)
            setDone(true)
        }
    }

    const archiveSelected = async () => {
        if (selected.size === 0 || busyAction) return
        setBusyAction(true)
        let ok = 0
        for (const id of selected) {
            try {
                await apiCall(cfg, `/bookmarks/${id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: 'archived' }),
                })
                ok += 1
            } catch {
                /* 单条失败不中断批量；最后统一汇报 */
            }
        }
        setBusyAction(false)
        toast.ok(`已归档 ${ok} 条（软归档可恢复，可随时取消归档）`)
        const ids = selected
        setFailed(prev => prev.filter(f => !ids.has(f.id)))
        setSelected(new Set())
        onChanged()
    }

    const deleteSelected = async () => {
        if (selected.size === 0 || busyAction) return
        setBusyAction(true)
        let ok = 0
        for (const id of selected) {
            try {
                await apiCall(cfg, `/bookmarks/${id}`, { method: 'DELETE' })
                ok += 1
            } catch {
                /* 同上 */
            }
        }
        setBusyAction(false)
        setConfirmDelete(false)
        toast.ok(`已删除 ${ok} 条书签`)
        const ids = selected
        setFailed(prev => prev.filter(f => !ids.has(f.id)))
        setSelected(new Set())
        onChanged()
    }

    const allSelected = failed.length > 0 && selected.size === failed.length
    const toggleAll = () => {
        if (allSelected) setSelected(new Set())
        else setSelected(new Set(failed.map(f => f.id)))
    }
    const toggleOne = (id: string) =>
        setSelected(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-lg">
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <BookMarked className="text-primary size-5" />
                        提取资料
                    </DialogTitle>
                    <DialogDescription>
                        把「{folder?.name ?? ''}
                        」里的内容页书签抓成资料；抓取失败的书签会列出来建议丢弃，系统不会自动删除。
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-3">
                    {(running || done || progress.done > 0) && (
                        <div className="bg-muted/50 rounded-xl px-4 py-3">
                            <div className="flex items-center justify-between gap-2">
                                <span className="text-[13px] font-medium">
                                    {running ? '正在提取…' : err ? '提取中断' : stopped ? '已停止提取' : '本次提取完成'}
                                </span>
                                <span className="text-muted-foreground tabular text-xs">
                                    {progress.done}
                                    {progress.total > 0 ? ` / ${progress.total}` : ''}
                                </span>
                            </div>
                            <p className="text-muted-foreground mt-1 text-xs">
                                新增资料 {progress.created} · 非内容页 {progress.notContent} · 隐私跳过{' '}
                                {progress.skipped}
                                {failed.length > 0 && (
                                    <span className="text-amber-600 dark:text-amber-400"> · 失败 {failed.length}</span>
                                )}
                            </p>
                            {running && current && (
                                <p className="text-muted-foreground/70 mt-1 truncate text-[11px]">当前：{current}</p>
                            )}
                        </div>
                    )}

                    {err && <p className="text-sm text-red-500">{err}</p>}

                    {done && !running && failed.length > 0 && (
                        <div className="rounded-xl bg-amber-500/10 px-3 py-2.5" data-scan-failures>
                            <div className="flex items-center justify-between gap-2">
                                <p className="text-[13px] font-medium text-amber-700 dark:text-amber-400">
                                    建议丢弃（{failed.length} 条 · 抓取失败，可能已失效）
                                </p>
                                <button
                                    className="text-muted-foreground hover:text-foreground text-[11px] underline-offset-2 hover:underline"
                                    onClick={toggleAll}
                                >
                                    {allSelected ? '取消全选' : '全选'}
                                </button>
                            </div>
                            <ScrollArea className="mt-1 max-h-48">
                            <ul className="divide-border/40 divide-y">
                                {failed.map(f => (
                                    <li key={f.id} className="flex items-start gap-2 py-1.5 text-[13px]">
                                        <input
                                            type="checkbox"
                                            className="accent-primary mt-1 size-3.5"
                                            checked={selected.has(f.id)}
                                            onChange={() => toggleOne(f.id)}
                                            aria-label={`选择「${f.title}」`}
                                        />
                                        <div className="min-w-0 flex-1">
                                            <p className="truncate">{f.title}</p>
                                            <p className="text-muted-foreground truncate text-[11px]">
                                                {scanReasonLabel(f.reason)}
                                            </p>
                                        </div>
                                    </li>
                                ))}
                            </ul>
                            </ScrollArea>
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                                <Btn
                                    onClick={() => void archiveSelected()}
                                    disabled={selected.size === 0 || busyAction}
                                >
                                    <Archive /> 归档所选（推荐）
                                </Btn>
                                {confirmDelete ? (
                                    <>
                                        <span className="text-destructive text-xs">删除不可恢复，确定？</span>
                                        <Button
                                            variant="destructive"
                                            size="sm"
                                            onClick={() => void deleteSelected()}
                                            disabled={busyAction}
                                        >
                                            <Trash2 /> 确认删除
                                        </Button>
                                        <Btn onClick={() => setConfirmDelete(false)}>取消</Btn>
                                    </>
                                ) : (
                                    <button
                                        className="text-destructive hover:bg-destructive/10 flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors disabled:opacity-40"
                                        onClick={() => setConfirmDelete(true)}
                                        disabled={selected.size === 0 || busyAction}
                                    >
                                        <Trash2 className="size-3.5" /> 删除所选…
                                    </button>
                                )}
                            </div>
                        </div>
                    )}

                    {done && !running && failed.length === 0 && progress.created > 0 && (
                        <p className="text-muted-foreground text-xs">没有提取失败的书签，内容页已全部入资料库。</p>
                    )}
                    {done &&
                        !running &&
                        failed.length === 0 &&
                        progress.created === 0 &&
                        progress.notContent === 0 &&
                        !err && (
                            <p className="text-muted-foreground text-xs">
                                本次没有需要继续处理的书签（可能都已是资料或已扫描过）。
                            </p>
                        )}
                </div>

                <DialogFooter>
                    {running ? (
                        <Btn onClick={() => abortRef.current?.abort()}>停止</Btn>
                    ) : (
                        <>
                            {done && remaining > 0 && (
                                <Btn primary onClick={() => void start()}>
                                    继续扫描剩余 {remaining} 条
                                </Btn>
                            )}
                            {!done && (
                                <Btn primary onClick={() => void start()} disabled={!folderId}>
                                    <Sparkles /> 开始提取
                                </Btn>
                            )}
                            <DialogClose asChild>
                                <Btn>关闭</Btn>
                            </DialogClose>
                        </>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

/** 手动添加书签（URL 必填；目录可选，缺省走规则引擎建议落位） */
export function AddBookmarkDialog({
    open,
    onOpenChange,
    tree,
    defaultFolder,
    initial,
    onDone,
}: {
    open: boolean
    onOpenChange: (v: boolean) => void
    tree: FolderTreeNode[]
    defaultFolder?: string
    /** D143：?add 落地预填（bookmarklet / 系统分享共用）——URL 与标题 */
    initial?: { url?: string; title?: string }
    onDone: (info: { text: string; bookmark: Bookmark & {materialized?: boolean}; duplicate?: boolean }) => void
}) {
    const { cfg } = useShell()
    const [url, setUrl] = useState('')
    const [title, setTitle] = useState('')
    const [folderId, setFolderId] = useState<string>(defaultFolder ?? 'auto')
    const [busy, setBusy] = useState(false)
    const [err, setErr] = useState('')

    useEffect(() => {
        if (open) {
            setUrl(initial?.url ?? '')
            setTitle(initial?.title ?? '')
            setFolderId(defaultFolder ?? 'auto')
            setErr('')
        }
    }, [open, defaultFolder, initial])

    const submit = async () => {
        if (!url.trim() || busy) return
        setBusy(true)
        setErr('')
        try {
            const r = await apiCall<Bookmark & { duplicate?: boolean; materialized?: boolean; suggest?: { folderPath: string[] } }>(
                cfg,
                '/bookmarks',
                {
                    method: 'POST',
                    body: JSON.stringify({
                        url: url.trim(),
                        title: title.trim() || undefined,
                        folderId: folderId === 'auto' ? undefined : folderId,
                    }),
                },
            )
            onOpenChange(false)
            const dest = r.materialized
                ? '已转入资料库'
                : folderId === 'auto'
                  ? '已放入收纳盒，等待归位'
                  : '已保存到「' + (tree.find(f => f.id === r.folder_id)?.name ?? '所选目录') + '」'
            onDone({
                bookmark: r,
                duplicate: r.duplicate,
                text: r.duplicate
                    ? (r as { private?: boolean }).private
                        ? (r as { materialized?: boolean }).materialized
                            ? '该书签已在资料库（私密条目不可见），没有重复添加'
                            : '该书签已收藏为私密条目（当前未显示私密），没有重复添加'
                        : `该书签已经存在「${r.title}」（按规范 URL 查重），没有重复添加`
                    : `已添加「${r.title}」· ${dest}`,
            })
        } catch (e) {
            // 失败保留输入，可改 URL 后重试（ApiError.message 已含 hint）
            setErr(e instanceof ApiError ? e.message : String(e))
        } finally {
            setBusy(false)
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>添加书签</DialogTitle>
                    <DialogDescription>
                        规则模式：不配模型也能用。按规范 URL 自动查重；选「自动建议」时先落收纳盒，后台按规则归位。
                    </DialogDescription>
                </DialogHeader>
                <div className="space-y-3">
                    <div>
                        <label className="text-muted-foreground mb-1 block text-xs">URL *</label>
                        <Input
                            className="font-mono text-xs"
                            value={url}
                            onChange={e => setUrl(e.target.value)}
                            placeholder="https://…"
                        />
                    </div>
                    <div>
                        <label className="text-muted-foreground mb-1 block text-xs">标题</label>
                        <Input value={title} onChange={e => setTitle(e.target.value)} placeholder="留空则使用 URL" />
                    </div>
                    <div>
                        <label className="text-muted-foreground mb-1 block text-xs">目录</label>
                        <Select value={folderId} onValueChange={setFolderId}>
                            <SelectTrigger className="w-full">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent className="max-h-72">
                                <SelectItem value="auto"><Sparkles aria-hidden size={14} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 自动建议（规则引擎）</SelectItem>
                                {tree.map(f => (
                                    <SelectItem key={f.id} value={f.id}>
                                        {f.name}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                    </div>
                    {err && <p className="text-sm text-red-500">{err}</p>}
                </div>
                <DialogFooter>
                    <DialogClose asChild>
                        <Btn>取消</Btn>
                    </DialogClose>
                    <Btn primary onClick={() => void submit()} disabled={!url.trim() || busy}>
                        {busy && <Loader2 className="animate-spin" />} 添加
                    </Btn>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
