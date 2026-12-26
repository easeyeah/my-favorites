/**
 * D192：AI 用量报表——调用次数 / token / 按模型自动估价（USD + 参考 CNY）。
 * 说明默认收起；按日柱状图、按模型条形图。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { CircleHelp } from 'lucide-react'
import { apiCall } from '@/lib/api'
import { useShell } from '@/components/layout'
import { toast } from '@/components/shared'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import {
    alignUsageDays,
    shortDayLabel,
    usageChartMax,
    usageMetricValue,
    type UsageMetric,
    type UsageRange,
} from './ai-usage-charts'

type Range = UsageRange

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

const METRIC_OPTS: Array<{ id: UsageMetric; label: string }> = [
    { id: 'calls', label: '调用' },
    { id: 'tokens', label: 'Token' },
    { id: 'cost', label: '估费' },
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

function fmtMetric(metric: UsageMetric, row: { calls: number; totalTokens: number; costUsd: number | null }): string {
    if (metric === 'calls') return `${row.calls} 次`
    if (metric === 'tokens') return `${fmtTokens(row.totalTokens)} token`
    return fmtUsd(row.costUsd)
}

export function AiUsageCard() {
    const { cfg } = useShell()
    const [range, setRange] = useState<Range>('7d')
    const [metric, setMetric] = useState<UsageMetric>('tokens')
    const [data, setData] = useState<UsageReport | null>(null)
    const [loading, setLoading] = useState(false)
    const [helpOpen, setHelpOpen] = useState(false)
    const [focusDay, setFocusDay] = useState<string | null>(null)
    const [focusModel, setFocusModel] = useState<string | null>(null)

    const load = useCallback(async () => {
        setLoading(true)
        try {
            const r = await apiCall<UsageReport>(cfg, `/settings/ai-usage?range=${range}`)
            setData(r)
            setFocusDay(null)
            setFocusModel(null)
        } catch (err) {
            toast.err(String(err).slice(0, 120))
        } finally {
            setLoading(false)
        }
    }, [cfg, range])

    useEffect(() => {
        void load()
    }, [load])

    const days = useMemo(() => (data ? alignUsageDays(data.range, data.byDay) : []), [data])
    const dayMax = usageChartMax(days.map(row => usageMetricValue(row, metric)))
    const activeDay = days.find(row => row.day === focusDay) ?? days.filter(row => row.calls > 0).at(-1) ?? days.at(-1)
    const models = data?.byModel ?? []
    const modelMax = usageChartMax(models.map(row => usageMetricValue(row, metric)))
    const activeModel = models.find(row => row.model === focusModel) ?? models[0]
    const showDayLabels = days.length <= 7
    const dayBarMax = days.length <= 1 ? 'max-w-16' : days.length <= 7 ? 'max-w-10' : 'max-w-2'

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
                <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-expanded={helpOpen}
                    aria-controls="ai-usage-help"
                    onClick={() => setHelpOpen(v => !v)}
                    className="text-muted-foreground"
                >
                    <CircleHelp className="size-3.5" />
                    说明
                </Button>
            </div>

            {helpOpen && (
                <div id="ai-usage-help" className="bg-muted/40 space-y-2 rounded-lg px-3 py-3">
                    <p className="settings-help">
                        费用按公开模型价目自动估算（美元为主；人民币按 1 USD ≈ {data?.cnyPerUsd ?? 7.2}{' '}
                        CNY 仅供参考，非账单对账）。上线后新产生的调用才会统计。
                        {data?.priceCatalog?.syncedAt
                            ? ` 价目 ${data.priceCatalog.source} · ${data.priceCatalog.modelCount} 模 · ${data.priceCatalog.syncedAt.slice(0, 16).replace('T', ' ')}`
                            : ''}
                    </p>
                    {data?.timeWindows && (
                        <p className="settings-help">
                            时段价（上海时区）：DeepSeek 当前为
                            <span className="text-foreground font-medium">
                                {data.timeWindows.deepseekNow === 'peak'
                                    ? '高峰'
                                    : data.timeWindows.deepseekNow === 'offpeak'
                                      ? '空闲'
                                      : '标准'}
                            </span>
                            。{data.timeWindows.note}
                            {data.timeWindows.rules.length > 0 && <> 规则：{data.timeWindows.rules.join('；')}</>}
                        </p>
                    )}
                </div>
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

                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold tracking-wide">图表指标</h3>
                        <div className="bg-muted/60 flex rounded-lg p-0.5">
                            {METRIC_OPTS.map(o => (
                                <button
                                    key={o.id}
                                    type="button"
                                    onClick={() => setMetric(o.id)}
                                    className={cn(
                                        'rounded-md px-2.5 py-1 text-xs transition-colors',
                                        metric === o.id
                                            ? 'bg-primary font-medium text-primary-foreground'
                                            : 'text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    {o.label}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div>
                        <h3 className="mb-2 text-xs font-semibold tracking-wide">按日</h3>
                        <div className="bg-muted/40 rounded-lg px-3 pt-3 pb-2">
                            <div
                                className={cn(
                                    'flex h-36 items-end',
                                    days.length > 7 ? 'gap-px' : 'gap-2',
                                )}
                                role="group"
                                aria-label={`按日${METRIC_OPTS.find(o => o.id === metric)?.label}柱状图`}
                            >
                                {days.map(row => {
                                    const value = usageMetricValue(row, metric)
                                    const pct = value <= 0 || dayMax <= 0 ? 0 : Math.max(6, (value / dayMax) * 100)
                                    const selected = activeDay?.day === row.day
                                    return (
                                        <button
                                            key={row.day}
                                            type="button"
                                            className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
                                            aria-label={`${row.day} ${row.calls} 次，${fmtTokens(row.totalTokens)} token，${fmtUsd(row.costUsd)}`}
                                            aria-pressed={selected}
                                            onMouseEnter={() => setFocusDay(row.day)}
                                            onFocus={() => setFocusDay(row.day)}
                                            onClick={() => setFocusDay(row.day)}
                                        >
                                            <span
                                                className={cn(
                                                    'w-full rounded-t-sm transition-colors',
                                                    dayBarMax,
                                                    selected ? 'bg-primary' : 'bg-primary/55 group-hover:bg-primary/80',
                                                    value <= 0 && 'bg-transparent',
                                                )}
                                                style={{ height: `${value <= 0 ? 0 : pct}%` }}
                                            />
                                        </button>
                                    )
                                })}
                            </div>
                            <div className="bg-muted-foreground/15 h-px" />
                            {showDayLabels ? (
                                <div className="mt-1.5 flex">
                                    {days.map(row => (
                                        <span
                                            key={row.day}
                                            className="text-muted-foreground min-w-0 flex-1 text-center text-[10px] tabular-nums"
                                        >
                                            {shortDayLabel(row.day)}
                                        </span>
                                    ))}
                                </div>
                            ) : (
                                <div className="text-muted-foreground relative mt-1.5 h-4 text-[10px] tabular-nums">
                                    <span className="absolute left-0">{shortDayLabel(days[0]?.day ?? '')}</span>
                                    <span className="absolute left-1/2 -translate-x-1/2">
                                        {shortDayLabel(days[Math.floor((days.length - 1) / 2)]?.day ?? '')}
                                    </span>
                                    <span className="absolute right-0">{shortDayLabel(days.at(-1)?.day ?? '')}</span>
                                </div>
                            )}
                        </div>
                        {activeDay && (
                            <p className="text-muted-foreground mt-2 text-xs tabular-nums">
                                <span className="text-foreground font-medium">{activeDay.day}</span>
                                {' · '}
                                {activeDay.calls} 次 · {fmtTokens(activeDay.promptTokens)}→{fmtTokens(activeDay.completionTokens)}
                                {' · '}
                                {fmtUsd(activeDay.costUsd)}
                                <span className="text-muted-foreground"> · {fmtCny(activeDay.costCny)}</span>
                            </p>
                        )}
                    </div>

                    <div>
                        <h3 className="mb-2 text-xs font-semibold tracking-wide">按模型</h3>
                        <ul className="space-y-2">
                            {models.map(row => {
                                const value = usageMetricValue(row, metric)
                                const pct = value <= 0 || modelMax <= 0 ? 0 : Math.max(4, (value / modelMax) * 100)
                                const selected = activeModel?.model === row.model
                                return (
                                    <li key={row.model}>
                                        <button
                                            type="button"
                                            className="data-row w-full rounded-lg px-1 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-ring"
                                            aria-pressed={selected}
                                            onMouseEnter={() => setFocusModel(row.model)}
                                            onFocus={() => setFocusModel(row.model)}
                                            onClick={() => setFocusModel(row.model)}
                                        >
                                            <div className="mb-1 flex items-baseline justify-between gap-3">
                                                <span className={cn('min-w-0 truncate', selected && 'font-semibold')}>
                                                    {row.model}
                                                </span>
                                                <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
                                                    {fmtMetric(metric, row)}
                                                </span>
                                            </div>
                                            <div className="bg-muted h-2 overflow-hidden rounded-full">
                                                <div
                                                    className={cn(
                                                        'h-full rounded-full transition-[width]',
                                                        selected ? 'bg-primary' : 'bg-primary/55',
                                                    )}
                                                    style={{ width: `${value <= 0 ? 0 : pct}%` }}
                                                />
                                            </div>
                                        </button>
                                    </li>
                                )
                            })}
                        </ul>
                        {activeModel && (
                            <p className="text-muted-foreground mt-2 text-xs">
                                <span className="text-foreground font-medium">{activeModel.model}</span>
                                {' · '}
                                {activeModel.calls} 次 · {fmtTokens(activeModel.promptTokens)}→
                                {fmtTokens(activeModel.completionTokens)} · {fmtUsd(activeModel.costUsd)}
                                <span> · {fmtCny(activeModel.costCny)}</span>
                                {' · '}
                                {activeModel.priceSource
                                    ? PRICE_LABEL[activeModel.priceSource] ?? activeModel.priceSource
                                    : '未收录'}
                                {(activeModel.offpeakCalls ?? 0) > 0 && ` · 空闲 ${activeModel.offpeakCalls}`}
                                {(activeModel.peakCalls ?? 0) > 0 && ` · 高峰 ${activeModel.peakCalls}`}
                            </p>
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
