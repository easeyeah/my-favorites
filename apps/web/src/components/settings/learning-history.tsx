import { Fragment, useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { useShell } from '@/components/layout'
import { EmptyHint, NumberedPagination, toast } from '@/components/shared'
import { Button } from '@/components/ui/button'
import { apiCall } from '@/lib/api'

interface LearningRecord {
    id: string
    title: string | null
    from_name: string | null
    to_name: string | null
    from_path?: string | null
    to_path?: string | null
    kind: string
    created_at: string
    reverted_at?: string | null
}

interface HistoryPage {
    items: LearningRecord[]
    total: number
}

const PAGE_SIZE = 10
const ACTION_LABELS: Record<string, string> = {
    move: '手动移动',
    batch_move: '批量移动',
    apply: '应用整理结果',
    explicit: '手动选择分类',
    reject: '纠正分类建议',
    undo: '撤销整理',
    rename: '重命名目录',
    delete: '删除目录',
}

export function LearningHistory({ onRemove }: { onRemove: () => void }) {
    const { cfg } = useShell()
    const [page, setPage] = useState(1)
    const [data, setData] = useState<HistoryPage | null>(null)
    const [revision, setRevision] = useState(0)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState(false)
    const [deletingId, setDeletingId] = useState<string | null>(null)

    useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        setLoading(true)
        setLoadError(false)
        void apiCall<HistoryPage>(cfg, `/learning/signals?limit=${PAGE_SIZE}&offset=${(page - 1) * PAGE_SIZE}`, { signal })
            .then(response => {
                if (signal.aborted) return
                const lastPage = Math.max(1, Math.ceil(response.total / PAGE_SIZE))
                if (page > lastPage) {
                    setPage(lastPage)
                    return
                }
                setData(response)
                setLoading(false)
            })
            .catch(() => {
                if (signal.aborted) return
                setLoadError(true)
                setLoading(false)
            })
        return () => controller.abort()
    }, [cfg, page, revision])

    const reload = () => setRevision(current => current + 1)

    const remove = async (id: string) => {
        setDeletingId(id)
        try {
            await apiCall(cfg, `/learning/signals/${encodeURIComponent(id)}`, { method: 'DELETE' })
            setLoading(true)
            reload()
            onRemove()
        } catch (error) {
            toast.err(`移除记录失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
            setDeletingId(null)
        }
    }

    if (loadError) {
        return (
            <div className="flex flex-wrap items-center gap-2">
                <p role="status" className="settings-help">暂时无法加载学习记录。</p>
                <Button size="xs" variant="outline" onClick={reload}>重试</Button>
            </div>
        )
    }
    if (!data) return <p role="status" className="settings-help">正在加载记录…</p>
    if (data.total === 0) return <EmptyHint>还没有学习记录。</EmptyHint>

    const busy = loading || deletingId !== null
    return (
        <div aria-busy={busy}>
            <ul>
                {data.items.map((record, index) => (
                    <Fragment key={record.id}>
                        {index > 0 && <li aria-hidden="true" className="bg-border/60 h-px" />}
                        <li className="data-row list-row">
                            <div className="min-w-0 flex-1">
                                <p className="truncate text-sm" title={record.title ?? undefined}>{record.title || '书签已移除'}</p>
                                <p className="text-muted-foreground break-words text-xs">
                                    {record.from_path || record.from_name || '未分类'} → {record.to_path || record.to_name || '未分类'}
                                </p>
                                <p className="text-muted-foreground text-xs">
                                    {ACTION_LABELS[record.kind] ?? '分类操作'}
                                    {record.reverted_at && ' · 已撤销'}
                                    {' · '}
                                    <time dateTime={record.created_at}>{new Date(record.created_at).toLocaleString('zh-CN')}</time>
                                </p>
                            </div>
                            <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                aria-label={`移除学习记录：${record.title || '书签已移除'}`}
                                title="移除学习记录"
                                onClick={() => void remove(record.id)}
                            >
                                <Trash2 aria-hidden="true" />
                            </Button>
                        </li>
                    </Fragment>
                ))}
            </ul>
            <NumberedPagination
                page={page}
                total={data.total}
                pageSize={PAGE_SIZE}
                disabled={busy}
                label="学习记录分页"
                onPageChange={nextPage => {
                    if (nextPage === page) return
                    setLoading(true)
                    setPage(nextPage)
                }}
            />
        </div>
    )
}
