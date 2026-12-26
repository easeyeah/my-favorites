import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyHint, NumberedPagination, toast } from '@/components/shared'
import { useRoute } from '@/components/layout'
import { cn } from '@/lib/utils'
import { ApiError, fetchers, type AdminConfig, type PaymentRecordListView, type PaymentRecordView } from '@/lib/api'

const PAGE_SIZE = 10
const FILTERS = [
    { id: '', label: '全部' },
    { id: 'pending', label: '待支付' },
    { id: 'paid', label: '已支付' },
    { id: 'expired', label: '已过期' },
] as const

export function AccountPayments({ cfg }: { cfg: AdminConfig }) {
    const { detail } = useRoute()
    if (detail) return <PaymentDetail cfg={cfg} orderId={detail} />
    return <PaymentList cfg={cfg} />
}

function PaymentList({ cfg }: { cfg: AdminConfig }) {
    const [status, setStatus] = useState('')
    const [page, setPage] = useState(1)
    const [result, setResult] = useState<PaymentRecordListView | null>(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(false)
    const [revision, setRevision] = useState(0)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError(false)
        void fetchers.billingOrders(cfg, { status: status || undefined, page, pageSize: PAGE_SIZE }).then(
            next => {
                if (!cancelled) setResult(next)
            },
            () => {
                if (!cancelled) {
                    setResult(null)
                    setError(true)
                }
            },
        ).finally(() => {
            if (!cancelled) setLoading(false)
        })
        return () => {
            cancelled = true
        }
    }, [cfg, status, page, revision])

    const changeStatus = (next: string) => {
        setStatus(next)
        setPage(1)
    }

    return (
        <div>
            <div
                role="group"
                aria-label="按状态查看"
                className="bg-muted/60 mb-2 flex w-fit max-w-full flex-wrap gap-0.5 rounded-lg p-0.5"
            >
                {FILTERS.map(filter => (
                    <button
                        key={filter.id || 'all'}
                        type="button"
                        aria-pressed={status === filter.id}
                        onClick={() => changeStatus(filter.id)}
                        className={cn(
                            'rounded-md px-2.5 py-1 text-xs transition-colors',
                            status === filter.id
                                ? 'bg-primary font-medium text-primary-foreground'
                                : 'text-muted-foreground hover:text-foreground',
                        )}
                    >
                        {filter.label}
                    </button>
                ))}
            </div>

            {error ? (
                <div role="alert" className="flex items-center justify-between gap-2 px-2 py-2">
                    <span className="text-muted-foreground">支付记录暂时无法读取，请稍后重试。当前套餐和托管状态仍以云服务页为准。</span>
                    <Button size="xs" variant="outline" onClick={() => setRevision(n => n + 1)}>重试</Button>
                </div>
            ) : result === null || (loading && !result) ? (
                <EmptyHint>正在读取支付记录…</EmptyHint>
            ) : result.records.length === 0 && status ? (
                <div className="py-8 text-center">
                    <p className="text-muted-foreground text-xs">没有符合该状态的支付记录。</p>
                    <Button className="mt-2" size="xs" variant="ghost" onClick={() => changeStatus('')}>查看全部</Button>
                </div>
            ) : result.records.length === 0 ? (
                <div className="py-8 text-center">
                    <p className="text-muted-foreground text-xs">还没有支付记录。</p>
                    <p className="settings-help mt-2">开通 Pro 或续费托管并完成支付后，记录会出现在这里。</p>
                    <p className="mt-2">
                        <a className="text-sm text-primary hover:underline" href="#account/services">去云服务</a>
                    </p>
                </div>
            ) : (
                <>
                    <ul aria-label="支付记录列表" aria-busy={loading}>
                        {result.records.map((record, index) => (
                            <li key={record.orderId}>
                                {index > 0 && <div aria-hidden="true" className="h-px bg-border/60" />}
                                <PaymentRow record={record} />
                            </li>
                        ))}
                    </ul>
                    {result.total > PAGE_SIZE && (
                        <NumberedPagination
                            label="支付记录分页"
                            page={result.page}
                            total={result.total}
                            pageSize={PAGE_SIZE}
                            disabled={loading}
                            onPageChange={setPage}
                        />
                    )}
                </>
            )}
        </div>
    )
}

function PaymentRow({ record }: { record: PaymentRecordView }) {
    return (
        <a
            href={`#account/payments/${encodeURIComponent(record.orderId)}`}
            className="data-row list-row"
            aria-label={`${record.product} ${record.amount} ${record.statusLabel}`}
        >
            <span className="min-w-0">{record.product}</span>
            <Badge variant={statusVariant(record.status)}>{record.statusLabel}</Badge>
            <span className="tabular ml-auto shrink-0">{record.amount}</span>
            <time dateTime={record.time ?? undefined} className="shrink-0 text-xs text-muted-foreground">
                {listTime(record.timeLabel)}
            </time>
        </a>
    )
}

