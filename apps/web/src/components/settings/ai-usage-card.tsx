/**
 * D192：AI 用量报表——调用次数 / token / 按模型自动估价（USD + 参考 CNY）。
 */
import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { apiCall } from '@/lib/api'
import { useShell } from '@/components/layout'
import { Btn, NumberedPagination, toast } from '@/components/shared'
import { cn } from '@/lib/utils'

type Range = 'today' | '7d' | '30d'

interface CostFields {
    costUsdMicros: number | null
    costUsd: number | null
    costCny: number | null
}

interface UsageReport {
    range: Range
    cnyPerUsd: number
    summary: {
        calls: number
        promptTokens: number
        completionTokens: number
        totalTokens: number
        pricedCalls: number
        unpricedCalls: number
        peakCalls?: number
        offpeakCalls?: number
    } & CostFields
    byModel: Array<
        {
            model: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            priceSource: string | null
            peakCalls?: number
            offpeakCalls?: number
        } & CostFields
    >
    byDay: Array<
        {
            day: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
        } & CostFields
    >
    priceCatalog: {
        syncedAt: string | null
        source: string
        modelCount: number
    }
    timeWindows?: {
        rules: string[]
        deepseekNow: string
        note: string
    }
}

const RANGE_OPTS: Array<{ id: Range; label: string }> = [
    { id: 'today', label: '今日' },
    { id: '7d', label: '近 7 日' },
    { id: '30d', label: '近 30 日' },
]

const PRICE_LABEL: Record<string, string> = {
    litellm: '价目',
    seed: '种子',
    local_free: '本地免费',
}

function fmtUsd(v: number | null | undefined): string {
    if (v == null) return '—'
    if (v === 0) return '$0'
    if (v < 0.01) return `$${v.toFixed(4)}`
    return `$${v.toFixed(2)}`
}

function fmtCny(v: number | null | undefined): string {
    if (v == null) return '—'
    if (v === 0) return '¥0'
    if (v < 0.01) return `¥${v.toFixed(3)}`
    return `¥${v.toFixed(2)}`
}

function fmtTokens(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
    if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
    return String(n)
}

