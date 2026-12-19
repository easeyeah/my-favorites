import { useCallback, useEffect, useState } from 'react'
import { Loader2, Network } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Btn, NumberedPagination, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, fetchers } from '@/lib/api'

type Projection = Awaited<ReturnType<typeof fetchers.navProjection>>['projection']
type SiteRows = Awaited<ReturnType<typeof fetchers.navProjectionList>>['rows']

const PAGE_SIZE = 10

export function NavProjectionPanel() {
    const { cfg } = useShell()
    const [projection, setProjection] = useState<Projection>(null)
    const [rows, setRows] = useState<SiteRows>([])
    const [page, setPage] = useState(1)
    const [loading, setLoading] = useState(true)
    const [loadError, setLoadError] = useState(false)
    const [rebuilding, setRebuilding] = useState(false)
    const current = Math.min(page, Math.max(1, Math.ceil(rows.length / PAGE_SIZE)))

    const load = useCallback(async () => {
        setLoading(true)
        setLoadError(false)
        try {
            const { projection } = await fetchers.navProjection(cfg)
            const rows = projection ? (await fetchers.navProjectionList(cfg)).rows : []
            setProjection(projection)
            setRows(rows)
            setPage(1)
        } catch {
            setLoadError(true)
        } finally {
            setLoading(false)
        }
    }, [cfg])
    useEffect(() => {
        void load()
    }, [load])

    const rebuild = async () => {
        setRebuilding(true)
        try {
            const r = await fetchers.rebuildNavProjection(cfg)
            toast.ok(`站点化投影已重建：${r.counts.sites ?? 0} 个站点 / ${r.counts.content ?? 0} 篇内容`)
            await load()
        } catch (e) {
            toast.err(`重建失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setRebuilding(false)
        }
    }

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="settings-help">把同域书签归并成站点卡。</p>
                <Btn size="sm" onClick={() => void rebuild()} disabled={loading || rebuilding}>
                    {rebuilding ? <Loader2 className="animate-spin" /> : <Network />} 重建
                </Btn>
            </div>
            {loading ? (
                <p className="settings-help" role="status">正在加载投影…</p>
            ) : loadError ? (
                <div className="flex items-center gap-2">
                    <p className="settings-help" role="status">暂时无法加载站点化投影。</p>
                    <Btn size="xs" onClick={() => void load()}>重试</Btn>
                </div>
            ) : projection ? (
                <>
                    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {([
                            ['站点', 'sites'],
                            ['引用', 'refs'],
                            ['归并', 'merged'],
                            ['内容', 'content'],
                        ] as const).map(([label, key]) => (
                            <div key={key} className="rounded-lg bg-muted/40 px-3 py-2">
                                <dt className="text-muted-foreground text-xs">{label}</dt>
                                <dd className="text-lg font-semibold tabular-nums">{projection.counts[key] ?? 0}</dd>
                            </div>
                        ))}
                    </dl>
                    {projection.built_at && (
                        <p className="settings-help">上次重建：{new Date(projection.built_at).toLocaleString()}</p>
                    )}
                    {rows.length > 0 && (
                        <div>
                            <ul aria-label="投影站点">
                                {rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map((row, index) => (
                                    <li key={`${row.domain}-${row.url}`}>
                                        {index > 0 && <div aria-hidden className="h-px bg-border/60" />}
                                        <div tabIndex={0} className="data-row flex items-center gap-3 rounded-lg px-3 py-2">
                                            <div className="min-w-0 flex-1">
                                                <p className="truncate text-[13px] font-medium">{row.title || row.domain}</p>
                                                <p className="text-muted-foreground truncate text-xs">{row.domain}</p>
                                            </div>
                                            <span className="text-muted-foreground text-xs tabular-nums">{row.count} 条</span>
                                            {row.upgraded && <Badge variant="secondary">站点卡</Badge>}
                                        </div>
                                    </li>
                                ))}
                            </ul>
                            <NumberedPagination
                                label="投影站点分页"
                                page={current}
                                total={rows.length}
                                pageSize={PAGE_SIZE}
                                onPageChange={setPage}
                            />
                        </div>
                    )}
                </>
            ) : (
                <p className="settings-help">还没重建过，点「重建」生成站点卡。</p>
            )}
        </div>
    )
}
