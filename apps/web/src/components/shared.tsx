/** 管理台共享 UI 适配层（shadcn/ui 之上）与格式化工具 */
import { useEffect, useState, type ReactNode } from 'react'
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty'
import { apiCall, type AdminConfig } from '@/lib/api'
import { peekCachedSiteIcon, rememberSiteIcon, resolveSiteIcon } from '@/lib/favicon'
import { cn } from '@/lib/utils'

// ---------- 按钮 ----------

export function Btn({
    children,
    onClick,
    primary,
    danger,
    disabled,
    title,
    className,
    size = 'sm',
}: {
    children: ReactNode
    onClick?: () => void
    primary?: boolean
    danger?: boolean
    disabled?: boolean
    title?: string
    className?: string
    size?: 'xs' | 'sm'
}) {
    const variant = danger ? 'destructive' : primary ? 'default' : 'outline'
    return (
        <Button variant={variant} size={size} onClick={onClick} disabled={disabled} title={title} className={className}>
            {children}
        </Button>
    )
}

/** 管理列表统一页码分页：首尾直达 + 当前页窗口。 */
export function NumberedPagination({
    page,
    total,
    pageSize,
    onPageChange,
    disabled = false,
    label = '列表分页',
    className,
}: {
    page: number
    total: number
    pageSize: number
    onPageChange: (page: number) => void
    disabled?: boolean
    label?: string
    /** 与所在列表行盒同缩进时传入（如 mx-1）——分页边缘跟着列表内缩，避免比列表更宽 */
    className?: string
}) {
    const pages = Math.max(1, Math.ceil(total / pageSize))
    const current = Math.max(1, Math.min(page, pages))
    const numbers = Array.from(new Set([1, pages, ...Array.from({ length: 5 }, (_, i) => current + i - 2)]))
        .filter(n => n >= 1 && n <= pages)
        .sort((a, b) => a - b)
    return (
            <nav aria-label={label} className={cn('mt-4 flex flex-col items-stretch gap-3 sm:flex-row sm:items-center sm:justify-between', className)}>
            <span className="text-muted-foreground text-xs" aria-live="polite">
                共 {total} 条 · 第 {current} / {pages} 页 · 每页 {pageSize} 条
            </span>
            <div className="flex flex-wrap items-center gap-1 sm:justify-end">
                <Button
                    variant="outline"
                    size="xs"
                    disabled={disabled || current <= 1}
                    onClick={() => onPageChange(current - 1)}
                >
                    上一页
                </Button>
                {numbers.map((n, index) => (
                    <span key={n} className="contents">
                        {index > 0 && n - numbers[index - 1]! > 1 && (
                            <span aria-hidden="true" className="text-muted-foreground px-1">
                                …
                            </span>
                        )}
                        <Button
                            variant={n === current ? 'default' : 'ghost'}
                            size="xs"
                            aria-label={`第 ${n} 页`}
                            aria-current={n === current ? 'page' : undefined}
                            disabled={disabled}
                            onClick={() => onPageChange(n)}
                        >
                            {n}
                        </Button>
                    </span>
                ))}
                <Button
                    variant="outline"
                    size="xs"
                    disabled={disabled || current >= pages}
                    onClick={() => onPageChange(current + 1)}
                >
                    下一页
                </Button>
            </div>
        </nav>
    )
}

// ---------- 分节（首页同款：小标题 + 内容，无边框无卡片） ----------

export function PageHeader({
    title,
    sub,
    right,
    icon,
}: {
    title: string
    sub?: ReactNode
    right?: ReactNode
    icon?: ReactNode
}) {
    return (
        <div className="mb-5">
            {/* 标题行 min-h-8，与书签/资料库页头按钮同高；副标题单独一行，避免长说明把按钮挤下去 */}
            <div className="flex min-h-8 flex-wrap items-center justify-between gap-3">
                {/* 页签标题统一口径（D66）：与导航站一致 = 图标（页签同款）+ text-lg；副标题 text-[13px] */}
                <h2 className="flex min-w-0 items-center gap-2 text-lg font-bold tracking-tight">
                    {icon}
                    {title}
                </h2>
                {/* ml-auto：窄栏放不下换行时，动作区仍贴右（justify-between 对折行次行无效） */}
                {right && <div className="ml-auto flex flex-wrap items-center gap-2">{right}</div>}
            </div>
            {sub && <p className="text-muted-foreground mt-1 text-[13px]">{sub}</p>}
        </div>
    )
}

