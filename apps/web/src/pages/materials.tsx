/**
 * 资料库（D61/D64/D65/D66 简化）：收藏内容三级识别的实体面。
 * 形态定位（D64 用户拍板）：资料管理的最终价值是「经 MCP 供 AI 工具调用」，人逛页面是次要
 * 场景——不做阅读效果，行式列表即可。
 * 左侧面板（D65/D66）：资料库自有 AI 分类树（两级路径，随摘要同一次 LLM 调用产出，涓流回灌
 * 存量）——**不用书签目录**（书签分类服务于浏览器心智，资料分类按内容语义），呈现方式参考
 * 书签库左树（层级缩进 + 计数 + 点选筛选）。
 * D66 简化：分类与标签双维度并存仍嫌复杂——**UI 只保留分类**；标签退回数据层（仍生成、
 * 仍进 MCP/导出，供 AI 检索），不再作为人的浏览维度。
 * 行 = 标题 + 已存全文徽章 + 分类徽章 + 查看入口；打开原页 / 重提 / 恢复 / 移出在当前行、悬停或键盘焦点时出现。
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    Camera,
    ChevronRight,
    Library,
    ArchiveX,
    ArrowUpRight,
    Clapperboard,
    Eye,
    FileText,
    FolderDown,
    Image as ImageIcon,
    LibraryBig,
    Loader2,
    RefreshCw,
    RotateCcw,
    Search,
    Trash2,
} from 'lucide-react'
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
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { EmptyState, NumberedPagination, PageScroll, PageHeader, timeAgo, toast } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { useLiveRefresh } from '@/lib/live-refresh'
import {usePrivateVisible} from '@/lib/use-private-visible'
import { fetchers, type MaterialDetail, type MaterialCounts, type MaterialDismissedItem, type MaterialFacets, type MaterialRow } from '@/lib/api'
import { CategoryIcon } from '@/components/category-icon'
import { cn } from '@/lib/utils'

type KindFilter = '' | 'article' | 'video' | 'image'
type MaterialAction = 'export' | 'dismiss' | 'restore' | 'recapture'
const PAGE_SIZE = 20
/** D162 已移出弹窗内分页：规范默认每页 10 条。 */
const DISMISSED_PAGE_SIZE = 10

const KIND_META: Record<MaterialRow['type'], { label: string; icon: typeof FileText }> = {
    article: { label: '文章', icon: FileText },
    video: { label: '视频', icon: Clapperboard },
    image: { label: '图片', icon: ImageIcon },
}

// 相对时间统一复用 shared timeAgo（本地副本曾把毫秒/分钟换算写错，1–24 小时恒显「0 天前」）

const hostOf = (url: string): string => {
    try {
        return new URL(url).hostname.replace(/^www\./, '')
    } catch {
        return ''
    }
}