function PaymentDetail({ cfg, orderId }: { cfg: AdminConfig; orderId: string }) {
    const [record, setRecord] = useState<PaymentRecordView | null>(null)
    const [missing, setMissing] = useState(false)
    const [error, setError] = useState(false)
    const [revision, setRevision] = useState(0)

    useEffect(() => {
        let cancelled = false
        setRecord(null)
        setMissing(false)
        setError(false)
        void fetchers.billingOrder(cfg, orderId).then(
            next => {
                if (!cancelled) setRecord(next)
            },
            (err: unknown) => {
                if (cancelled) return
                if (err instanceof ApiError && err.status === 404) setMissing(true)
                else setError(true)
            },
        )
        return () => {
            cancelled = true
        }
    }, [cfg, orderId, revision])

    if (missing) {
        return (
            <div className="space-y-2">
                <p>未找到该支付记录。</p>
                <a className="text-sm text-primary hover:underline" href="#account/payments">返回支付记录</a>
            </div>
        )
    }
    if (error) {
        return (
            <div role="alert" className="flex items-center justify-between gap-2 px-2 py-2">
                <span className="text-muted-foreground">支付记录暂时无法读取，请稍后重试。当前套餐和托管状态仍以云服务页为准。</span>
                <Button size="xs" variant="outline" onClick={() => setRevision(n => n + 1)}>重试</Button>
            </div>
        )
    }
    if (!record) return <EmptyHint>正在读取支付记录…</EmptyHint>

    const fields: Array<{ label: string; value: string; copy?: boolean }> = [
        { label: '订单号', value: record.orderId, copy: true },
        { label: '商品', value: record.product },
        { label: '金额', value: record.amount },
        { label: '状态', value: record.statusLabel },
        { label: '支付方式', value: record.paymentMethod },
        { label: '下单时间', value: record.createdAtLabel ?? '—' },
    ]
    if (record.status === 'paid') fields.push({ label: '支付时间', value: record.paidAtLabel ?? '—' })
    if (record.status === 'paid' && record.providerRef) {
        fields.push({ label: '支付流水号', value: record.providerRef, copy: true })
    }

    return (
        <div>
            <div className="mb-3 flex items-center justify-between gap-3">
                <a className="shrink-0 text-sm text-primary hover:underline" href="#account/payments">返回支付记录</a>
                <div className="flex min-w-0 items-center justify-end gap-2">
                    <h4 className="truncate text-sm font-semibold">{record.product}</h4>
                    <Badge variant={statusVariant(record.status)}>{record.statusLabel}</Badge>
                    <span className="tabular shrink-0">{record.amount}</span>
                </div>
            </div>
            <dl aria-label="支付记录详情">
                {fields.map((field, index) => (
                    <div key={field.label}>
                        {index > 0 && <div aria-hidden="true" className="h-px bg-border/60" />}
                        <div className="data-row list-row detail-field-row">
                            <dt className="text-muted-foreground shrink-0">{field.label}</dt>
                            <dd className="ml-auto flex min-w-0 items-center gap-2">
                                <span className="min-w-0 break-all text-right">{field.value}</span>
                                {field.copy && <CopyOrderId orderId={field.value} />}
                            </dd>
                        </div>
                    </div>
                ))}
            </dl>
            {record.hostingResult && <p className="settings-help mt-3">{record.hostingResult}</p>}
            {record.previewNote && <p className="settings-help mt-1">{record.previewNote}</p>}
            {record.status === 'expired' && (
                <p className="settings-help mt-3">该单已过期，不能再支付。如需开通或续费，请回云服务重新下单。</p>
            )}
            {record.status === 'pending' && record.payUrl && (
                <div className="mt-3">
                    <Button onClick={() => window.open(record.payUrl, '_blank', 'noopener,noreferrer')}>继续支付</Button>
                </div>
            )}
            {record.status === 'pending' && !record.payUrl && (
                <p className="settings-help mt-3">请回到支付页完成这一单。如已关闭支付页，可稍后刷新本页再试。</p>
            )}
        </div>
    )
}

function CopyOrderId({ orderId }: { orderId: string }) {
    return (
        <Button
            size="xs"
            variant="ghost"
            className="shrink-0"
            onClick={async event => {
                event.preventDefault()
                event.stopPropagation()
                try {
                    await navigator.clipboard.writeText(orderId)
                    toast.ok('已复制')
                } catch {
                    toast.err('请选中后手动复制')
                }
            }}
        >
            复制
        </Button>
    )
}

function statusVariant(status: PaymentRecordView['status']) {
    if (status === 'paid') return 'success' as const
    if (status === 'pending') return 'warning' as const
    return 'muted' as const
}

function listTime(label: string | null) {
    return label ? label.slice(0, 16) : '—'
}
