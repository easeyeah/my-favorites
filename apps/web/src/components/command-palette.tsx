/**
 * 全局命令面板（Ctrl/⌘+K）——D175 统一检索直达。
 * 书签 / 资料 / 目录 / 快照混合结果；分页完整列表；保留「在书签库中搜索」批量管理入口。
 */
import { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import {
    BookMarked,
    Camera,
    CornerDownLeft,
    FileText,
    Folder,
    Globe,
    House,
    Search,
    Settings,
    Sparkles,
} from 'lucide-react'
import {
    apiDownloadBlob,
    fetchers,
    loadPrivateVisible,
    type AdminConfig,
    type UnifiedSearchItem,
    type UnifiedSearchResponse,
} from '@/lib/api'
import { usePrivateVisible } from '@/lib/use-private-visible'
import { createSearchTracker, type SearchTracker } from '@/lib/analytics'
import { cn } from '@/lib/utils'
import type { TabKey } from '@/components/layout'
import { NumberedPagination, toast } from '@/components/shared'

type Item =
    | { kind: 'hit'; hit: UnifiedSearchItem }
    | { kind: 'tab'; tab: TabKey; label: string; icon: typeof House }
    | { kind: 'libsearch'; q: string }

const PAGES: Array<{ tab: TabKey; label: string; icon: typeof House }> = [
    { tab: 'overview', label: '今天', icon: House },
    { tab: 'bookmarks', label: '书签库 / 收纳盒', icon: BookMarked },
    { tab: 'materials', label: '资料', icon: FileText },
    { tab: 'nav', label: '导航站', icon: Globe },
    { tab: 'capabilities', label: '能力', icon: Sparkles },
    { tab: 'settings', label: '设置', icon: Settings },
]

const HIT_LABEL: Record<string, string> = {
    title_exact: '精确标题',
    title_prefix: '标题前缀',
    title_partial: '标题',
    path: '目录路径',
    url: '网址',
    description: '备注',
    summary: '摘要',
    body: '正文',
    snapshot: '快照',
    semantic: '语义相关',
}

const TYPE_LABEL: Record<UnifiedSearchItem['type'], string> = {
    bookmark: '书签',
    material: '资料',
    folder: '目录',
    snapshot: '快照',
}

const PAGE_SIZE = 10

export function CommandPalette({
    open,
    onClose,
    cfg,
    go,
}: {
    open: boolean
    onClose: () => void
    cfg: AdminConfig
    go: (tab: TabKey, params?: Record<string, string>) => void
}) {
    const privateVisible = usePrivateVisible()
    const [q, setQ] = useState('')
    const [page, setPage] = useState(1)
    const [semanticOn, setSemanticOn] = useState(false)
    const [active, setActive] = useState(0)
    const inputRef = useRef<HTMLInputElement | null>(null)
    const [revision, refresh] = useState(0)
    const [retrying, setRetrying] = useState(false)
    const searchTrackerRef = useRef<SearchTracker | null>(null)
    const ensureTracker = (): SearchTracker => {
        if (!searchTrackerRef.current) searchTrackerRef.current = createSearchTracker(cfg, 'palette')
        return searchTrackerRef.current
    }
    // 每次输入或范围改变都生成新对象。即使 A→B→A 也不能激活第一次 A 的结果。
    const scope = useMemo(
        () => ({ cfg, q, page, semanticOn, privateVisible, open, revision }),
        [cfg, q, page, semanticOn, privateVisible, open, revision],
    )
    const current = useRef<typeof scope | null>(null)
    const [response, setResponse] = useState<{
        scope: typeof scope
        data?: UnifiedSearchResponse
        error?: string
    } | null>(null)
    const data = response?.scope === scope ? response.data : null
    const error = response?.scope === scope ? response.error : null
    const loading = !!q.trim() && !data && !error
    const valid = () => current.current === scope && privateVisible === loadPrivateVisible()
    useLayoutEffect(() => {
        current.current = scope
        return () => {
            current.current = null
        }
    }, [scope])

    useEffect(() => {
        if (!open) {
            searchTrackerRef.current?.end('exit')
            searchTrackerRef.current = null
            return
        }
        const onEsc = (e: KeyboardEvent) => {
            if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
            }
        }
        window.addEventListener('keydown', onEsc)
        return () => window.removeEventListener('keydown', onEsc)
    }, [open, onClose])

    // 在首次绘制前完成初始化，避免打开后立即输入的首个词被延迟重置。
    useLayoutEffect(() => {
        if (!open) return
        setQ('')
        setPage(1)
        setResponse(null)
        setActive(0)
        setSemanticOn(false)
        inputRef.current?.focus()
    }, [open, cfg])

    useEffect(() => {
        setResponse(null)
        if (!open || !q.trim()) return
        const controller = new AbortController()
        const tracker = ensureTracker()
        const startedAt = performance.now()
        const timer = setTimeout(async () => {
            try {
                const result = await fetchers.searchUnified(cfg, {
                    q: q.trim(),
                    page,
                    pageSize: PAGE_SIZE,
                    semantic: semanticOn,
                    signal: controller.signal,
                })
                if (controller.signal.aborted || !valid()) return
                if (!privateVisible && result.results.some(r => r.isPrivate)) throw Error()
                const last = Math.max(1, Math.ceil(result.total / PAGE_SIZE))
                if (page > last) {
                    setPage(last)
                    return
                }
                tracker.onCompleted({
                    query: q.trim(),
                    mode: result.mode === 'semantic' || result.mode === 'hybrid' ? result.mode : 'keyword',
                    resultCount: result.total,
                    elapsedMs: performance.now() - startedAt,
                })
                setResponse({ scope, data: result })
            } catch {
                if (!controller.signal.aborted && valid()) {
                    tracker.onCompleted({
                        query: q.trim(),
                        mode: semanticOn ? 'semantic' : 'keyword',
                        resultCount: 0,
                        elapsedMs: performance.now() - startedAt,
                        error: true,
                    })
                    setResponse({ scope, error: '搜索失败，请检查网络' })
                }
            }
        }, 200)
        return () => {
            clearTimeout(timer)
            controller.abort()
        }
    }, [scope])

    useEffect(() => {
        setPage(1)
    }, [q, semanticOn, privateVisible])
    const retryIndex = async () => {
        if (retrying) return
        setRetrying(true)
        try {
            const { queued } = await fetchers.retrySnapshotIndex(cfg)
            if (valid()) {
                toast.ok(`已重新排队 ${queued} 份快照`)
                refresh(n => n + 1)
            }
        } catch {
            if (valid()) toast.err('无法重试索引，请检查网络后重试')
        } finally {
            setRetrying(false)
        }
    }

    const pageItems = useMemo<Item[]>(() => {
        const kw = q.trim().toLowerCase()
        return PAGES.filter(p => !kw || p.label.toLowerCase().includes(kw)).map(p => ({
            kind: 'tab' as const,
            tab: p.tab,
            label: p.label,
            icon: p.icon,
        }))
    }, [q])

    const items: Item[] = useMemo(() => {
        const hits: Item[] = (data?.results ?? []).map(hit => ({ kind: 'hit' as const, hit }))
        const kw = q.trim()
        return kw ? [...hits, ...pageItems] : [...pageItems]
    }, [data, pageItems, q])

    useEffect(() => setActive(0), [items.length, scope])
    useEffect(() => {
        inputRef.current
            ?.closest('[role=dialog]')
            ?.querySelectorAll('ul > li')
            [active]?.scrollIntoView({ block: 'nearest' })
    }, [active, data])

    const activateHit = async (hit: UnifiedSearchItem, target = hit.primary) => {
        if (!valid() || !data || !data.results.includes(hit)) return
        const { type, id } = target
        if (type === 'folder' || type === 'material') {
            if (type === 'folder') go('bookmarks', { folderId: id })
            else go('materials', { id })
            onClose()
            return
        }
        const win = window.open('', '_blank')
        if (!win) {
            toast.err('请允许本站打开新标签页后重试')
            return
        }
        win.opener = null
        try {
            if (type === 'bookmark') {
                const { url } = await fetchers.searchBookmarkUrl(cfg, id)
                if (!valid()) {
                    win.close()
                    return
                }
                if (!/^https?:\/\//i.test(url) || url !== hit.url) throw Error()
                win.location.replace(url)
                const rank = data ? data.results.indexOf(hit) + 1 : 1
                ensureTracker().onOpened({ rank, targetKind: hit.primary.type })
                if (hit.primary.type === 'bookmark') {
                    searchTrackerRef.current = null
                    void fetchers.recordBookmarkClick(cfg, id, { surface: 'search', source: 'search' }).catch(() =>
                        console.warn('未能记录书签访问'),
                    )
                } else {
                    searchTrackerRef.current = null
                }
                if (type !== hit.primary.type) {
                    // 打开次目标也算搜索会话打开；主打开记录仅一次
                }
            } else {
                const blob = await apiDownloadBlob(cfg, `/snapshots/${encodeURIComponent(id)}/view`)
                if (!valid()) {
                    win.close()
                    return
                }
                const url = URL.createObjectURL(blob)
                win.location.replace(url)
                setTimeout(() => URL.revokeObjectURL(url), 60_000)
            }
            onClose()
        } catch {
            win.close()
            if (valid()) {
                toast.err('目标已变化或暂时无法访问，请重新搜索')
                refresh(n => n + 1)
            }
        }
    }

    const activate = (item: Item) => {
        if (item.kind === 'tab') {
            go(item.tab)
            onClose()
        } else if (item.kind === 'libsearch') {
            go('bookmarks', { q: item.q })
            onClose()
        } else {
            void activateHit(item.hit)
        }
    }

    const onKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
            e.preventDefault()
            onClose()
        } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActive(a => Math.min(a + 1, items.length))
        } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActive(a => Math.max(a - 1, 0))
        } else if (e.key === 'Enter') {
            e.preventDefault()
            if (loading || error || !valid() || (indexHint && !items.length)) return
            const item =
                items[active] ??
                (q.trim() && active === items.length ? { kind: 'libsearch' as const, q: q.trim() } : undefined)
            if (item) activate(item)
        }
    }

    if (!open) return null

    const modeLabel =
        data?.mode === 'semantic'
            ? '语义'
            : data?.mode === 'hybrid'
              ? '关键词 + 语义'
              : data
                ? semanticOn
                    ? '关键词（语义不可用）'
                    : '关键词'
                : null
    const indexHint = data
        ? [
              data.index.pending && `快照索引中 ${data.index.pending} 份`,
              data.index.failed && `失败 ${data.index.failed} 份`,
              data.index.reasons?.join('、'),
              data.index.skipped && `跳过 ${data.index.skipped} 份`,
          ]
              .filter(Boolean)
              .join(' · ')
        : ''

    return (
        <div className="fixed inset-0 z-[90] bg-black/30 pt-[10vh]" onClick={onClose} role="presentation">
            <div
                className="mx-auto flex max-h-[85dvh] w-full max-w-xl flex-col rounded-2xl bg-popover shadow-lg"
                onClick={e => e.stopPropagation()}
                role="dialog"
                aria-label="全局搜索"
            >
                <div className="border-border/60 flex items-center gap-2 border-b px-4 py-3">
                    <Search className="text-muted-foreground size-4 shrink-0" />
                    <input
                        ref={inputRef}
                        value={q}
                        onChange={e => setQ(e.target.value)}
                        onKeyDown={onKeyDown}
                        placeholder="搜索书签、资料、目录、快照…"
                        className="min-w-0 flex-1 bg-transparent text-sm outline-none"
                    />
                    <button
                        type="button"
                        onClick={() => setSemanticOn(v => !v)}
                        title="语义搜索（需已配置 Embedding；无模型时自动降级关键词）"
                        className={cn(
                            'flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] transition-colors',
                            semanticOn
                                ? 'bg-primary font-medium text-primary-foreground'
                                : 'text-muted-foreground border hover:text-foreground',
                        )}
                    >
                        <Sparkles className="size-3" /> 语义
                    </button>
                    <kbd className="text-muted-foreground/60 rounded border px-1 text-[10px]">Esc</kbd>
                </div>

                {(loading || modeLabel || indexHint || error) && (
                    <div className="text-muted-foreground flex flex-wrap items-center gap-2 px-4 pt-2 text-[11px]">
                        {modeLabel && <span>模式：{modeLabel}</span>}
                        {indexHint && <span>{indexHint}</span>}
                        {error && <span className="text-destructive">{error}</span>}
                        {data && data.index.failed + data.index.skipped > 0 && (
                            <button className="text-primary text-xs h-7" disabled={retrying} onClick={retryIndex}>
                                重试索引
                            </button>
                        )}
                        {(error || indexHint) && (
                            <button className="text-primary text-xs h-7" onClick={() => refresh(n => n + 1)}>
                                刷新结果
                            </button>
                        )}
                        {loading && <span>搜索中…</span>}
                    </div>
                )}

                <ul className="max-h-[48vh] overflow-y-auto overflow-x-hidden p-1.5">
                    {items.length === 0 && !loading && (
                        <li className="text-muted-foreground px-3 py-6 text-center text-xs">
                            {error
                                ? '搜索失败'
                                : indexHint
                                  ? '当前可检索的内容中没有匹配'
                                  : q.trim()
                                    ? '没有匹配——试试别的词，或关闭语义后再搜'
                                    : '输入关键词搜索书签、资料、目录与快照'}
                        </li>
                    )}
                    {items.map((item, i) => {
                        if (item.kind === 'tab') {
                            const Icon = item.icon
                            return (
                                <li key={`tab-${item.tab}`}>
                                    <button
                                        type="button"
                                        onMouseEnter={() => setActive(i)}
                                        onClick={() => activate(item)}
                                        className={cn(
                                            'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition-colors',
                                            i === active ? 'bg-accent font-medium' : 'hover:bg-accent/50',
                                        )}
                                    >
                                        <Icon className="text-muted-foreground size-3.5 shrink-0" />
                                        <span className="min-w-0 flex-1 truncate">前往「{item.label}」</span>
                                        <CornerDownLeft className="text-muted-foreground/50 size-3" />
                                    </button>
                                </li>
                            )
                        }
                        if (item.kind === 'libsearch') return null
                        const hit = item.hit
                        const TypeIcon =
                            hit.type === 'material'
                                ? FileText
                                : hit.type === 'folder'
                                  ? Folder
                                  : hit.type === 'snapshot'
                                    ? Camera
                                    : BookMarked
                        return (
                            <li key={hit.id} className="data-row rounded-lg">
                                <button
                                    type="button"
                                    onMouseEnter={() => setActive(i)}
                                    onClick={() => activate(item)}
                                    className={cn(
                                        'flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left transition-colors',
                                        i === active ? 'bg-accent' : 'hover:bg-accent/50',
                                    )}
                                >
                                    <TypeIcon className="text-muted-foreground mt-0.5 size-3.5 shrink-0" />
                                    <span className="min-w-0 flex-1">
                                        <span className="flex items-center gap-1.5">
                                            <span className="truncate text-[13px] font-medium">{hit.title}</span>
                                            <span className="text-muted-foreground shrink-0 rounded bg-muted px-1.5 py-px text-[10px]">
                                                {TYPE_LABEL[hit.type]}
                                            </span>
                                        </span>
                                        <span className="text-muted-foreground mt-0.5 block truncate text-[11px]">
                                            {HIT_LABEL[hit.hitField] ?? hit.hitField}
                                            {hit.snippet && hit.snippet !== hit.title ? ` · ${hit.snippet}` : ''}
                                            {hit.path && hit.path !== hit.snippet && hit.path !== hit.title
                                                ? ` · ${hit.path}`
                                                : ''}
                                        </span>
                                    </span>
                                    <CornerDownLeft className="text-muted-foreground/50 mt-0.5 size-3 shrink-0" />
                                </button>
                                <div className="flex flex-wrap gap-x-2 px-9">
                                    {hit.targets
                                        .filter(t => t.type === 'snapshot' || t.type !== hit.primary.type)
                                        .map(t => (
                                            <button
                                                key={t.type + t.id}
                                                type="button"
                                                title={t.id}
                                                className="h-7 max-w-full truncate rounded px-1 text-xs text-primary hover:bg-accent"
                                                onClick={() => void activateHit(hit, t)}
                                            >
                                                {t.type === 'bookmark' ? '原网址' : TYPE_LABEL[t.type]}
                                                {t.type === 'snapshot' &&
                                                    ` ${t.createdAt?.replace('T', ' ').slice(0, 19) ?? ''} · ${t.id.slice(-6)}`}
                                            </button>
                                        ))}
                                </div>
                            </li>
                        )
                    })}
                    {q.trim() && (
                        <li>
                            <button
                                type="button"
                                onMouseEnter={() => setActive(items.length)}
                                onClick={() => activate({ kind: 'libsearch', q: q.trim() })}
                                className={cn(
                                    'text-muted-foreground flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors hover:bg-accent/50',
                                    active === items.length && 'bg-accent text-foreground',
                                )}
                            >
                                <BookMarked className="size-3.5 shrink-0" />
                                <span className="min-w-0 flex-1 truncate">
                                    在书签库中搜索「
                                    <span className="text-foreground font-medium">{q.trim()}</span>
                                    」——结果留在列表里可批量管理
                                </span>
                                <CornerDownLeft className="size-3 shrink-0" />
                            </button>
                        </li>
                    )}
                </ul>

                {q.trim() && data && data.total > 0 && (
                    <div className="border-border/60 border-t px-3 py-2">
                        <NumberedPagination
                            page={page}
                            total={data.total}
                            pageSize={PAGE_SIZE}
                            onPageChange={setPage}
                            disabled={loading}
                            label="搜索结果分页"
                            className="mt-0"
                        />
                    </div>
                )}

                <p className="text-muted-foreground/60 border-border/60 border-t px-4 py-1.5 text-center text-[10px]">
                    ↑↓ 选择 · Enter 打开 / 跳转 · Esc 关闭
                </p>
            </div>
        </div>
    )
}