// ---------- 问候（个人产品的首页不是「仪表盘」，是一句早安） ----------

export function greeting(): string {
    const hh = new Date().getHours()
    if (hh < 5) return '夜深了'
    if (hh < 12) return '早上好'
    if (hh < 18) return '下午好'
    return '晚上好'
}

export function todayLabel(): string {
    return new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })
}

// ---------- 数字卡（全部可钻取，不是死数字——用户已反馈的需求） ----------

// ---------- 反馈条（行内 busy 提示；完成/失败用 toast） ----------

// ---------- Toast（全局右下角，替代散落各页的行内结果条） ----------

type ToastKind = 'ok' | 'err' | 'info'
interface ToastItem {
    id: number
    kind: ToastKind
    text: string
}

let toastItems: ToastItem[] = []
let toastListeners: Array<(items: ToastItem[]) => void> = []
let toastSeq = 1

function pushToast(kind: ToastKind, text: string) {
    const item: ToastItem = { id: toastSeq++, kind, text }
    toastItems = [...toastItems, item]
    toastListeners.forEach(l => l(toastItems))
    window.setTimeout(() => {
        toastItems = toastItems.filter(x => x.id !== item.id)
        toastListeners.forEach(l => l(toastItems))
    }, 3800)
}

export const toast = {
    ok: (text: string) => pushToast('ok', text),
    err: (text: string) => pushToast('err', text),
    info: (text: string) => pushToast('info', text),
}

// ---------- 整理通知方式（D28 三档：toast 轻提示（默认）/ card 通知卡 / silent 静默仅版本记录） ----------
// 管理台侧偏好存服务端 prefs；boot 时同步进内存缓存，整理成功提示统一走 tidyNotify（静默档不弹）。

// D107 砍档：card 通知卡从未实现（选了等同 toast），通知方式只有 toast / silent 两档
export type NotifyStyle = 'toast' | 'silent'

let notifyStyleCache: NotifyStyle = 'toast'

/** 更新内存中的通知方式（设置页保存后同步调用） */
export function setNotifyStyle(style: NotifyStyle): void {
    notifyStyleCache = style
}

/** boot 时从服务端拉取通知方式进缓存（失败保持默认，不打扰主流程） */
export async function syncNotifyStyle(cfg: AdminConfig): Promise<void> {
    try {
        const r = await apiCall<{ notifyStyle?: NotifyStyle }>(cfg, '/settings/prefs')
        notifyStyleCache = r.notifyStyle ?? 'toast'
    } catch {
        // 未连接/mock 下保持默认
    }
}

/**
 * 整理结果通知（D28）：成功提示按档位过滤（silent 不打扰，版本历史仍是记录）；
 * 失败提示永远展示——错误不属于「通知方式」可静默的范围。
 */
export const tidyNotify = {
    ok: (text: string) => {
        if (notifyStyleCache !== 'silent') toast.ok(text)
    },
    err: (text: string) => toast.err(text),
}

export function Toaster() {
    const [items, setItems] = useState<ToastItem[]>(toastItems)
    useEffect(() => {
        toastListeners.push(setItems)
        return () => {
            toastListeners = toastListeners.filter(l => l !== setItems)
        }
    }, [])
    if (items.length === 0) return null
    return (
        <div className="pointer-events-none fixed right-4 bottom-4 z-[100] flex w-80 flex-col gap-2">
            {items.map(t => (
                <div
                    key={t.id}
                    className="bg-popover pointer-events-auto flex items-start gap-2 rounded-xl border p-3 text-sm shadow-lg animate-in slide-in-from-bottom-2 fade-in"
                >
                    {t.kind === 'ok' ? (
                        <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-500" />
                    ) : t.kind === 'err' ? (
                        <AlertCircle className="mt-0.5 size-4 shrink-0 text-red-500" />
                    ) : (
                        <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" />
                    )}
                    <span className="min-w-0 flex-1 leading-relaxed">{t.text}</span>
                </div>
            ))}
        </div>
    )
}

// ---------- 书签状态（轻量：圆点 + 文字，替代重底色徽章） ----------