export function Materials() {
    const { cfg, modules } = useShell()
    // D92 深链：整理结果里的「查看资料分类」跳 #materials?category=一级/二级，进入即选中该分类
    const deepCategory = useRoute().params.get('category')
    // D175：统一检索直达资料（不依赖当前列表页）
    const deepMaterialId = useRoute().params.get('id')
    const [items, setItems] = useState<MaterialRow[]>([])
    const [counts, setCounts] = useState<MaterialCounts>({ total: 0, article: 0, video: 0, image: 0 })
    const [facets, setFacets] = useState<MaterialFacets | null>(null)
    const [filter, setFilter] = useState<KindFilter>('')
    const [q, setQ] = useState('')
    const [catFilter, setCatFilter] = useState<string | null>(deepCategory)
    const [expandedCategory, setExpandedCategory] = useState<string | null>(null)
    const [mobileCategoriesOpen, setMobileCategoriesOpen] = useState(false)
    const [uncategorized, setUncategorized] = useState(false)
    const [page, setPage] = useState(1)
    const [total, setTotal] = useState(0)
    const [loading, setLoading] = useState(true)
    const [refreshing, setRefreshing] = useState(false)
    const [loadError, setLoadError] = useState<string | null>(null)
    // D136：已移出资料恢复入口（dismissed 此前不可逆，失败文案却称「可在资料页恢复」）。
    // D162 起入口收进工具栏弹窗、且只在有已移出条目时出现（D59）——计数须挂载即取。
    const [dismissed, setDismissed] = useState<MaterialDismissedItem[] | null>(null)
    const [dismissedOpen, setDismissedOpen] = useState(false)
    const [dismissedPage, setDismissedPage] = useState(1)
    const [reinstating, setReinstating] = useState<string | null>(null)
    const [action, setAction] = useState<{ id: string; kind: MaterialAction } | null>(null)
    const actionInFlight = useRef(false)
    // D158/D160 知识库导出（产品插件 kbexport；关闭时入口不渲染，数据与路由不受影响）
    const [kbOpen, setKbOpen] = useState(false)
    const [kbScope, setKbScope] = useState<'filtered' | 'all'>('filtered')
    const [kbBusy, setKbBusy] = useState(false)
    useEffect(() => {
        setExpandedCategory(deepCategory?.includes('/') ? deepCategory.split('/')[0]! : null)
        setCatFilter(deepCategory)
        setUncategorized(false)
        setPage(1)
    }, [deepCategory])

    const privateVisible = usePrivateVisible()
    const detailScope = useMemo(() => ({ cfg, deepMaterialId, privateVisible }), [cfg, deepMaterialId, privateVisible])
    const [reading, setReading] = useState<{ scope: typeof detailScope; detail: MaterialDetail } | null>(null)
    const detail = reading?.scope === detailScope ? reading.detail : null
    useEffect(() => {
        setReading(null)
        if (!deepMaterialId) return
        let cancelled = false
        void fetchers
            .materialDetail(cfg, deepMaterialId)
            .then(row => {
                if (cancelled) return
                if (!privateVisible && row.is_private) throw Error()
                setReading({ scope: detailScope, detail: row })
            })
            .catch(() => {
                if (!cancelled) toast.err('资料不存在或无权查看，请重新搜索')
            })
        return () => {
            cancelled = true
        }
    }, [detailScope, cfg, deepMaterialId, privateVisible])
    const view = useMemo(
        () => ({ cfg, filter, q, catFilter, uncategorized, page }),
        [cfg, filter, q, catFilter, uncategorized, page],
    )
    const request = useRef<{ view: typeof view; controller: AbortController; promise: Promise<void> } | null>(null)

    const load = useCallback(
        (silent = false): Promise<void> => {
            // 同一视图共享在途请求；切筛选/翻页取消旧请求，迟到响应无权覆盖新页。
            if (request.current?.view === view && !request.current.controller.signal.aborted)
                return request.current.promise
            request.current?.controller.abort()
            const controller = new AbortController()
            if (!silent) {
                setLoading(true)
                setItems([])
            }
            setRefreshing(true)
            const promise = fetchers
                .materials(
                    view.cfg,
                    {
                        type: view.filter || undefined,
                        q: view.q || undefined,
                        category: view.catFilter || undefined,
                        uncategorized: view.uncategorized,
                        limit: PAGE_SIZE,
                        offset: (view.page - 1) * PAGE_SIZE,
                    },
                    controller.signal,
                )
                .then(r => {
                    if (controller.signal.aborted) return
                    setCounts(r.counts)
                    setTotal(r.total)
                    setLoadError(null)
                    const lastPage = Math.max(1, Math.ceil(r.total / PAGE_SIZE))
                    if (view.page > lastPage) {
                        setPage(lastPage) // 移出/外部删除使末页失效时，重新查询最近的合法页。
                        return
                    }
                    setItems(r.items)
                })
                .catch((err: unknown) => {
                    if (controller.signal.aborted) return
                    setLoadError(err instanceof Error ? err.message : '请稍后重试')
                    throw err
                })
                .finally(() => {
                    if (request.current?.controller !== controller) return
                    request.current = null
                    setLoading(false)
                    setRefreshing(false)
                })
            request.current = { view, controller, promise }
            return promise
        },
        [view],
    )

    useEffect(() => {
        void load().catch(() => {
            /* loadError 已展示，保留失败而不是伪装空列表。 */
        })
        return () => request.current?.controller.abort()
    }, [load])

    // 分面统计始终为全库计数，移出与外部变更后刷新。
    const loadFacets = useCallback(
        () =>
            fetchers
                .materialFacets(cfg)
                .then(setFacets)
                .catch(() => setFacets(null)),
        [cfg],
    )
    useEffect(() => {
        void loadFacets()
    }, [loadFacets])

    // D136：已移出清单（D162 起挂载即取，供工具栏入口计数；移出/恢复后刷新）
    const loadDismissed = useCallback(
        () =>
            fetchers
                .materialsDismissed(cfg)
                .then(r => setDismissed(r.items))
                .catch(err => {
                    setDismissed([])
                    toast.err(`已移出清单加载失败：${err instanceof Error ? err.message : String(err)}`)
                }),
        [cfg],
    )
    useEffect(() => {
        void loadDismissed()
    }, [loadDismissed])
    const reinstate = async (id: string) => {
        setReinstating(id)
        try {
            await fetchers.materialReinstate(cfg, id)
            toast.ok('已恢复入资料库')
            const remaining = (dismissed?.length ?? 1) - 1
            setDismissed(prev => prev?.filter(x => x.id !== id) ?? prev)
            // 增删后校准弹窗内合法页码；清空即收起（工具栏入口随之消失）。
            setDismissedPage(p => Math.min(p, Math.max(1, Math.ceil(remaining / DISMISSED_PAGE_SIZE))))
            if (remaining === 0) setDismissedOpen(false)
            void load(true)
            void loadFacets()
        } catch (err) {
            toast.err(`恢复失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
            setReinstating(null)
        }
    }

    const busy = loading || refreshing || action !== null
    // 复用 D82 在途/阻塞补轮：门铃不与分页、恢复、移出并发抢写列表。
    const liveRefresh = useLiveRefresh({
        refresh: async () => {
            await Promise.all([load(true), loadFacets()])
        },
        blocked: busy,
    })

    // 分类树：category 路径（"一级/二级"）→ 两层结构，一级计数 = 子树聚合
    const catTree = useMemo(() => {
        const tops = new Map<string, { name: string; count: number; subs: Array<{ name: string; count: number }> }>()
        for (const { category, count } of facets?.categories ?? []) {
            const parts = category.split('/')
            const top = parts[0] ?? '未分类'
            const sub = parts[1]
            const t = tops.get(top) ?? { name: top, count: 0, subs: [] as Array<{ name: string; count: number }> }
            t.count += count
            if (sub) t.subs.push({ name: sub, count })
            tops.set(top, t)
        }
        return [...tops.values()].sort((a, b) => b.count - a.count)
    }, [facets])
    const categorized = (facets?.categories ?? []).reduce((s, c) => s + c.count, 0)
    const uncategorizedCount = Math.max(0, counts.total - categorized)

    const downloadBlob = (blob: Blob, name: string) => {
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = name
        a.click()
        URL.revokeObjectURL(a.href)
    }

    // D162 补记：弹窗被拦截时把签名查看链接复制到剪贴板——用户粘贴到地址栏即可打开。
    // clipboard API 需安全上下文（局域网 IP 访问不可用），退化 execCommand，再退化 prompt 手动复制。
    const copyText = async (text: string): Promise<boolean> => {
        try {
            await navigator.clipboard.writeText(text)
            return true
        } catch {
            try {
                const ta = document.createElement('textarea')
                ta.value = text
                ta.style.position = 'fixed'
                ta.style.opacity = '0'
                document.body.appendChild(ta)
                ta.select()
                const ok = document.execCommand('copy')
                ta.remove()
                return ok
            } catch {
                return false
            }
        }
    }

    const openMaterialView = async (it: MaterialRow) => {
        const win = window.open('', '_blank')
        try {
            const { url } = await fetchers.materialViewLink(cfg, it.id)
            const full = new URL(url, cfg.serverUrl || location.origin).toString()
            if (!win) {
                const copied = await copyText(full)
                if (copied) {
                    toast.ok('浏览器拦截了查看页签——查看链接已复制到剪贴板，粘贴到地址栏即可打开')
                } else {
                    try {
                        window.prompt('浏览器拦截了查看页签，且剪贴板不可用——请手动复制查看链接：', full)
                    } catch {
                        toast.err('浏览器拦截了查看页签且剪贴板不可用——请允许本站弹出窗口后重试')
                    }
                }
                return
            }
            win.location.href = full
            toast.ok('查看文档已在新页签打开：可下载 .md 或打印存为 PDF')
        } catch (err) {
            win?.close()
            toast.err(`查看失败：${err instanceof Error ? err.message : String(err)}`)
        }
    }

    const runAction = async (it: MaterialRow, kind: MaterialAction) => {
        // ref 覆盖 React 提交前的同帧连击；行内操作与翻页共用 busy 禁用态。
        if (busy || actionInFlight.current) return
        actionInFlight.current = true
        setAction({ id: it.id, kind })
        try {
            if (kind === 'export') {
                await openMaterialView(it)
                return
            }
            if (kind === 'restore') {
                await fetchers.materialRestore(cfg, it.id)
                // 服务端已确认恢复；即使随后刷新失败，也不能继续展示「恢复」旧操作。
                setItems(rows => rows.map(row => (row.id === it.id ? { ...row, materialized: 0 } : row)))
                toast.ok('已恢复为书签，资料仍保留；浏览器收藏夹将在同步后出现')
            } else if (kind === 'recapture') {
                // D168：服务端重抓正文并作废旧提纯版；下一面查看自动重提纯（等待页）。
                const { textLength } = await fetchers.materialRecapture(cfg, it.id)
                setItems(rows =>
                    rows.map(row => (row.id === it.id ? { ...row, l2_len: Math.max(row.l2_len, textLength) } : row)),
                )
                toast.ok(`已重新提取正文（${textLength.toLocaleString()} 字）——查看时将自动重新 AI 提纯`)
            } else {
                await fetchers.materialDismiss(cfg, it.id)
                // D100：已转资料（隐藏态）的条目一步移出——资料软删 + 书签同事务回原目录
                toast.ok(
                    it.materialized === 1
                        ? '已移出资料库，书签已回原目录（右上角「已移出」可恢复）'
                        : '已移出资料库，书签仍保留（右上角「已移出」可恢复）',
                )
            }
            // 刷新失败独立可见，不把已确认的写入误报为失败；load 内校准合法页码。
            await load(true).catch(() => {
                /* loadError 提供重试入口。 */
            })
            if (kind === 'dismiss') {
                await loadFacets()
                if (dismissed !== null) void loadDismissed()
            }
        } catch (err) {
            const message =
                kind === 'restore'
                    ? '恢复失败'
                    : kind === 'dismiss'
                      ? '移出失败'
                      : kind === 'recapture'
                        ? '重新提取失败'
                        : '导出失败'
            toast.err(`${message}${err instanceof Error ? `：${err.message}` : ''}`)
        } finally {
            actionInFlight.current = false
            setAction(null)
        }
    }

    const filtersActive = filter !== '' || q !== '' || catFilter !== null || uncategorized
    const headerScope = q.trim()
        ? `「${q.trim()}」的搜索结果`
        : uncategorized
          ? '未分类'
          : catFilter
            ? catFilter.split('/').join(' / ')
            : '全部资料'
    const headerKind = filter ? ` · ${KIND_META[filter].label}` : ''
    const headerCount = loading && items.length === 0 && loadError === null ? '…' : `${total} 条`
    const headerSub = `${headerScope}${headerKind} · ${headerCount}`

    // D158/D160 知识库导出：范围 = 当前筛选（与列表同一筛选参数）/全部；唯一形态 = Markdown
    // 压缩包直下（在线查看收口在行内「查看 Markdown」，D160 用户拍板批量不留预览）。
    // 空结果由服务端 400 nothing_to_export 兜底（ApiError.message = hint）。
    const kbFilterParams = () => {
        const scoped = kbScope === 'filtered'
        return {
            type: scoped ? filter || undefined : undefined,
            q: scoped ? q || undefined : undefined,
            category: scoped ? catFilter || undefined : undefined,
            uncategorized: scoped ? uncategorized : false,
        }
    }

    const runKbExport = async () => {
        if (kbBusy) return
        setKbBusy(true)
        try {
            const blob = await fetchers.materialKbExport(cfg, kbFilterParams())
            const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '')
            downloadBlob(blob, `materials-kb-${ymd}.zip`)
            toast.ok('知识库压缩包已开始下载')
            setKbOpen(false)
        } catch (err) {
            toast.err(`导出失败：${err instanceof Error ? err.message : String(err)}`)
        } finally {
            setKbBusy(false)
        }
    }

    return (
        <PageScroll>
            <PageHeader
                icon={<LibraryBig className="size-4" />}
                title="资料库"
                sub={headerSub}
                right={
                    <>
                        {/* D162：已移出资料入口——只在有已移出条目时出现（D59），低频恢复收进弹窗；
                            不再常驻列表底部（原折叠行在每种筛选态都占一席之地，用户反馈碍事） */}
                        {dismissed !== null && dismissed.length > 0 && (
                            <Button
                                variant="outline"
                                size="sm"
                                className="shrink-0"
                                onClick={() => setDismissedOpen(true)}
                            >
                                <ArchiveX className="size-3.5" />
                                已移出（{dismissed.length}）
                            </Button>
                        )}
                        {/* D158 知识库导出入口（产品插件 kbexport 门控；关闭只藏入口，数据不删）；
                            D162 与书签页统一：动作按钮住页头右侧 */}
                        {modules.kbexport && (
                            <Button variant="outline" size="sm" className="shrink-0" onClick={() => setKbOpen(true)}>
                                <FolderDown className="size-3.5" />
                                导出知识库
                            </Button>
                        )}
                    </>
                }
            />

            {/* 与书签页同构：页头下先是搜索 + 筛选工具栏，再进入左菜单 / 右列表 */}
            <div className="content-well">
            <div className="mb-4 flex flex-wrap items-center justify-end gap-2.5">
                <div className="relative w-full md:mr-auto md:w-56">
                    <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2" />
                    <Input
                        value={q}
                        onChange={e => {
                            setQ(e.target.value)
                            setPage(1)
                        }}
                        aria-label="搜索资料标题、标签、摘要与全文"
                        placeholder="搜索资料或标签…"
                        className="w-full rounded-full pl-8"
                    />
                </div>
                <div className="flex min-h-9 flex-wrap items-center justify-end gap-1.5">
                    {[
                        { key: '' as KindFilter, label: '全部', n: counts.total },
                        { key: 'article' as KindFilter, label: '文章', n: counts.article },
                        { key: 'video' as KindFilter, label: '视频', n: counts.video },
                        { key: 'image' as KindFilter, label: '图片', n: counts.image },
                    ].map(f => (
                        <button
                            key={f.key || 'all'}
                            onClick={() => {
                                setFilter(f.key)
                                setPage(1)
                            }}
                            aria-pressed={filter === f.key}
                            className={cn(
                                'rounded-full px-3 py-1 text-xs transition-colors',
                                filter === f.key
                                    ? 'bg-primary font-medium text-primary-foreground'
                                    : 'bg-muted text-muted-foreground hover:text-foreground',
                            )}
                        >
                            {f.label}
                            <span className="tabular ml-1 opacity-70">{f.n}</span>
                        </button>
                    ))}
                </div>
            </div>

            <button
                className="mb-2 flex items-center gap-2 self-start rounded-lg px-2 py-1.5 text-sm font-medium md:hidden"
                aria-expanded={mobileCategoriesOpen}
                aria-controls="material-categories"
                onClick={() => setMobileCategoriesOpen(open => !open)}
            >
                <ChevronRight className={cn('size-4', mobileCategoriesOpen && 'rotate-90')} />
                {catFilter ?? (uncategorized ? '未分类' : '全部资料')}
            </button>

            <div className="grid grid-cols-1 gap-5 md:grid-cols-[230px_1fr]">
                {/* 左：分类菜单（D65 资料自有分类，不用书签目录；视觉与书签页左栏同构） */}
                <aside id="material-categories" aria-label="资料分类" className={cn(
                    'md:block',
                    !mobileCategoriesOpen && 'hidden',
                )}>
                    <div className="md:sticky md:top-32">
                    <ScrollArea className="md:max-h-[calc(100vh-11rem)] md:pr-1">
                    <button
                        onClick={() => {
                            setMobileCategoriesOpen(false)
                            setCatFilter(null)
                            setUncategorized(false)
                            setPage(1)
                        }}
                        className={cn(
                            'mb-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors',
                            catFilter === null && !uncategorized
                                ? 'bg-accent font-semibold'
                                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                        )}
                    >
                        <span className="truncate"><Library aria-hidden size={16} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 全部资料</span>
                        <span className="tabular ml-auto text-[11px] text-muted-foreground/60">{counts.total}</span>
                    </button>
                    {catTree.map(top => (
                        <Fragment key={top.name}>
                            <div className="flex items-center">
                                <button
                                    aria-pressed={catFilter === top.name}
                                    onClick={() => {
                                        setPage(1)
                                        setMobileCategoriesOpen(false)
                                        if (catFilter === top.name) setCatFilter(null)
                                        else {
                                            setCatFilter(top.name)
                                            setUncategorized(false)
                                        }
                                    }}
                                    className={cn(
                                        'flex min-w-0 flex-1 items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                                        catFilter === top.name
                                            ? 'bg-accent font-semibold text-foreground'
                                            : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                                    )}
                                >
                                    <span className="shrink-0"><CategoryIcon name={top.name} /></span>
                                    <span className="min-w-0 flex-1 truncate">{top.name}</span>
                                    <span className="tabular shrink-0 text-[11px] text-muted-foreground/50">
                                        {top.count}
                                    </span>
                                </button>
                                {top.subs.length > 0 && (
                                    <Button variant="ghost" size="xs"
                                        aria-label={`${expandedCategory === top.name ? '收起' : '展开'}${top.name}的子分类`}
                                        aria-expanded={expandedCategory === top.name}
                                        onClick={() => setExpandedCategory(value => value === top.name ? null : top.name)}
                                    >
                                        <ChevronRight className={cn('size-4', expandedCategory === top.name && 'rotate-90')} />
                                    </Button>
                                )}
                            </div>
                            {expandedCategory === top.name && top.subs.map(sub => {
                                const path = `${top.name}/${sub.name}`
                                return (
                                    <button
                                        key={sub.name}
                                        aria-pressed={catFilter === path}
                                        onClick={() => {
                                            setPage(1)
                                            setMobileCategoriesOpen(false)
                                            if (catFilter === path) setCatFilter(null)
                                            else {
                                                setCatFilter(path)
                                                setUncategorized(false)
                                            }
                                        }}
                                        className={cn(
                                            'flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-[13px] transition-colors',
                                            catFilter === path
                                                ? 'bg-accent font-semibold text-foreground'
                                                : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                                        )}
                                        style={{ paddingLeft: 28 }}
                                    >
                                        <span className="shrink-0"><CategoryIcon name={sub.name} tag /></span>
                                        <span className="min-w-0 flex-1 truncate">{sub.name}</span>
                                        <span className="tabular shrink-0 text-[11px] text-muted-foreground/50">
                                            {sub.count}
                                        </span>
                                    </button>
                                )
                            })}
                        </Fragment>
                    ))}
                    {uncategorizedCount > 0 && (
                        <button
                            onClick={() => {
                                setPage(1)
                                setMobileCategoriesOpen(false)
                                if (uncategorized) setUncategorized(false)
                                else {
                                    setUncategorized(true)
                                    setCatFilter(null)
                                }
                            }}
                            className={cn(
                                'mt-0.5 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                                uncategorized
                                    ? 'bg-accent font-semibold text-foreground'
                                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                            )}
                        >
                            <span className="min-w-0 flex-1 truncate">未分类</span>
                            <span className="tabular shrink-0 text-[11px] text-muted-foreground/50">
                                {uncategorizedCount}
                            </span>
                        </button>
                    )}

                    {/* D66 简化：AI 标签不再作为人的浏览维度（分类与标签双维度并存仍嫌复杂）——
              标签退回数据层（仍生成、仍进 MCP/导出，供 AI 检索） */}
                    </ScrollArea>
                    </div>
                </aside>

                {/* 右：行式列表 */}
                <div className="min-w-0">
                    {loadError && (
                        <div
                            role="alert"
                            className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-muted px-3 py-2 text-xs"
                        >
                            <p>资料列表加载失败：{loadError}</p>
                            <Button variant="outline" size="sm" disabled={busy} onClick={liveRefresh.retry}>
                                重试
                            </Button>
                        </div>
                    )}
                    {loading ? (
                        <div className="text-muted-foreground flex items-center justify-center gap-2 py-16 text-sm">
                            <Loader2 className="size-4 animate-spin" />
                            正在加载…
                        </div>
                    ) : loadError && items.length === 0 ? null : items.length === 0 ? (
                        <EmptyState
                            icon={<Library aria-hidden />}
                            title={filtersActive ? '没有符合条件的内容' : '资料库还是空的'}
                            hint={
                                filtersActive
                                    ? '换个分类、类型或关键词试试。'
                                    : '用扩展收藏文章、视频或图片后，会自动分类出现在这里。'
                            }
                        />
                    ) : (
                        <ul aria-label="资料列表" aria-busy={busy}>
                            {items.map((it, i) => {
                                const meta = KIND_META[it.type]
                                const KindIcon = meta.icon
                                const pending = action?.id === it.id ? action.kind : null
                                return (
                                    <li key={it.id}>
                                        {/* 规范 #4：整行 hover/focus-within；分隔线独立于圆角数据行。 */}
                                        <div className="data-row library-row group m-1 flex items-start gap-3 px-3 py-2.5 sm:items-center">
                                            {/* 位 1+2：标题行 + 分类标签行 */}
                                            <div className="min-w-0 flex-1">
                                                <div className="flex min-w-0 items-start gap-1.5 sm:items-center">
                                                    <KindIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0 sm:mt-0" />
                                                    <a
                                                        href={it.url_raw}
                                                        target="_blank"
                                                        rel="noreferrer"
                                                        className="line-clamp-2 text-[13px] font-medium underline-offset-2 hover:text-primary hover:underline sm:truncate"
                                                    >
                                                        {it.title}
                                                    </a>
                                                    {it.type === 'article' && it.l2_len > 0 && (
                                                        <Badge
                                                            variant="secondary"
                                                            className="text-primary bg-primary/10 hidden shrink-0 px-1.5 py-0 text-[10px] sm:inline-flex"
                                                        >
                                                            已存全文
                                                        </Badge>
                                                    )}
                                                    {it.snapshot_count > 0 && (
                                                        <span className="hidden shrink-0 text-[10px] sm:inline" title="已有原页快照">
                                                            <Camera aria-hidden size={14} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" />
                                                        </span>
                                                    )}
                                                </div>
                                                <div className="mt-1 flex flex-wrap items-center gap-1">
                                                    {it.category && (
                                                        <Badge
                                                            variant="secondary"
                                                            className="text-primary bg-primary/10 px-1.5 py-0 text-[10px]"
                                                            title="AI 分类（资料库自有体系，按内容语义两级归类）"
                                                        >
                                                            <CategoryIcon name={it.category} size={12} />{' '}
                                                            {it.category.split('/').join(' / ')}
                                                        </Badge>
                                                    )}
                                                    <span className="text-muted-foreground text-[11px] sm:hidden">
                                                        {meta.label} · {hostOf(it.url_canonical)} · {timeAgo(it.created_at)}
                                                    </span>
                                                </div>
                                            </div>
                                            {/* 位 3：类型 · 来源 · 时间 */}
                                            <div className="text-muted-foreground hidden shrink-0 text-right text-[11px] leading-relaxed sm:block">
                                                <p>
                                                    {meta.label} · {hostOf(it.url_canonical)}
                                                </p>
                                                <p>{timeAgo(it.created_at)}</p>
                                            </div>
                                            {/* 位 4：查看入口常驻，其余操作在当前行 / 悬停 / 焦点时出现 */}
                                            <div className="flex shrink-0 items-center gap-0.5">
                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    className="size-7 p-0"
                                                    title="查看 Markdown"
                                                    aria-label={`查看 Markdown：${it.title}`}
                                                    disabled={busy}
                                                    onClick={() => void runAction(it, 'export')}
                                                >
                                                    {pending === 'export' ? (
                                                        <Loader2
                                                            data-icon="inline-start"
                                                            aria-hidden="true"
                                                            className="animate-spin"
                                                        />
                                                    ) : (
                                                        <Eye data-icon="inline-start" aria-hidden="true" />
                                                    )}
                                                </Button>
                                                <div className="row-actions-more" data-busy={pending ? 'true' : undefined}>
                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    className="size-7 p-0"
                                                    title="打开原页"
                                                    aria-label={`打开原页：${it.title}`}
                                                    disabled={busy}
                                                    onClick={() =>
                                                        window.open(it.url_raw, '_blank', 'noopener,noreferrer')
                                                    }
                                                >
                                                    <ArrowUpRight data-icon="inline-start" aria-hidden="true" />
                                                </Button>
                                                {it.type === 'article' && (
                                                    // D168：旧提取缺链接/缺正文时从原页重新抓取
                                                    // （服务端重抓 + 旧提纯作废；查看时自动重提纯）。
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        className="size-7 p-0"
                                                        title="重新提取正文（原页重抓，下载地址等链接一并保留）"
                                                        aria-label={`重新提取正文：${it.title}`}
                                                        disabled={busy}
                                                        onClick={() => void runAction(it, 'recapture')}
                                                    >
                                                        {pending === 'recapture' ? (
                                                            <Loader2
                                                                data-icon="inline-start"
                                                                aria-hidden="true"
                                                                className="animate-spin"
                                                            />
                                                        ) : (
                                                            <RefreshCw data-icon="inline-start" aria-hidden="true" />
                                                        )}
                                                    </Button>
                                                )}
                                                {it.materialized === 1 && (
                                                    // D91：恢复保留资料（书签回原目录 + 资料仍留库，双份并存）。
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        className="size-7 p-0"
                                                        title="恢复为书签（资料保留在资料库）"
                                                        aria-label={`恢复为书签：${it.title}（资料保留）`}
                                                        disabled={busy}
                                                        onClick={() => void runAction(it, 'restore')}
                                                    >
                                                        {pending === 'restore' ? (
                                                            <Loader2
                                                                data-icon="inline-start"
                                                                aria-hidden="true"
                                                                className="animate-spin"
                                                            />
                                                        ) : (
                                                            <RotateCcw data-icon="inline-start" aria-hidden="true" />
                                                        )}
                                                    </Button>
                                                )}
                                                <Button
                                                    variant="ghost"
                                                    size="xs"
                                                    className="size-7 p-0 hover:text-destructive"
                                                    title={
                                                        it.materialized === 1
                                                            ? '移出资料库（书签自动回原目录）'
                                                            : '移出资料库（书签保留）'
                                                    }
                                                    aria-label={`移出资料库：${it.title}${it.materialized === 1 ? '（书签自动回原目录）' : '（书签保留）'}`}
                                                    disabled={busy}
                                                    onClick={() => void runAction(it, 'dismiss')}
                                                >
                                                    {pending === 'dismiss' ? (
                                                        <Loader2
                                                            data-icon="inline-start"
                                                            aria-hidden="true"
                                                            className="animate-spin"
                                                        />
                                                    ) : (
                                                        <Trash2 data-icon="inline-start" aria-hidden="true" />
                                                    )}
                                                </Button>
                                                </div>
                                            </div>
                                        </div>
                                        {i < items.length - 1 && (
                                            <div aria-hidden="true" className="bg-border/40 mx-1 h-px" />
                                        )}
                                    </li>
                                )
                            })}
                        </ul>
                    )}
                    <NumberedPagination
                        className="mx-1"
                        label="资料列表分页"
                        page={page}
                        total={total}
                        pageSize={PAGE_SIZE}
                        disabled={busy || loadError !== null}
                        onPageChange={next => {
                            if (!busy && !actionInFlight.current && next !== page) setPage(next)
                        }}
                    />
                </div>
            </div>
            </div>

            {/* D158/D160 知识库导出弹窗：只选范围（唯一形态 = Markdown 压缩包；在线查看在行内「查看 Markdown」） */}
            <Dialog
                open={!!detail}
                onOpenChange={open => {
                    if (!open) {
                        setReading(null)
                        location.hash = '#materials'
                    }
                }}
            >
                <DialogContent className="sm:max-w-2xl">
                    <DialogHeader>
                        <DialogTitle className="break-words pr-5">{detail?.title}</DialogTitle>
                        <DialogDescription>资料正文</DialogDescription>
                    </DialogHeader>
                    <ScrollArea className="max-h-[65vh]">
                        <article className="whitespace-pre-wrap break-words text-sm leading-7">
                            {detail?.l2_text || detail?.l1_summary || '暂无正文'}
                        </article>
                    </ScrollArea>
                </DialogContent>
            </Dialog>
            <Dialog open={kbOpen} onOpenChange={setKbOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>导出知识库</DialogTitle>
                        <DialogDescription>把资料导出为 Markdown 压缩包，交给 AI 工具建设知识库。</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-4 text-sm">
                        <fieldset>
                            <legend className="mb-1.5 text-[13px] font-medium">范围</legend>
                            <div className="grid gap-1.5">
                                <KbOption
                                    active={kbScope === 'filtered'}
                                    onClick={() => setKbScope('filtered')}
                                    title={`当前筛选（${total} 条）`}
                                    desc="导出此刻分类、类型与关键词筛选下的资料"
                                />
                                <KbOption
                                    active={kbScope === 'all'}
                                    onClick={() => setKbScope('all')}
                                    title={`全部资料（${counts.total} 条）`}
                                    desc="不带筛选条件，导出整个资料库"
                                />
                            </div>
                        </fieldset>
                        <p className="text-muted-foreground text-xs">
                            压缩包内每条资料一个 .md，按 AI 分类分目录并附 index 索引（适合 Obsidian / RAG
                            / 知识库工具）。已移出的资料不包含；私密资料跟随「显示私密」开关。
                        </p>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setKbOpen(false)} disabled={kbBusy}>
                            取消
                        </Button>
                        <Button onClick={() => void runKbExport()} disabled={kbBusy}>
                            {kbBusy && <Loader2 className="size-4 animate-spin" />}
                            下载压缩包
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* D136/D162 已移出资料恢复弹窗：低频操作收进弹窗（UI 规范 #5），入口见工具栏（仅有条目时） */}
            <Dialog open={dismissedOpen} onOpenChange={setDismissedOpen}>
                <DialogContent className="sm:max-w-lg">
                    <DialogHeader>
                        <DialogTitle>已移出的资料</DialogTitle>
                        <DialogDescription>移出是软删，随时可恢复回资料库。</DialogDescription>
                    </DialogHeader>
                    {dismissed === null ? (
                        <div className="text-muted-foreground flex items-center justify-center gap-2 py-8 text-sm">
                            <Loader2 className="size-4 animate-spin" />
                            正在加载…
                        </div>
                    ) : dismissed.length === 0 ? (
                        <p className="text-muted-foreground py-8 text-center text-sm">没有已移出的资料</p>
                    ) : (
                        <>
                            <ul aria-label="已移出资料列表" className="space-y-1">
                                {dismissed
                                    .slice(
                                        (dismissedPage - 1) * DISMISSED_PAGE_SIZE,
                                        dismissedPage * DISMISSED_PAGE_SIZE,
                                    )
                                    .map(d => (
                                        <li
                                            key={d.id}
                                            className="data-row list-row library-row gap-2 text-xs"
                                        >
                                            <span className="min-w-0 flex-1 truncate" title={d.url_raw}>
                                                {d.title}
                                            </span>
                                            <span className="text-muted-foreground shrink-0">
                                                {timeAgo(d.updated_at)}移出
                                            </span>
                                            <Button
                                                size="xs"
                                                variant="outline"
                                                disabled={reinstating !== null}
                                                onClick={() => void reinstate(d.id)}
                                                aria-label={`恢复资料：${d.title}`}
                                            >
                                                {reinstating === d.id ? <Loader2 className="animate-spin" /> : <RotateCcw />}
                                                恢复
                                            </Button>
                                        </li>
                                    ))}
                            </ul>
                            <NumberedPagination
                                className="mx-1 mt-3"
                                label="已移出列表分页"
                                page={dismissedPage}
                                total={dismissed.length}
                                pageSize={DISMISSED_PAGE_SIZE}
                                disabled={reinstating !== null}
                                onPageChange={setDismissedPage}
                            />
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </PageScroll>
    )
}

/** D158 导出弹窗选项行：模板选择类选择器（UI 规范允许边框的一类） */
function KbOption(props: { active: boolean; onClick: () => void; title: string; desc: string }) {
    return (
        <button
            type="button"
            onClick={props.onClick}
            aria-pressed={props.active}
            className="data-row library-row aria-pressed:bg-primary/5 w-full px-3 py-2 text-left"
        >
            <p className="list-title" data-current={props.active}>{props.title}</p>
            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{props.desc}</p>
        </button>
    )
}
