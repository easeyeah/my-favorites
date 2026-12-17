import { SESSION_KEYS } from '@/lib/api/config'
/**
 * 新标签页 · 原生式极简（D39 / D40）+ 库内统一检索直达（任务书 F）
 *
 * 核心区：品牌标 + 时钟 + 搜索 + 最常访问。小组件沉页脚。
 * 库内搜索接 GET /search/unified（资料 / 目录 / 快照 / 书签），键盘直达；
 * 外部引擎仅在用户明确选中并提交后发请求，内部查询永不外发。
 */
import { Icon } from './components/icon'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ApiError, loadConfig as loadAdminConfig } from '@/lib/api'
import { createSearchTracker, trackWebEvent, type SearchTracker } from '@/lib/analytics'
import { api, storage } from './storage'
import {
    ActivationAbortedError,
    activateSearchTarget,
    externalSearchUrl,
    fetchUnifiedSearch,
    hitFieldLabel,
    typeLabel,
    type UnifiedSearchItem,
} from './ntp-search'
import { canActivateBoundResult, Generation } from './ntp-session'

import { AlmanacInline, IpInline, WeatherInline } from './widgets/inline'
import { WIDGET_REGISTRY } from './widgets/registry'
import './panel.css'

interface NtpConfig {
    topCount: number
    engines: string[]
    widgets: string[]
}

const DEFAULT_CONFIG: NtpConfig = {
    topCount: 8,
    engines: ['baidu', 'bing'],
    widgets: [],
}

