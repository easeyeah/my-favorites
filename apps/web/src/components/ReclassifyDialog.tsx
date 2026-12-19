/**
 * D230 / D232 / D234 重新归类：所选书签先看建议再应用。
 * 界面只回答现在在哪、建议去哪、要不要改。手动改放到其他目录不在这里做。
 */
import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, Loader2, Sparkles } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { NumberedPagination, toast } from '@/components/shared'
import {
    fetchers,
    type AdminConfig,
    type OrganizeReclassifyItem,
    type OrganizeTaskItem,
} from '@/lib/api'
import { cn } from '@/lib/utils'
import { isTaskActive, taskReasonLabel, useOrganizeTask } from '@/lib/organize-task'

const PAGE_SIZE = 10

function suggestedPath(row: OrganizeReclassifyItem): string {
    if (row.action === 'keep') return row.fromPath || '原目录'
    if (row.action === 'convert') return row.toPath || '转为资料'
    return row.toPath || '建议调整'
}

function actionLabel(action: OrganizeReclassifyItem['action']): string {
    if (action === 'keep') return '留在原处'
    if (action === 'convert') return '转资料'
    return '改放'
}

function PathCompare({
    fromPath,
    toPath,
    action,
    fromLabel = '现在',
    toLabel = '建议',
}: {
    fromPath: string
    toPath: string
    action: OrganizeReclassifyItem['action'] | 'done-keep' | 'done-move'
    fromLabel?: string
    toLabel?: string
}) {
    const stay = action === 'keep' || action === 'done-keep'
    return (
        <div className="mt-2 grid grid-cols-1 items-stretch gap-2 sm:grid-cols-[1fr_auto_1fr]">
            <div className="bg-muted/70 rounded-lg px-3 py-2">
                <p className="text-muted-foreground text-[11px]">{fromLabel}</p>
                <p className="mt-0.5 truncate text-[13px] font-medium" title={fromPath}>
                    {fromPath}
                </p>
            </div>
            <div className="text-muted-foreground flex items-center justify-center">
                <ArrowRight className="size-4 rotate-90 sm:rotate-0" />
            </div>
            <div className={cn('rounded-lg px-3 py-2', stay ? 'bg-muted/70' : 'bg-primary/10')}>
                <div className="flex items-center justify-between gap-2">
                    <p className="text-muted-foreground text-[11px]">{toLabel}</p>
                    <Badge variant={stay ? 'muted' : 'default'} size="xs">
                        {action === 'done-keep' ? '未移动' : action === 'done-move' ? '已移动' : actionLabel(action)}
                    </Badge>
                </div>
                <p className={cn('mt-0.5 truncate text-[13px] font-semibold', !stay && 'text-primary')} title={toPath}>
                    {toPath}
                </p>
            </div>
        </div>
    )
}

function reasonOf(row: OrganizeReclassifyItem): string {
    if (row.action === 'keep') return taskReasonLabel(row.reason)
    if (row.reason === 'fallback_category' || row.reason === 'topic_match') return ''
    return taskReasonLabel(row.reason)
}

