/**
 * D156 分类池膨胀治理：目录合并建议面板（互斥右栏，仿版本历史）。
 *
 * 设计边界：合并**永不自动执行**——面板只呈现建议 + 证据，逐条由用户确认；
 * 合并在同一事务写 organize_version，撤销在版本历史里可达。
 * 默认方向：低频→高频（条数少的一侧并入多的一侧），箭头可切换——用户拍板永远优先于默认。
 * 文案把人引向 fresh 整库整理（D120）——真正的「分类整体重构」不该靠手工一个个合并。
 */
import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, Loader2, Merge, RefreshCw, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { fetchers } from '@/lib/api'
import type { FolderMergeSuggestion } from '@/lib/api'
import { useShell } from '@/components/layout'
import { toast } from '@/components/shared'

export function SynonymPanel({
    onClose,
    onMerged,
}: {
    onClose: () => void
    /** 合并成功后刷新目录树与列表 */
    onMerged: () => void
}) {
    const { cfg } = useShell()
    const [items, setItems] = useState<FolderMergeSuggestion[] | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [busyId, setBusyId] = useState<string | null>(null)
    const [scanning, setScanning] = useState(false)
    /** 用户手动切换过方向的建议 id（默认低频→高频） */
    const [swapped, setSwapped] = useState<Set<string>>(new Set())

    const load = useCallback(() => {
        setError(null)
        fetchers
            .folderSynonymSuggestions(cfg)
            .then(r => setItems(r.suggestions))
            .catch(err => {
                setError(err instanceof Error ? err.message : String(err))
                setItems([])
            })
    }, [cfg])

    useEffect(() => {
        load()
    }, [load])

    const mergeDirs = async (
        id: string,
        fromId: string,
        toId: string,
        fromName: string,
        toName: string,
    ) => {
        setBusyId(id)
        try {
            const r = await fetchers.mergeFolders(cfg, fromId, toId)
            toast.ok(
                r.movedBookmarks > 0
                    ? `已合并「${fromName}」→「${toName}」${r.movedBookmarks} 条书签（可在版本历史撤销）`
                    : `已合并「${fromName}」→「${toName}」（空目录已清理，可在版本历史撤销）`,
            )
            load()
            onMerged()
        } catch (err) {
            toast.err(`合并失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
            setBusyId(null)
        }
    }

    const dismiss = async (s: FolderMergeSuggestion) => {
        setBusyId(s.id)
        try {
            await fetchers.dismissFolderSynonymSuggestion(cfg, s.id)
            setItems(prev => (prev ?? []).filter(x => x.id !== s.id))
        } catch (err) {
            toast.err(`忽略失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
            setBusyId(null)
        }
    }

    const rescan = async () => {
        setScanning(true)
        try {
            const r = await fetchers.scanFolderSynonyms(cfg)
            setItems(r.suggestions)
        } catch (err) {
            toast.err(`体检失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
            setScanning(false)
        }
    }

    return (
        <div>
            <div className="mb-3 flex items-center justify-between">
                <h2 className="flex items-center gap-1.5 text-lg font-bold">
                    <Merge className="size-4" /> 疑似重复分类
                </h2>
                <div className="flex items-center gap-1">
                    <Button size="xs" variant="ghost" onClick={() => void rescan()} disabled={scanning}>
                        {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
                        重新体检
                    </Button>
                    <Button size="xs" variant="ghost" onClick={onClose}>
                        <X className="size-3.5" /> 关闭
                    </Button>
                </div>
            </div>

            <p className="text-muted-foreground mb-3 text-[13px]">
                合并只在你确认后进行，可在版本历史整批撤销；箭头可切换合并方向。想整体重构分类？
                用「整理全部书签」配合「全新分类模式」，比逐个合并更彻底。
            </p>

            {items === null ? (
                <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
                    <Loader2 className="size-4 animate-spin" /> 加载中…
                </div>
            ) : error ? (
                <div className="py-6 text-center text-sm text-red-600">
                    加载失败：{error}
                    <div className="mt-2">
                        <Button size="xs" variant="outline" onClick={load}>
                            重试
                        </Button>
                    </div>
                </div>
            ) : items.length === 0 ? (
                <div className="text-muted-foreground py-6 text-center text-sm">没有发现疑似重复的分类。</div>
            ) : (
                <div className="space-y-2">
                    {items.map(s => {
                        const evidence = s.evidence ? (() => {
                            try {
                                return JSON.parse(s.evidence) as {
                                    nameEqual?: boolean
                                    nameSimilarity?: number
                                    hostOverlap?: number | null
                                    sampleA?: string[]
                                    sampleB?: string[]
                                }
                            } catch {
                                return null
                            }
                        })() : null
                        const busy = busyId === s.id
                        // 默认方向 = 低频→高频（条数少的一侧并入多的一侧）；swapped 为用户显式反转
                        const defaultLowToHigh = s.aCount <= s.bCount
                        const dir = swapped.has(s.id) ? !defaultLowToHigh : defaultLowToHigh
                        const fromId = dir ? s.from_folder_id : s.to_folder_id
                        const fromName = dir ? s.from_name : s.to_name
                        const fromCount = dir ? s.aCount : s.bCount
                        const toId = dir ? s.to_folder_id : s.from_folder_id
                        const toName = dir ? s.to_name : s.from_name
                        const toCount = dir ? s.bCount : s.aCount
                        const samples = dir ? evidence?.sampleA : evidence?.sampleB
                        const otherSamples = dir ? evidence?.sampleB : evidence?.sampleA
                        return (
                            <div key={s.id} className="data-row rounded-xl bg-muted/50 p-3">
                                <div className="flex flex-wrap items-center gap-1.5 text-[13px]">
                                    <span className="font-medium">{fromName}</span>
                                    <span className="text-muted-foreground tabular text-[11px]">({fromCount})</span>
                                    <button
                                        type="button"
                                        className="text-muted-foreground hover:text-foreground rounded p-0.5"
                                        title="切换合并方向"
                                        onClick={() =>
                                            setSwapped(prev => {
                                                const next = new Set(prev)
                                                if (next.has(s.id)) next.delete(s.id)
                                                else next.add(s.id)
                                                return next
                                            })
                                        }
                                    >
                                        <ArrowRight className="size-3.5 shrink-0" />
                                    </button>
                                    <span className="font-medium">{toName}</span>
                                    <span className="text-muted-foreground tabular text-[11px]">({toCount})</span>
                                    <span className="bg-primary/10 text-primary ml-1 rounded px-1.5 py-0.5 text-[10.5px]">
                                        {s.method === 'name'
                                            ? '名称相同'
                                            : `疑似 ${Math.round((evidence?.nameSimilarity ?? s.score) * 100)}%`}
                                    </span>
                                    <span className="ml-auto flex items-center gap-1">
                                        <Button
                                            size="xs"
                                            disabled={busy}
                                            onClick={() => void mergeDirs(s.id, fromId, toId, fromName, toName)}
                                        >
                                            {busy ? <Loader2 className="size-3.5 animate-spin" /> : '合并'}
                                        </Button>
                                        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void dismiss(s)}>
                                            忽略
                                        </Button>
                                    </span>
                                </div>
                                {(samples?.length || otherSamples?.length) && (
                                    <p className="text-muted-foreground/70 mt-1.5 truncate text-[11px]">
                                        样本：{[...(samples ?? []).slice(0, 2), '…', ...(otherSamples ?? []).slice(0, 2)].join(' · ')}
                                    </p>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