export function AiUsageCard() {
    const { cfg } = useShell()
    const [range, setRange] = useState<Range>('7d')
    const [data, setData] = useState<UsageReport | null>(null)
    const [loading, setLoading] = useState(false)
    const [refreshing, setRefreshing] = useState(false)
    const [dayPage, setDayPage] = useState(1)
    const pageSize = 10

    const load = useCallback(async () => {
        setLoading(true)
        try {
            const r = await apiCall<UsageReport>(cfg, `/settings/ai-usage?range=${range}`)
            setData(r)
            setDayPage(1)
        } catch (err) {
            toast.err(String(err).slice(0, 120))
        } finally {
            setLoading(false)
        }
    }, [cfg, range])

    useEffect(() => {
        void load()
    }, [load])

    const refreshPrices = async () => {
        setRefreshing(true)
        try {
            await apiCall(cfg, '/settings/ai-usage/prices/refresh', { method: 'POST', body: '{}' })
            toast.ok('价目已刷新')
            await load()
        } catch (err) {
            toast.err(String(err).slice(0, 120))
        } finally {
            setRefreshing(false)
        }
    }

    const days = data?.byDay ?? []
    const dayTotal = days.length
    const safePage = Math.min(dayPage, Math.max(1, Math.ceil(dayTotal / pageSize) || 1))
    const daySlice = days.slice((safePage - 1) * pageSize, safePage * pageSize)

    return (
        <div className="space-y-5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
                <div className="bg-muted/60 flex rounded-lg p-0.5">
                    {RANGE_OPTS.map(o => (
                        <button
                            key={o.id}
                            type="button"
                            onClick={() => setRange(o.id)}
                            className={cn(
                                'rounded-md px-2.5 py-1 text-xs transition-colors',
                                range === o.id
                                    ? 'bg-primary font-medium text-primary-foreground'
                                    : 'text-muted-foreground hover:text-foreground',
                            )}
                        >
                            {o.label}
                        </button>
                    ))}
                </div>
                <Btn
                    size="xs"
                    variant="outline"
                    disabled={refreshing || loading}
                    onClick={() => void refreshPrices()}
                    className="ml-auto"
                >
                    <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
                    刷新价目
                </Btn>
            </div>

            <p className="text-muted-foreground text-[11px] leading-relaxed">
                费用按公开模型价目自动估算（美元为主；人民币按 1 USD ≈ {data?.cnyPerUsd ?? 7.2}{' '}
                CNY 仅供参考，非账单对账）。上线后新产生的调用才会统计。
                {data?.priceCatalog?.syncedAt
                    ? ` 价目 ${data.priceCatalog.source} · ${data.priceCatalog.modelCount} 模 · ${data.priceCatalog.syncedAt.slice(0, 16).replace('T', ' ')}`
                    : ''}
            </p>
            {data?.timeWindows && (
                <p className="text-muted-foreground text-[11px] leading-relaxed">
                    时段价（上海时区）：DeepSeek 当前为
                    <span className="text-foreground font-medium">
                        {data.timeWindows.deepseekNow === 'peak'
                            ? '高峰'
                            : data.timeWindows.deepseekNow === 'offpeak'
                              ? '空闲'
                              : '标准'}
                    </span>
                    。{data.timeWindows.note}
                    {data.timeWindows.rules.length > 0 && (
                        <>
                            {' '}
                            规则：{data.timeWindows.rules.join('；')}
                        </>
                    )}
                </p>
            )}

            {loading && !data ? (
                <p className="text-muted-foreground text-xs">加载中…</p>
            ) : !data || data.summary.calls === 0 ? (
                <p className="bg-muted/40 text-muted-foreground rounded-lg px-3 py-4 text-xs leading-relaxed">
                    尚无用量记录。配置 AI 模型并产生整理 / 摘要 / 向量化调用后，这里会显示次数、token 与估费。
                </p>
            ) : (
                <>
                    <div className="bg-muted/40 grid grid-cols-2 gap-3 rounded-lg px-3 py-3 sm:grid-cols-4">
                        <Stat
                            label="调用"
                            value={String(data.summary.calls)}
                            hint={
                                (data.summary.offpeakCalls ?? 0) > 0 || (data.summary.peakCalls ?? 0) > 0
                                    ? `高峰 ${data.summary.peakCalls ?? 0} · 空闲 ${data.summary.offpeakCalls ?? 0}`
                                    : undefined
                            }
                        />
                        <Stat label="输入 token" value={fmtTokens(data.summary.promptTokens)} />
                        <Stat label="输出 token" value={fmtTokens(data.summary.completionTokens)} />
                        <Stat
                            label="估费"
                            value={`${fmtUsd(data.summary.costUsd)} / ${fmtCny(data.summary.costCny)}`}
                            hint={
                                data.summary.unpricedCalls > 0
                                    ? `${data.summary.unpricedCalls} 次未收录价格`
                                    : undefined
                            }
                        />
                    </div>

                    <div>
                        <h3 className="mb-2 text-xs font-semibold tracking-wide">按模型</h3>
                        <ul className="divide-border/60 divide-y">
                            {data.byModel.map(row => (
                                <li key={row.model} className="data-row flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5">
                                    <span className="min-w-0 flex-1 truncate font-medium">{row.model}</span>
                                    <span className="text-muted-foreground text-xs">{row.calls} 次</span>
                                    <span className="text-muted-foreground text-xs">
                                        {fmtTokens(row.promptTokens)}→{fmtTokens(row.completionTokens)}
                                    </span>
                                    <span className="text-xs font-medium">
                                        {fmtUsd(row.costUsd)}
                                        <span className="text-muted-foreground font-normal">
                                            {' '}
                                            · {fmtCny(row.costCny)}
                                        </span>
                                    </span>
                                    <span
                                        className={cn(
                                            'rounded px-1.5 py-px text-[10px]',
                                            row.priceSource
                                                ? 'bg-muted text-muted-foreground'
                                                : 'bg-amber-50 text-amber-800',
                                        )}
                                    >
                                        {row.priceSource ? PRICE_LABEL[row.priceSource] ?? row.priceSource : '未收录'}
                                    </span>
                                    {(row.offpeakCalls ?? 0) > 0 && (
                                        <span className="rounded bg-emerald-50 px-1.5 py-px text-[10px] text-emerald-800">
                                            空闲 {row.offpeakCalls}
                                        </span>
                                    )}
                                    {(row.peakCalls ?? 0) > 0 && (
                                        <span className="rounded bg-orange-50 px-1.5 py-px text-[10px] text-orange-800">
                                            高峰 {row.peakCalls}
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </div>

                    <div>
                        <h3 className="mb-2 text-xs font-semibold tracking-wide">按日</h3>
                        <ul className="divide-border/60 divide-y">
                            {daySlice.map(row => (
                                <li key={row.day} className="data-row flex items-center gap-3 py-2.5">
                                    <span className="w-24 shrink-0 font-medium tabular-nums">{row.day}</span>
                                    <span className="text-muted-foreground text-xs">{row.calls} 次</span>
                                    <span className="text-muted-foreground min-w-0 flex-1 text-xs">
                                        {fmtTokens(row.totalTokens)} tokens
                                    </span>
                                    <span className="text-xs font-medium">
                                        {fmtUsd(row.costUsd)}
                                        <span className="text-muted-foreground font-normal">
                                            {' '}
                                            · {fmtCny(row.costCny)}
                                        </span>
                                    </span>
                                </li>
                            ))}
                        </ul>
                        {dayTotal > pageSize && (
                            <div className="mt-3">
                                <NumberedPagination
                                    label="用量按日分页"
                                    page={safePage}
                                    total={dayTotal}
                                    pageSize={pageSize}
                                    onPageChange={setDayPage}
                                    disabled={loading}
                                />
                            </div>
                        )}
                    </div>
                </>
            )}
        </div>
    )
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
    return (
        <div>
            <p className="text-muted-foreground text-[11px]">{label}</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums">{value}</p>
            {hint && <p className="text-muted-foreground mt-0.5 text-[10px]">{hint}</p>}
        </div>
    )
}