export function ReclassifyDialog({
    cfg,
    taskId,
    onClose,
    onChanged,
}: {
    cfg: AdminConfig
    taskId: string | null
    onClose: () => void
    onChanged: () => void
}) {
    const open = Boolean(taskId)
    const { task, error } = useOrganizeTask(cfg, taskId)
    const [page, setPage] = useState(1)
    const [rows, setRows] = useState<OrganizeReclassifyItem[]>([])
    const [total, setTotal] = useState(0)
    const [applicable, setApplicable] = useState(0)
    const [doneItems, setDoneItems] = useState<OrganizeTaskItem[]>([])
    const [busy, setBusy] = useState(false)

    const loadReview = useCallback(() => {
        if (!taskId) return
        fetchers
            .organizeReclassify(cfg, taskId, (page - 1) * PAGE_SIZE)
            .then(r => {
                setRows(r.items)
                setTotal(r.total)
                setApplicable(r.applicable)
            })
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
    }, [cfg, taskId, page])

    useEffect(() => {
        setPage(1)
        setRows([])
        setDoneItems([])
    }, [taskId])

    useEffect(() => {
        if (!task) return
        if (task.status === 'review') loadReview()
        if (!isTaskActive(task) && task.status !== 'review') {
            fetchers
                .organizeTaskItems(cfg, task.id, { limit: 10_000 })
                .then(r => setDoneItems(r.items))
                .catch(() => undefined)
        }
    }, [task, loadReview, cfg])

    const reviewing = task?.status === 'review'
    const finished = Boolean(task && !isTaskActive(task) && task.status !== 'review')
    const single = total === 1

    const apply = (): void => {
        if (!taskId) return
        setBusy(true)
        fetchers
            .organizeApply(cfg, taskId)
            .then(() => onChanged())
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
    }

    const discard = (): void => {
        if (!taskId) return
        setBusy(true)
        fetchers
            .organizeDiscard(cfg, taskId)
            .then(() => {
                toast.ok('已取消，书签没有改动')
                onChanged()
                onClose()
            })
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
    }

    const keepItem = (itemId: string): void => {
        if (!taskId) return
        fetchers
            .organizeRetarget(cfg, taskId, itemId, null)
            .then(() => loadReview())
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
    }

    const undo = (): void => {
        if (!taskId) return
        setBusy(true)
        fetchers
            .organizeTaskUndo(cfg, taskId)
            .then(() => {
                toast.ok('已撤销这次重新归类')
                onChanged()
            })
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false))
    }

    return (
        <Dialog open={open} onOpenChange={v => !v && onClose()}>
            <DialogContent className="sm:max-w-xl" data-reclassify-dialog>
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Sparkles className="text-primary size-4" />
                        重新归类
                    </DialogTitle>
                    <DialogDescription>
                        {reviewing
                            ? applicable === 0
                                ? '这次没有更合适的目录，书签会留在原处。'
                                : '确认后才会移动书签。'
                            : finished
                              ? '这次重新归类已经结束。'
                              : '正在判断该放哪里，这期间不会移动书签。'}
                    </DialogDescription>
                </DialogHeader>

                {error && (
                    <p className="text-xs text-red-500" role="alert">
                        {error}
                    </p>
                )}

                {!task || isTaskActive(task) ? (
                    <div className="bg-muted/50 rounded-xl px-4 py-8 text-center" role="status">
                        <Loader2 className="text-primary mx-auto size-5 animate-spin" />
                        <p className="text-muted-foreground mt-2 text-[13px]">
                            {task?.phase_note || '正在判断归类建议…'}
                            {task ? ` · ${task.checked}/${task.total}` : ''}
                        </p>
                    </div>
                ) : reviewing ? (
                    <div className="space-y-2">
                        {!single && (
                            <p className="text-muted-foreground text-xs tabular">
                                {applicable > 0 ? `${applicable} 条建议改放` : '这些书签都留在原目录'}
                            </p>
                        )}
                        <ul className="flex flex-col gap-2">
                            {rows.map(row => (
                                <li key={row.itemId} className="data-row rounded-lg px-3 py-2.5">
                                    <p className="truncate text-[13px] font-medium">{row.title}</p>
                                    <PathCompare
                                        fromPath={row.fromPath || '未知目录'}
                                        toPath={suggestedPath(row)}
                                        action={row.action}
                                    />
                                    {reasonOf(row) && (
                                        <p className="text-muted-foreground/80 mt-1.5 text-[11px]">
                                            {reasonOf(row)}
                                        </p>
                                    )}
                                    {row.action !== 'keep' && (
                                        <div className="mt-2">
                                            <Button
                                                variant="outline"
                                                size="xs"
                                                onClick={() => keepItem(row.itemId)}
                                            >
                                                留在原目录
                                            </Button>
                                        </div>
                                    )}
                                </li>
                            ))}
                        </ul>
                        {total > PAGE_SIZE && (
                            <NumberedPagination
                                page={page}
                                total={total}
                                pageSize={PAGE_SIZE}
                                onPageChange={setPage}
                                label="重新归类建议分页"
                            />
                        )}
                    </div>
                ) : (
                    <div className="space-y-2">
                        <p className="text-muted-foreground text-xs tabular">
                            已移动 {task?.moved ?? 0} · 保持 {task?.unchanged ?? 0}
                        </p>
                        <ul className="flex flex-col gap-2">
                            {doneItems.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(item => {
                                const moved = Boolean(item.to_path || item.category_path)
                                const toPath = item.to_path || (item.category_path ? `资料 / ${item.category_path}` : item.from_path || '原目录')
                                return (
                                    <li key={item.id} className="data-row rounded-lg px-3 py-2.5">
                                        <p className="truncate text-[13px] font-medium">{item.title}</p>
                                        <PathCompare
                                            fromPath={item.from_path || '原目录'}
                                            toPath={toPath}
                                            action={moved ? 'done-move' : 'done-keep'}
                                            fromLabel="原来"
                                            toLabel="结果"
                                        />
                                    </li>
                                )
                            })}
                        </ul>
                        {doneItems.length > PAGE_SIZE && (
                            <NumberedPagination
                                page={page}
                                total={doneItems.length}
                                pageSize={PAGE_SIZE}
                                onPageChange={setPage}
                                label="重新归类结果分页"
                            />
                        )}
                    </div>
                )}

                <DialogFooter>
                    {reviewing ? (
                        applicable === 0 ? (
                            <Button size="sm" disabled={busy} onClick={discard} data-reclassify-dismiss>
                                关闭
                            </Button>
                        ) : (
                            <>
                                <Button variant="outline" size="sm" disabled={busy} onClick={discard} data-reclassify-dismiss>
                                    取消
                                </Button>
                                <Button size="sm" disabled={busy} onClick={apply} data-reclassify-apply>
                                    {single ? '放到建议目录' : `改放 ${applicable} 条`}
                                </Button>
                            </>
                        )
                    ) : finished ? (
                        <>
                            {(task?.moved ?? 0) + (task?.converted ?? 0) > 0 && task?.undo_status === 'none' && (
                                <Button variant="outline" size="sm" disabled={busy} onClick={undo}>
                                    撤销
                                </Button>
                            )}
                            <Button size="sm" onClick={onClose}>
                                关闭
                            </Button>
                        </>
                    ) : (
                        <Button variant="outline" size="sm" onClick={onClose}>
                            收起
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
