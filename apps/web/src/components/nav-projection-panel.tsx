/**
 * D169：站点化投影（F4.7，D127 补的管理台入口）——页尾折叠区，默认收起、展开时才取数。
 * 公开页站点卡接线未做（产品.md §10④），不占配置页首屏。
 */
import { useCallback, useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, Loader2, Network } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Btn, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, fetchers } from '@/lib/api'

export function NavProjectionPanel() {
    const { cfg } = useShell()
    const [open, setOpen] = useState(false)
    const [projection, setProjection] = useState<{ counts: Record<string, number>; built_at?: string } | null>(
        null,
    )
    const [rows, setRows] = useState<
        Array<{ domain: string; title: string; url: string; upgraded: boolean; count: number }>
    >([])
    const [busy, setBusy] = useState(false)

    const load = useCallback(() => {
        fetchers
            .navProjection(cfg)
            .then(r => setProjection(r.projection))
            .catch(() => setProjection(null))
        fetchers
            .navProjectionList(cfg, 'sites')
            .then(r => setRows(r.rows.slice(0, 12)))
            .catch(() => setRows([]))
    }, [cfg])
    useEffect(() => {
        if (open) load()
    }, [open, load])

    const rebuild = async () => {
        setBusy(true)
        try {
            const r = await fetchers.rebuildNavProjection(cfg)
            toast.ok(`站点化投影已重建：${r.counts.sites ?? 0} 个站点 / ${r.counts.content ?? 0} 篇内容`)
            load()
        } catch (e) {
            toast.err(`重建失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="bg-muted/40 mt-6 rounded-xl">
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen(v => !v)}
                className="data-row flex w-full items-center gap-2 rounded-xl px-4 py-3 text-left"
            >
                {open ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}
                <Network className="size-4 shrink-0" />
                <span className="text-sm font-semibold">站点化投影</span>
                <span className="text-muted-foreground text-xs">把同域书签归并成站点卡</span>
            </button>
            {open && (
                <div className="space-y-3 px-4 pb-4 text-sm">
                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        <p className="text-muted-foreground mr-auto text-xs">
                            投影是快照，重建只更新站点卡，不影响书签。
                        </p>
                        <Btn size="sm" onClick={() => void rebuild()} disabled={busy}>
                            {busy ? <Loader2 className="animate-spin" /> : <Network />} 重建
                        </Btn>
                    </div>
                    {projection ? (
                        <>
                            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                                {[
                                    ['站点', projection.counts.sites ?? 0],
                                    ['引用', projection.counts.refs ?? 0],
                                    ['归并', projection.counts.merged ?? 0],
                                    ['内容', projection.counts.content ?? 0],
                                ].map(([label, n]) => (
                                    <div key={label} className="rounded-lg bg-background/70 px-3 py-2">
                                        <p className="text-muted-foreground text-[11px]">{label}</p>
                                        <p className="mt-0.5 text-lg font-bold tabular-nums">{n}</p>
                                    </div>
                                ))}
                            </div>
                            {projection.built_at && (
                                <p className="text-muted-foreground text-[11px]">
                                    上次重建：{new Date(projection.built_at).toLocaleString()}
                                </p>
                            )}
                        </>
                    ) : (
                        <p className="text-muted-foreground text-xs">还没重建过，点「重建」生成站点卡。</p>
                    )}
                    {rows.length > 0 && (
                        <div className="divide-border/60 divide-y rounded-xl bg-background/50">
                            {rows.map(r => (
                                <div
                                    key={`${r.domain}-${r.url}`}
                                    className="data-row flex items-center gap-3 px-3 py-2"
                                >
                                    <div className="min-w-0 flex-1">
                                        <p className="truncate text-xs font-medium">{r.title || r.domain}</p>
                                        <p className="text-muted-foreground truncate text-[11px]">{r.domain}</p>
                                    </div>
                                    <span className="text-muted-foreground text-[11px] tabular-nums">{r.count} 条</span>
                                    {r.upgraded && <Badge variant="secondary">站点卡</Badge>}
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}