const STATUS_META: Record<string, { label: string; dot: string; text: string }> = {
    dead: { label: '失效', dot: 'bg-red-500', text: 'text-red-600 dark:text-red-400' },
    normal: { label: '正常', dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
    archived: { label: '已归档', dot: 'bg-zinc-400', text: 'text-muted-foreground' },
}

export function StatusBadge({ status }: { status: string }) {
    const meta = STATUS_META[status]
    if (!meta) return <Badge variant="outline">{status}</Badge>
    return (
        <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-xs', meta.text)}>
            <span className={cn('size-1.5 shrink-0 rounded-full', meta.dot)} />
            {meta.label}
        </span>
    )
}

// ---------- 站点图标（favicon 优先，失败回退中性字母块） ----------

export function LetterAvatar({ title, url, size = 'md' }: { title: string; url?: string; size?: 'sm' | 'md' | 'lg' }) {
    const letter = (title.trim()[0] ?? '?').toUpperCase()
    const cls = {
        sm: 'size-7 text-[10px] rounded-md',
        md: 'size-8 text-xs rounded-lg',
        lg: 'size-9 text-sm rounded-lg',
    }[size]
    return (
        <span
            className={cn('bg-muted text-muted-foreground flex shrink-0 items-center justify-center font-bold', cls)}
            aria-hidden
        >
            {letter}
        </span>
    )
}

/**
 * 站点图标：入库 favicon_url → 本机 host 缓存 → /api/favicon 异步回填。
 * 首帧尽量同步出图（peek/列表字段），避免翻页刷新先字母块再跳图标。
 */
export function SiteIcon({
    title,
    url,
    faviconUrl,
    size = 'md',
}: {
    title: string
    url?: string
    /** 书签行已入库的图标（data URL）；缺省时按 url 异步回填 */
    faviconUrl?: string | null
    size?: 'sm' | 'md' | 'lg'
}) {
    const stored = faviconUrl && /^data:image\//i.test(faviconUrl) ? faviconUrl : null
    const [resolved, setResolved] = useState<string | null>(
        () => stored || peekCachedSiteIcon(url) || null,
    )
    const [broken, setBroken] = useState(false)
    const cls = { sm: 'size-7 rounded-md', md: 'size-8 rounded-lg', lg: 'size-9 rounded-lg' }[size]
    useEffect(() => {
        setBroken(false)
        if (stored) {
            rememberSiteIcon(url, stored)
            setResolved(stored)
            return
        }
        if (!url) {
            setResolved(null)
            return
        }
        const cached = peekCachedSiteIcon(url)
        if (cached) setResolved(cached)
        let alive = true
        void resolveSiteIcon(url).then(v => {
            if (!alive) return
            if (v) setResolved(v)
            else if (!cached) setResolved(null)
        })
        return () => {
            alive = false
        }
    }, [url, stored])
    const src = stored || resolved || ''
    if (!src || broken) return <LetterAvatar title={title} url={url} size={size} />
    return (
        <span
            className={cn(
                'bg-card flex shrink-0 items-center justify-center overflow-hidden border border-border/60',
                cls,
            )}
            aria-hidden
        >
            <img
                src={src}
                alt=""
                className="size-[80%] object-contain"
                decoding="async"
                onError={() => setBroken(true)}
            />
        </span>
    )
}

// ---------- 空态 / 骨架 ----------

/** 区块内行级空态：设置页卡片等无图标场景，与 EmptyState 的说明文字同一字号 */
export function EmptyHint({ children }: { children: ReactNode }) {
    return <p className="text-muted-foreground py-8 text-center text-xs">{children}</p>
}

/** 页面容器：居中窄栏，随页面自然滚动（无内部滚动条） */
export function PageScroll({ children, className }: { children: ReactNode; className?: string }) {
    return <div className={cn('mx-auto w-full max-w-[920px] px-5 pt-7 pb-16', className)}>{children}</div>
}

export function EmptyState({
    icon,
    title,
    hint,
    action,
}: {
    icon?: ReactNode
    title: ReactNode
    hint?: ReactNode
    action?: ReactNode
}) {
    return (
        <Empty className="border-0 py-14">
            <EmptyHeader>
                {icon && <EmptyMedia variant="icon" className="bg-primary/10 text-primary">{icon}</EmptyMedia>}
                <EmptyTitle className="text-sm">{title}</EmptyTitle>
                {hint && <EmptyDescription>{hint}</EmptyDescription>}
            </EmptyHeader>
            {action && <EmptyContent>{action}</EmptyContent>}
        </Empty>
    )
}

export function Skeleton({ className }: { className?: string }) {
    return <div className={cn('animate-pulse rounded-lg bg-muted', className)} />
}

// ---------- 开关（功能模块等布尔设置用） ----------

export function Switch({
    checked,
    onChange,
    label,
    disabled,
}: {
    checked: boolean
    onChange: (v: boolean) => void
    label?: string
    disabled?: boolean
}) {
    return (
        <button
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            disabled={disabled}
            onClick={() => onChange(!checked)}
            className={cn(
                'relative h-6 w-10 shrink-0 rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                checked ? 'bg-primary' : 'bg-muted',
            )}
        >
            <span
                className={cn(
                    'absolute top-1 size-4 rounded-full bg-card shadow-xs transition-all',
                    checked ? 'left-[22px]' : 'left-1',
                )}
            />
        </button>
    )
}

export function RowsSkeleton({ rows = 5 }: { rows?: number }) {
    // 复刻书签行结构：mx-1+px-3 与行内容左缘对齐，右侧预留时长列
    return (
        <div className="space-y-1 p-1">
            {Array.from({ length: rows }).map((_, i) => (
                <div key={i} className="mx-1 flex items-center gap-3 rounded-xl px-3 py-2.5">
                    <Skeleton className="size-4 shrink-0 rounded-[5px]" />
                    <Skeleton className="size-8 shrink-0 rounded-lg" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                        <Skeleton className="h-3.5 w-2/5" />
                        <Skeleton className="h-2.5 w-1/4" />
                    </div>
                    <Skeleton className="h-3 w-16 shrink-0" />
                </div>
            ))}
        </div>
    )
}

// ---------- 格式化 ----------

export function hostOf(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return url
    }
}