const ENGINES: Array<{ id: string; label: string; url: (q: string) => string }> = [
    { id: 'bookmarks', label: '书签', url: q => `bookmarks:${q}` },
    { id: 'baidu', label: '百度', url: q => `https://www.baidu.com/s?wd=${encodeURIComponent(q)}` },
    { id: 'bing', label: '必应', url: q => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
    { id: 'google', label: 'Google', url: q => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
]

interface TopItem {
    id: string
    title: string
    url_canonical: string
    favicon_url: string | null
    clicks: number
}

function loadConfig(): Promise<NtpConfig> {
    return storage
        .get(['ntpConfig'])
        .then(s => ({ ...DEFAULT_CONFIG, ...((s.ntpConfig as Partial<NtpConfig>) ?? {}) }))
}

function saveConfigPatch(patch: Partial<NtpConfig>): Promise<void> {
    return loadConfig().then(cfg => storage.set({ ntpConfig: { ...cfg, ...patch } }))
}

function Tile({
    title,
    url,
    favicon,
    onClick,
}: {
    title: string
    url: string
    favicon: string | null
    onClick?: () => void
}) {
    const letter = (title.trim()[0] ?? '?').toUpperCase()
    return (
        <a
            href={url}
            onClick={onClick}
            className="flex flex-col items-center gap-1.5 rounded-xl px-2 py-3 text-center transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
            {favicon ? (
                <img src={favicon} alt="" className="size-6 rounded" />
            ) : (
                <span className="flex size-6 items-center justify-center rounded bg-neutral-200 text-xs font-bold text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300">
                    {letter}
                </span>
            )}
            <span className="w-full truncate text-xs text-neutral-700 dark:text-neutral-200">{title}</span>
        </a>
    )
}

function NewTab() {
    const [cfg, setCfg] = useState<NtpConfig>(DEFAULT_CONFIG)
    const [top, setTop] = useState<TopItem[]>([])
    const [basis, setBasis] = useState<'clicks' | 'recent'>('clicks')
    const [query, setQuery] = useState('')
    const [engine, setEngine] = useState('bookmarks')
    const [hits, setHits] = useState<UnifiedSearchItem[] | null>(null)
    const [hitTotal, setHitTotal] = useState(0)
    const [hitIndexHint, setHitIndexHint] = useState('')
    const [active, setActive] = useState(0)
    const [searching, setSearching] = useState(false)
    const [showCustom, setShowCustom] = useState(false)
    const [error, setError] = useState('')
    const [searchError, setSearchError] = useState('')
    const [now, setNow] = useState(() => new Date())
    /** 身份世代：切账号/实例/退出立刻作废常用区与打开动作（返工 F1） */
    const sessionGen = useRef(new Generation())
    /** 检索世代：改词立刻作废旧 hits / 在途检索（返工 F2） */
    const searchGen = useRef(new Generation())
    /** 当前 hits 绑定的查询；与输入框不一致时禁止激活 */
    const boundQueryRef = useRef<string | null>(null)
    const opening = useRef<number | null>(null)
    const boundSearchToken = useRef(0)
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const inputRef = useRef<HTMLInputElement | null>(null)
    const searchTrackerRef = useRef<SearchTracker | null>(null)
    const ensureSearchTracker = (): SearchTracker => {
        if (!searchTrackerRef.current) searchTrackerRef.current = createSearchTracker(loadAdminConfig(), 'newtab')
        return searchTrackerRef.current
    }

    useEffect(() => {
        void loadConfig().then(setCfg)
    }, [])

    const clearSessionUi = useCallback(() => {
        setTop([])
        setBasis('clicks')
        setError('')
        setHits(null)
        setHitTotal(0)
        setHitIndexHint('')
        setSearchError('')
        setQuery('')
        boundQueryRef.current = null
        setSearching(false)
        setActive(0)
    }, [])

    const load = useCallback(() => {
        const token = sessionGen.current.next()
        void api<{ items: TopItem[]; basis?: 'clicks' | 'recent' }>('/bookmarks/top?limit=24')
            .then(r => {
                if (!sessionGen.current.isCurrent(token)) return
                setTop(r.items)
                setBasis(r.basis ?? 'clicks')
                setError('')
            })
            .catch((err: unknown) => {
                if (!sessionGen.current.isCurrent(token)) return
                setTop([])
                setError(
                    err instanceof ApiError && err.status === 401
                        ? '请先登录管理台，再返回此页重试'
                        : err instanceof ApiError && err.status === 403
                          ? '当前账号无访问权限，请在管理台检查账号状态'
                          : '无法连接服务端，请检查网络或服务状态',
                )
            })
    }, [])
    useEffect(load, [load])

    // 切换实例 / 账号 / 退出：立刻清空旧数据并作废在途读/打开，再拉新身份常用区
    useEffect(() => {
        const onChange = (event: StorageEvent) => {
            if (event.key && !SESSION_KEYS.includes(event.key)) return
            if (debounceRef.current) clearTimeout(debounceRef.current)
            sessionGen.current.invalidate()
            searchGen.current.invalidate()
            clearSessionUi()
            load()
        }
        window.addEventListener('storage', onChange)
        return () => window.removeEventListener('storage', onChange)
    }, [clearSessionUi, load])

    useEffect(() => {
        // D213：起始页使用采用版本化 feature_used（旧 ntp_enabled 仅作历史参考，不再上报）
        trackWebEvent(loadAdminConfig(), 'feature_used', { feature: 'startpage', trigger: 'manual' }, 'newtab')
        return () => searchTrackerRef.current?.end('exit')
    }, [])

    useEffect(() => {
        const t = setInterval(() => setNow(new Date()), 15000)
        return () => clearInterval(t)
    }, [])

    const update = (patch: Partial<NtpConfig>) => {
        setCfg(c => ({ ...c, ...patch }))
        void saveConfigPatch(patch)
    }

    const trackClick = (id: string) => {
        const sessionToken = sessionGen.current.current
        void api(
            `/bookmarks/${id}/click`,
            { method: 'POST', body: JSON.stringify({ surface: 'newtab', source: 'top' }) },
            () => sessionGen.current.isCurrent(sessionToken),
        ).catch(() => console.warn('访问记录未保存'))
    }

    const invalidateSearchResults = useCallback(() => {
        searchGen.current.invalidate()
        setHits(null)
        setHitTotal(0)
        setHitIndexHint('')
        boundQueryRef.current = null
        boundSearchToken.current = searchGen.current.current
        setSearchError('')
        setSearching(false)
        setActive(0)
    }, [])

    const runInternalSearch = useCallback(
        async (raw: string) => {
            const v = raw.trim()
            if (!v) {
                invalidateSearchResults()
                return
            }
            const token = searchGen.current.next()
            const sessionToken = sessionGen.current.current
            boundSearchToken.current = token
            setSearching(true)
            setSearchError('')
            const startedAt = performance.now()
            try {
                const r = await fetchUnifiedSearch(
                    v,
                    20,
                    () => searchGen.current.isCurrent(token) && sessionGen.current.isCurrent(sessionToken),
                )
                if (!searchGen.current.isCurrent(token) || !sessionGen.current.isCurrent(sessionToken)) return
                ensureSearchTracker().onCompleted({
                    query: v,
                    mode: r.mode === 'semantic' || r.mode === 'hybrid' ? r.mode : 'keyword',
                    resultCount: r.total,
                    elapsedMs: performance.now() - startedAt,
                })
                setHits(r.results)
                setHitTotal(r.total)
                boundQueryRef.current = v
                boundSearchToken.current = token
                setActive(0)
                const pending = r.index?.pending ?? 0
                const failed = r.index?.failed ?? 0
                setHitIndexHint(
                    r.index?.status === 'indexing' || pending > 0
                        ? `索引进行中（待处理 ${pending}）`
                        : failed > 0
                          ? `部分快照索引失败（${failed}），可稍后在管理台重试`
                          : '',
                )
            } catch (err: unknown) {
                if (!searchGen.current.isCurrent(token) || !sessionGen.current.isCurrent(sessionToken)) return
                ensureSearchTracker().onCompleted({
                    query: v,
                    mode: 'keyword',
                    resultCount: 0,
                    elapsedMs: performance.now() - startedAt,
                    error: true,
                })
                setHits([])
                setHitTotal(0)
                boundQueryRef.current = v
                boundSearchToken.current = token
                setSearchError(
                    err instanceof ApiError && err.status === 401
                        ? '请先登录管理台，再返回此页重试'
                        : '搜索失败：无法连接服务端或未登录',
                )
            } finally {
                if (searchGen.current.isCurrent(token) && sessionGen.current.isCurrent(sessionToken)) {
                    setSearching(false)
                }
            }
        },
        [invalidateSearchResults],
    )

    // 库内引擎：改词立刻作废旧结果，再防抖检索；外部引擎不发库内请求
    useEffect(() => {
        if (engine !== 'bookmarks') {
            if (debounceRef.current) clearTimeout(debounceRef.current)
            invalidateSearchResults()
            return
        }
        // F2：输入变化当帧清空可激活结果，防止防抖窗口内回车打开旧 hits
        invalidateSearchResults()
        if (debounceRef.current) clearTimeout(debounceRef.current)
        const q = query
        if (!q.trim()) return
        debounceRef.current = setTimeout(() => {
            void runInternalSearch(q)
        }, 220)
        return () => {
            if (debounceRef.current) clearTimeout(debounceRef.current)
        }
    }, [query, engine, runInternalSearch, invalidateSearchResults])

    const searchActivationOk = useCallback(
        () =>
            canActivateBoundResult({
                engine,
                query,
                boundQuery: boundQueryRef.current,
                generation: searchGen.current,
                token: boundSearchToken.current,
            }),
        [engine, query],
    )

    const openHit = async (hit: UnifiedSearchItem, target = hit.primary, rank = 1) => {
        const ticket = boundSearchToken.current
        if (!searchActivationOk() || opening.current === ticket || !hits?.includes(hit)) return
        const sessionToken = sessionGen.current.current
        const current = () => sessionGen.current.isCurrent(sessionToken) && searchGen.current.isCurrent(ticket)
        opening.current = ticket
        try {
            await activateSearchTarget(hit, target, current)
            ensureSearchTracker().onOpened({ rank, targetKind: target.type })
            searchTrackerRef.current = null
        } catch (err) {
            if (!current() || err instanceof ActivationAbortedError) return
            invalidateSearchResults()
            setSearchError(
                err instanceof Error && err.message === 'popup_blocked'
                    ? '请允许此网站打开新标签页后重试'
                    : target.type === 'snapshot'
                    ? '该快照版本已失效或不可见，请重新搜索'
                    : '目标已变化或暂时无法访问，请重新搜索',
            )
        } finally {
            if (opening.current === ticket) opening.current = null
        }
    }

    const go = () => {
        const v = query.trim()
        if (!v) return
        if (/^https?:\/\//.test(v)) {
            window.open(v, '_blank', 'noopener')
            return
        }
        if (engine === 'bookmarks') {
            // 仅当 hits 仍绑定当前查询时才打开；否则等/触发新检索
            if (hits && hits[active] && searchActivationOk()) {
                void openHit(hits[active]!, hits[active]!.primary, active + 1)
                return
            }
            if (debounceRef.current) clearTimeout(debounceRef.current)
            if (!searching) void runInternalSearch(v)
            return
        }
        const url = externalSearchUrl(engine, v, ENGINES)
        if (url) window.open(url, '_blank', 'noopener')
    }

    const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
            e.preventDefault()
            setQuery('')
            invalidateSearchResults()
            return
        }
        if (e.key === 'Tab' && !query) {
            e.preventDefault()
            const enabled = ENGINES.filter(x => x.id === 'bookmarks' || cfg.engines.includes(x.id))
            const idx = enabled.findIndex(x => x.id === engine)
            setEngine(enabled[(idx + 1) % enabled.length]!.id)
            return
        }
        if (engine === 'bookmarks' && hits && hits.length > 0) {
            if (e.key === 'ArrowDown') {
                e.preventDefault()
                setActive(a => Math.min(a + 1, hits.length - 1))
                return
            }
            if (e.key === 'ArrowUp') {
                e.preventDefault()
                setActive(a => Math.max(a - 1, 0))
                return
            }
        }
        if (e.key === 'Enter') {
            e.preventDefault()
            go()
        }
    }

    const topTiles = cfg.topCount > 0 ? top.slice(0, cfg.topCount) : []
    const openAdminAdd = async () => {
        window.open('/#bookmarks?add=1', '_blank', 'noopener')
    }

    return (
        <main className="min-h-screen bg-neutral-50 dark:bg-neutral-950">
            <div className="mx-auto max-w-2xl px-8 pt-24 pb-16">
                <div className="mb-4 flex justify-center">
                    <a href="/" className="flex flex-col items-center gap-2">
                        <img src="/brand/mark-color.svg" alt="" className="size-7" />
                        <h1 className="text-2xl font-semibold tracking-tight text-neutral-900 dark:text-neutral-100">my-favorites</h1>
                    </a>
                </div>

                <div className="mb-9 text-center">
                    <div className="text-[26px] font-light tabular-nums tracking-wide text-neutral-600 dark:text-neutral-300">
                        {now.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}
                    </div>
                    <div className="mt-0.5 text-xs text-neutral-400">
                        {now.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })}
                    </div>
                </div>

                <div
                    className={
                        'flex items-center gap-2 rounded-full border border-neutral-200 bg-white px-5 py-3 shadow-sm dark:border-neutral-800 dark:bg-neutral-900'
                    }
                >
                    <span className="text-lg leading-none text-neutral-400"><Icon name="search" size={19} /></span>
                    <input
                        ref={inputRef}
                        className="flex-1 bg-transparent text-sm text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-100 dark:placeholder:text-neutral-500"
                        placeholder="搜索书签、资料与目录，或输入网址…"
                        autoFocus
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        onKeyDown={onKeyDown}
                        aria-controls="ntp-search-results"
                        aria-activedescendant={hits && hits[active] ? `ntp-hit-${hits[active]!.id}` : undefined}
                    />
                    {ENGINES.filter(e => e.id === 'bookmarks' || cfg.engines.includes(e.id)).map(e => (
                        <button
                            key={e.id}
                            type="button"
                            onClick={() => setEngine(e.id)}
                            className={
                                'rounded-full px-2.5 py-0.5 text-[11px] transition-colors ' +
                                (engine === e.id
                                    ? 'bg-neutral-900 font-semibold text-white dark:bg-neutral-100 dark:text-neutral-900'
                                    : 'border border-neutral-200 text-neutral-500 hover:text-neutral-800 dark:border-neutral-700 dark:text-neutral-400')
                            }
                        >
                            {e.label}
                        </button>
                    ))}
                </div>

                {error && (
                    <p className="mt-8 text-center text-sm text-red-500">
                        {error}
                        <a href="/" className="ml-2 underline">打开管理台</a>
                        <button type="button" className="ml-2 underline" onClick={() => load()}>
                            重试
                        </button>
                    </p>
                )}

                {engine === 'bookmarks' && (hits !== null || searching || searchError) && (
                    <section id="ntp-search-results" className="mx-auto mt-6 max-w-xl" data-testid="ntp-search-results">
                        <h2 className="text-xs text-neutral-500">
                            {searching ? '搜索中…' : searchError ? '搜索失败' : `库内结果（${hitTotal}）`}
                            {hitIndexHint ? ` · ${hitIndexHint}` : ''}
                        </h2>
                        {searchError && (
                            <p className="mt-2 text-sm text-red-500">
                                {searchError}
                                <button
                                    type="button"
                                    className="ml-2 underline"
                                    onClick={() => void runInternalSearch(query)}
                                >
                                    重试
                                </button>
                            </p>
                        )}
                        {!searchError && hits && (
                            <ul className="mt-2 space-y-1">
                                {hits.map((h, i) => (
                                    <li key={`${h.type}:${h.id}`}>
                                        <button
                                            type="button"
                                            id={`ntp-hit-${h.id}`}
                                            className={
                                                'flex w-full flex-col gap-0.5 rounded-lg border p-2 text-left text-sm transition-colors ' +
                                                (i === active
                                                    ? 'border-neutral-900 bg-neutral-100 dark:border-neutral-100 dark:bg-neutral-800'
                                                    : 'border-neutral-200 hover:bg-neutral-100 dark:border-neutral-800 dark:hover:bg-neutral-800')
                                            }
                                            onClick={() => void openHit(h, h.primary, i + 1)}
                                            onMouseEnter={() => setActive(i)}
                                        >
                                            <span className="flex items-center gap-2 truncate text-neutral-800 dark:text-neutral-100">
                                                <span className="shrink-0 rounded bg-neutral-200 px-1.5 py-0.5 text-[10px] text-neutral-600 dark:bg-neutral-700 dark:text-neutral-300">
                                                    {typeLabel(h.primary.type)}
                                                </span>
                                                <span className="truncate font-medium">{h.title}</span>
                                            </span>
                                            <span className="truncate text-[11px] text-neutral-400">
                                                {hitFieldLabel(h.hitField)}
                                                {h.snippet ? ` · ${h.snippet}` : ''}
                                                {h.path ? ` · ${h.path}` : ''}
                                            </span>
                                        </button>
                                        {h.targets.filter(t => t.type === 'snapshot' || t.type !== h.primary.type)
                                            .length > 0 && (
                                            <span className="mt-0.5 flex flex-wrap gap-1">
                                                {h.targets
                                                    .filter(t => t.type === 'snapshot' || t.type !== h.primary.type)
                                                    .map(t => (
                                                        <button
                                                            key={`${t.type}:${t.id}`}
                                                            type="button"
                                                            className="rounded px-1 text-[11px] text-indigo-600 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-neutral-700"
                                                            onClick={ev => {
                                                                ev.stopPropagation()
                                                                void openHit(h, t, i + 1)
                                                            }}
                                                        >
                                                            {typeLabel(t.type)}
                                                            {t.createdAt
                                                                ? ' ' + new Date(t.createdAt).toLocaleString()
                                                                : ''}
                                                        </button>
                                                    ))}
                                            </span>
                                        )}
                                    </li>
                                ))}
                                {hits.length === 0 && (
                                    <li className="text-sm text-neutral-400">无结果（不会自动改用外部搜索）</li>
                                )}
                            </ul>
                        )}
                    </section>
                )}

                {!error && topTiles.length === 0 && cfg.topCount > 0 && (
                    <div className="mt-10 text-center text-sm text-neutral-500" data-testid="ntp-empty-tiles">
                        <p>还没有常用站点——先收藏一条，或打开管理台添加</p>
                        <button
                            type="button"
                            className="mt-2 text-indigo-600 underline-offset-2 hover:underline"
                            onClick={() => void openAdminAdd()}
                        >
                            添加书签 →
                        </button>
                    </div>
                )}

                {topTiles.length > 0 && (
                    <>
                        <div className="mt-8 mb-2 flex items-center gap-2">
                            <b className="text-xs text-neutral-600 dark:text-neutral-300">
                                <Icon name="bookmark" /> {basis === 'clicks' ? '最常访问' : '最近添加'}
                            </b>
                            <span className="text-[11px] text-neutral-400">
                                {basis === 'clicks' ? '按实际使用自动更新' : '点击后自动学习你的常用'}
                            </span>
                        </div>
                        <div className="grid grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-1">
                            {topTiles.map(t => (
                                <Tile
                                    key={t.id}
                                    title={t.title}
                                    url={t.url_canonical}
                                    favicon={t.favicon_url}
                                    onClick={() => trackClick(t.id)}
                                />
                            ))}
                        </div>
                    </>
                )}
            </div>

            <div className="fixed right-5 bottom-5 flex gap-2">
                <button
                    title="自定义" aria-label="自定义"
                    type="button"
                    onClick={() => setShowCustom(v => !v)}
                    className="size-10 rounded-xl border border-neutral-200 bg-white text-lg shadow-sm hover:bg-neutral-50 dark:border-neutral-800 dark:bg-neutral-900 dark:hover:bg-neutral-800"
                >
                    <Icon name="settings" size={20} />
                </button>
            </div>

            {showCustom && (
                <div
                    className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-6"
                    onClick={() => setShowCustom(false)}
                >
                    <div
                        className="w-full max-w-md rounded-2xl bg-white p-6 text-neutral-900 shadow-xl dark:bg-neutral-900 dark:text-neutral-100"
                        onClick={e => e.stopPropagation()}
                    >
                        <div className="mb-4 flex items-center justify-between">
                            <b className="text-base">自定义新标签页</b>
                            <button
                                type="button"
                                className="text-sm text-neutral-400 hover:text-neutral-700 dark:hover:text-neutral-200"
                                aria-label="关闭"
                                onClick={() => setShowCustom(false)}
                            >
                                <Icon name="close" size={18} />
                            </button>
                        </div>
                        <div className="text-sm">
                            <div className="flex items-center gap-3 py-2">
                                <span className="flex-1">常用区数量</span>
                                <select
                                    className="rounded-lg border border-neutral-300 bg-white px-2 py-1 text-xs dark:border-neutral-700 dark:bg-neutral-800"
                                    value={cfg.topCount}
                                    onChange={e => update({ topCount: Number(e.target.value) })}
                                >
                                    <option value={4}>显示 4 个</option>
                                    <option value={8}>显示 8 个</option>
                                    <option value={12}>显示 12 个</option>
                                    <option value={16}>显示 16 个</option>
                                    <option value={0}>关闭</option>
                                </select>
                            </div>
                            <div className="flex items-start gap-3 py-2">
                                <span className="flex-1">外部搜索引擎</span>
                                <div className="flex flex-wrap justify-end gap-1">
                                    {ENGINES.filter(e => e.id !== 'bookmarks').map(e => {
                                        const on = cfg.engines.includes(e.id)
                                        return (
                                            <button
                                                key={e.id}
                                                type="button"
                                                onClick={() =>
                                                    update({
                                                        engines: on
                                                            ? cfg.engines.filter(x => x !== e.id)
                                                            : [...cfg.engines, e.id],
                                                    })
                                                }
                                                className={
                                                    'rounded-full px-2 py-0.5 text-[11px] ' +
                                                    (on
                                                        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                                                        : 'border border-neutral-300 text-neutral-400 dark:border-neutral-700')
                                                }
                                            >
                                                {e.label}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                            <div className="flex items-center gap-3 py-2">
                                <span className="flex-1">小组件</span>
                                <div className="flex flex-wrap justify-end gap-1">
                                    {WIDGET_REGISTRY.map(w => {
                                        const on = cfg.widgets.includes(w.id)
                                        return (
                                            <button
                                                key={w.id}
                                                type="button"
                                                onClick={() => {
                                                    const set = new Set(cfg.widgets)
                                                    if (on) set.delete(w.id)
                                                    else set.add(w.id)
                                                    update({
                                                        widgets: WIDGET_REGISTRY.filter(r => set.has(r.id)).map(
                                                            r => r.id,
                                                        ),
                                                    })
                                                }}
                                                className={
                                                    'rounded-full px-2 py-0.5 text-[11px] ' +
                                                    (on
                                                        ? 'bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900'
                                                        : 'border border-neutral-300 text-neutral-400 dark:border-neutral-700')
                                                }
                                            >
                                                <Icon name={w.icon} /> {w.label}
                                            </button>
                                        )
                                    })}
                                </div>
                            </div>
                            <div className="flex justify-end pt-2">
                                <button
                                    type="button"
                                    className="rounded-lg border border-neutral-300 px-2 py-1 text-xs text-neutral-500 dark:border-neutral-700 dark:text-neutral-400"
                                    onClick={() => {
                                        setCfg(DEFAULT_CONFIG)
                                        void saveConfigPatch(DEFAULT_CONFIG)
                                    }}
                                >
                                    恢复默认
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            <footer className="pb-5 text-center">
                {cfg.widgets.includes('almanac') && (
                    <div className="mb-1.5">
                        <AlmanacInline />
                    </div>
                )}
                {(cfg.widgets.includes('weather') || cfg.widgets.includes('ip')) && (
                    <div className="mb-1.5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-neutral-400">
                        {cfg.widgets.includes('weather') && <WeatherInline />}
                        {cfg.widgets.includes('weather') && cfg.widgets.includes('ip') && <span>·</span>}
                        {cfg.widgets.includes('ip') && <IpInline />}
                    </div>
                )}
                <div className="text-[11px] text-neutral-400">
                    由{' '}
                    <a className="underline" href="https://github.com/easeyeah/my-favorites" target="_blank">
                        my-favorites
                    </a>{' '}
                    生成
                </div>
            </footer>
        </main>
    )
}

createRoot(document.getElementById('root')!).render(<NewTab />)