export function fmtDate(iso: string | null | undefined): string {
    if (!iso) return '—'
    return iso.slice(0, 10)
}

/** 入库时长：今天 / N 天 / N 周 / N 个月 / N 年（列表与详情展示、后续入库新旧分析共用） */
export function libraryAge(iso: string | null | undefined): string {
    if (!iso) return '—'
    const t = Date.parse(iso)
    if (Number.isNaN(t)) return '—'
    const days = Math.max(0, Math.floor((Date.now() - t) / 86_400_000))
    if (days === 0) return '今天'
    if (days < 7) return `${days} 天`
    if (days < 30) return `${Math.floor(days / 7)} 周`
    if (days < 365) return `${Math.floor(days / 30)} 个月`
    const years = (days / 365).toFixed(1).replace(/\.0$/, '')
    return `${years} 年`
}

/** 本地日历日期差（天）：都取当天零点比较——跨午夜 / 月末 / 跨年都以日历差计，与时长无关 */
export function calendarDayDiff(from: Date, to: Date): number {
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
    return Math.round((startOfDay(to) - startOfDay(from)) / 86_400_000)
}

/**
 * 相对时间（管理台唯一实现，各页复用——资料页此前的本地副本把毫秒/分钟换算写错，
 * 1–24 小时全部显示「0 天前」）。规则（R6 复审口径）：**同一自然日**保留分钟 / 小时精度
 * （刚刚 / N 分钟前 / N 小时前）；**跨自然日**按本地日历日期显示「昨天」（差 1 天）、
 * 「N 天前」（2–29 天）、绝对日期（≥30 天）——跨午夜 / 月末 / 跨年都以日历差计，
 * 与经过时长无关（昨晚 23:00 的条目今天看是「昨天」而不是「16 小时前」）。
 * 未来时间与无效值安全降级：未来按「刚刚」，解析失败原样展示，空值「—」。
 */
export function timeAgo(iso: string | null | undefined): string {
    if (!iso) return '—'
    const t = Date.parse(iso)
    if (Number.isNaN(t)) return iso
    const days = calendarDayDiff(new Date(t), new Date())
    if (days <= 0) {
        // 同一自然日（含未来）：保留分钟 / 小时精度
        const m = Math.floor((Date.now() - t) / 60_000)
        if (m < 1) return '刚刚'
        if (m < 60) return `${m} 分钟前`
        return `${Math.floor(m / 60)} 小时前`
    }
    if (days === 1) return '昨天'
    if (days < 30) return `${days} 天前`
    return iso.slice(0, 10)
}

/** ISO 周数（体检报告「第 N 周」用） */
/** 触发浏览器下载 blob */
export function downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    a.click()
    URL.revokeObjectURL(url)
}
