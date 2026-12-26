/**
 * 今天（首页）：不是工作台，是「产品已经替你做了什么」的安静回执。
 * 哲学：产品了解用户、自动处理（D27 收纳盒默认全自动 + 直接生效可撤销）；
 * 首页只汇报自动处理的动态（可撤销）与内容（最近添加），绝不给用户派任务。
 */
import { PRODUCT_NAME } from '@mf/shared'
import { usePrivateVisible } from '@/lib/use-private-visible'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import {
    Bookmark as BookmarkIcon,
    CircleCheck,
    Link2,
    RotateCcw,
    ShieldCheck,
    Sparkles,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton, greeting, PageScroll, SiteIcon, tidyNotify, timeAgo, todayLabel, toast } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { trackWebEvent } from '@/lib/analytics'
import { OrganizeVersionDetailDialog, VersionFeedPreview } from '@/components/organize-version-detail'
import { useServerChanges } from '@/lib/events'
import {
    ApiError,
    apiCall,
    fetchers,
    privateHeaders,
    type Bookmark,
    type HealthReport,
    type LinkCheckReport,
    type Stats,
    type VersionRow,
} from '@/lib/api'
import { VERSION_UNDO_HINT, versionHeadline } from '@/lib/organize-version-copy'
import { browserAction, pairedBefore } from '@/lib/browser-link'
import { useBrowserConnection } from '@/components/browser-connection'
import { isMock } from '@/lib/mock'
import type { FirstImportPreview, FirstImportStatus } from '@mf/shared'
import { cn } from '@/lib/utils'

interface FeedItem {
    key: string
    time: string
    text: string
    version?: VersionRow
    undo?: VersionRow
    tag?: string
}

export function Overview() {
    const visible = usePrivateVisible()
    // 私密范围变化时同步丢弃整份首页快照（含最近添加、统计、详情及在途请求）。
    return <OverviewContent key={String(visible)} />
}

function OverviewContent() {
    const { cfg, refreshBadges } = useShell()
    const browserState = useBrowserConnection(cfg)
    const [importCount, setImportCount] = useState<number | null>(null)
    const [importStatus, setImportStatus] = useState<FirstImportStatus | null>(null)
    const [importError, setImportError] = useState('')
    const [importWatching, setImportWatching] = useState(false)
    const importing =
        importWatching ||
        importStatus?.phase === 'reading' ||
        importStatus?.phase === 'uploading' ||
        importStatus?.phase === 'organizing'
    const { go } = useRoute()
    const [stats, setStats] = useState<Stats | null>(null)
    const [health, setHealth] = useState<HealthReport | null>(null)
    const [report, setReport] = useState<LinkCheckReport | null>(null)
    const [versions, setVersions] = useState<VersionRow[] | null>(null)
    const [recent, setRecent] = useState<Bookmark[]>([])
    const [undoing, setUndoing] = useState<string | null>(null)
    const [detailVersion, setDetailVersion] = useState<VersionRow | null>(null)
    const undoingRef = useRef(false)
    const finishOnboarding = useCallback(() => {
        if (isMock() || !pairedBefore()) return
        void browserAction(cfg, 'onboarding-done').catch(() => undefined)
    }, [cfg])

    const request = useRef<AbortController | null>(null)
    const load = useCallback(() => {
        request.current?.abort()
        const controller = new AbortController()
        request.current = controller
        const { signal } = controller
        function apply<T>(receive: (value: T) => void) {
            return (value: T) => {
                if (!signal.aborted) receive(value)
            }
        }
        const startedAt = performance.now()
        const jobs = [
            fetchers.stats(cfg).then(apply(setStats)).catch(apply(() => setStats(null))),
            fetchers.healthReport(cfg).then(apply(setHealth)).catch(apply(() => setHealth(null))),
            fetchers.linkReport(cfg).then(apply(setReport)).catch(apply(() => setReport(null))),
            fetchers.versions(cfg, { limit: 20, signal })
                .then(apply(({ versions }: { versions: VersionRow[] }) => setVersions(versions)))
                .catch(apply(() => setVersions([]))),
            fetchers.bookmarks(cfg, { limit: 50 })
                .then(apply((list: Bookmark[]) =>
                    setRecent([...list].sort((a, b) => b.added_at.localeCompare(a.added_at)).slice(0, 6))))
                .catch(apply(() => setRecent([]))),
        ]
        void Promise.allSettled(jobs).then(results => {
            if (signal.aborted) return
            trackWebEvent(
                cfg,
                'operation_finished',
                {
                    kind: 'home_load',
                    ok: results.some(r => r.status === 'fulfilled'),
                    durationMs: Math.min(600_000, Math.round(performance.now() - startedAt)),
                },
                'web',
            )
        })
    }, [cfg])
    useEffect(() => {
        load()
        return () => request.current?.abort()
    }, [load])
    useServerChanges(load)
    useEffect(() => {
        if (stats && stats.total > 0) finishOnboarding()
    }, [stats, finishOnboarding])
    useEffect(() => {
        if (!stats || stats.total > 0 || browserState !== 'connected' || isMock()) {
            setImportCount(null)
            return
        }
        let active = true
        void browserAction(cfg, 'import-preview')
            .then(result => {
                if (active) setImportCount((result as FirstImportPreview).count)
            })
            .catch(() => {
                if (active) setImportCount(null)
            })
        void browserAction(cfg, 'import-status')
            .then(result => {
                if (active) setImportStatus(result as FirstImportStatus)
            })
            .catch(() => undefined)
        return () => {
            active = false
        }
    }, [browserState, cfg, stats])
    useEffect(() => {
        if (!importing) return
        const timer = window.setInterval(() => {
            void browserAction(cfg, 'import-status')
                .then(result => {
                    const next = result as FirstImportStatus
                    setImportStatus(next)
                    if (next.phase === 'done' || next.phase === 'error') {
                        setImportWatching(false)
                        if (next.phase === 'error') setImportError(next.error || '导入未完成，请重试。')
                        load()
                    }
                })
                .catch(err => setImportError(err instanceof Error ? err.message : '无法读取导入进度'))
        }, 800)
        return () => window.clearInterval(timer)
    }, [cfg, importing, load])
    const startImport = async () => {
        setImportError('')
        try {
            const next = (await browserAction(cfg, 'import-start')) as FirstImportStatus
            setImportStatus(next)
            setImportWatching(next.phase !== 'done' && next.phase !== 'error')
            if (next.phase === 'done' || next.phase === 'error') {
                if (next.phase === 'error') setImportError(next.error || '导入未完成，请重试。')
                load()
            }
        } catch (err) {
            setImportError(err instanceof Error ? err.message : '无法开始导入')
        }
    }

    /** 撤销某次自动整理（生成新版本；已经改动的条目会恢复到整理前的位置） */
    const rollback = async (v: VersionRow) => {
        if (undoingRef.current || v.canRevert === false) return
        undoingRef.current = true
        setUndoing(v.id)
        try {
            const r = await apiCall<{ reversed: number; pending?: boolean }>(cfg, `/organize/rollback/${v.id}`, {
                method: 'POST',
                headers: privateHeaders(),
            })
            if (r.pending) toast.info('已请求停止这次整理并撤销，稍后会在这里更新')
            else if (r.reversed > 0) tidyNotify.ok(`已撤销 ${r.reversed} 项（生成新版本，历史未删除）`)
            else toast.info('条目已有其他改动，本次没有覆盖')
            load()
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
        } catch (e) {
            toast.err(`撤销失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            undoingRef.current = false
            setUndoing(null)
        }
    }

    const dead = health?.dead ?? 0
    const calm = dead === 0

    // 自动动态 = 产品最近做的事（整理版本 + 体检标注），全部是「已完成」，不是待办
    const feed: FeedItem[] = []
    for (const v of versions ?? []) {
        feed.push({
            key: v.id,
            time: timeAgo(v.created_at),
            text: versionHeadline(v),
            version: v,
            undo: v.reverted === 0 && v.canRevert !== false ? v : undefined,
        })
    }
    if (feed.length < 4 && dead > 0 && report) {
        feed.push({
            key: 'dead',
            time: timeAgo(report.created_at),
            text: `检测发现 ${dead} 个失效链接，已标注并保留快照`,
            tag: '已标注',
        })
    }
    const feedSlice = feed.slice(0, 4)
    const showWelcome = Boolean(stats && stats.total === 0 && importStatus?.phase !== 'done')
    const showWelcomeResult = importStatus?.phase === 'done'

    if (showWelcome) {
        return (
            <PageScroll>
                <section className="mx-auto max-w-xl py-10 text-center" data-testid="empty-guide">
                    <BookmarkIcon className="text-primary mx-auto size-10" aria-hidden />
                    <h1 className="mt-4 text-[22px] font-bold tracking-tight">欢迎使用{PRODUCT_NAME}</h1>
                    <p className="text-muted-foreground mt-2 text-sm leading-7">
                        集中管理书签，随时收藏、整理和查找。先把本机书签收进来，大约 1 分钟。
                    </p>
                    <div className="bg-muted/50 mt-8 rounded-xl px-6 py-7">
                        <p className="text-sm font-semibold">
                            {browserState === 'connected' ? '导入本机书签' : '先连接当前浏览器'}
                        </p>
                        <p className="text-muted-foreground mt-2 text-sm leading-7">
                            {browserState === 'connected'
                                ? importCount !== null
                                    ? `检测到本机可导入 ${importCount.toLocaleString()} 条。导入后会保留浏览器原来的目录。`
                                    : '正在读取本机可导入条数。'
                                : '连接后就可以直接导入本机书签，不必先导出文件。'}
                        </p>
                        {importing && importStatus && (
                            <p className="text-muted-foreground mt-4 text-sm" role="status">
                                {`正在导入 ${Math.min(importStatus.imported + importStatus.skipped + importStatus.invalid, importStatus.total).toLocaleString()} / ${importStatus.total.toLocaleString()} 条`}
                            </p>
                        )}
                        {importError && (
                            <p className="mt-4 text-sm text-red-600" role="alert">
                                {importError}
                            </p>
                        )}
                        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
                            {browserState === 'connected' && (
                                <Button disabled={importing || importCount === 0} onClick={() => void startImport()}>
                                    {importing
                                        ? '正在导入…'
                                        : importCount
                                          ? `导入本机 ${importCount.toLocaleString()} 条`
                                          : '导入本机书签'}
                                </Button>
                            )}
                            {browserState !== 'connected' && browserState !== 'checking' && (
                                <Button onClick={() => go('settings', {}, 'browser')}>连接浏览器</Button>
                            )}
                        </div>
                    </div>
                    <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                        <Button variant="outline" onClick={() => go('bookmarks', { add: '1' })}>
                            添加第一个书签
                        </Button>
                        <Button variant="outline" onClick={() => go('settings', {}, 'data')}>
                            从文件导入
                        </Button>
                    </div>
                </section>
            </PageScroll>
        )
    }

    return (
        <PageScroll>
            {/* 问候 */}
            <header className="mb-6">
                <h1 className="text-[22px] font-bold tracking-tight">{greeting()}</h1>
                <p className="text-muted-foreground mt-1.5 text-sm">
                    {todayLabel()}
                    {stats && (
                        <>
                            {' · '}共 {stats.total.toLocaleString()} 条书签
                            {' · '}
                            {stats.folders.toLocaleString()} 个目录
                        </>
                    )}
                    {stats && dead > 0 ? (
                        <>
                            {' · '}
                            <button
                                type="button"
                                className="text-red-600 hover:underline dark:text-red-400"
                                onClick={() => go('bookmarks', { status: 'dead' })}
                            >
                                {dead} 个失效
                            </button>
                        </>
                    ) : calm && stats ? (
                        '，一切正常'
                    ) : null}
                </p>
            </header>

            {showWelcomeResult && importStatus && (
                <section className="bg-muted/50 mb-8 rounded-xl px-6 py-7 text-center" data-testid="import-result">
                    <CircleCheck className="text-primary mx-auto size-8" aria-hidden />
                    <h2 className="mt-3 text-lg font-bold">已经帮你导入好了</h2>
                    <p className="text-muted-foreground mt-2 text-sm leading-7">
                        入库 {importStatus.imported.toLocaleString()} 条
                        {importStatus.skipped ? `，跳过重复 ${importStatus.skipped.toLocaleString()} 条` : ''}
                        ，目录按浏览器原来的结构保留。
                    </p>
                </section>
            )}

            {/* 自动化承诺：产品在替你盯着，不是你在盯产品 */}
            <div className="text-muted-foreground mb-8 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
                <span className="inline-flex items-center gap-1.5">
                    <Sparkles className="text-primary size-3.5" /> 收纳盒自动归位
                </span>
                <span className="inline-flex items-center gap-1.5">
                    <Link2 className="text-primary size-3.5" /> 失效链接检测
                </span>
                <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck className="text-primary size-3.5" /> 隐私域名强制保护
                </span>
                <span className="inline-flex items-center gap-1.5">
                    <BookmarkIcon className="text-primary size-3.5" /> 内容自动入资料库
                </span>
                <button
                    className="hover:text-foreground inline-flex items-center gap-1 hover:underline"
                    onClick={() => go('bookmarks')}
                    title="查看与调整自动化行为"
                >
                    管理 →
                </button>
            </div>

            {/* AI 动态：已经做了什么（全部可撤销），不是待办清单 */}
            <section className="home-section">
                <h2 className="home-section-title">最近的自动动态</h2>
                {versions === null ? (
                    <div className="space-y-2 py-2">
                        {Array.from({ length: 3 }).map((_, i) => (
                            <div key={i} className="flex items-center gap-3 py-2.5">
                                <Skeleton className="h-3 w-16 shrink-0" />
                                <Skeleton className="h-3.5 flex-1" />
                                <Skeleton className="h-4 w-14 shrink-0 rounded-full" />
                            </div>
                        ))}
                    </div>
                ) : feedSlice.length === 0 ? (
                    <p className="text-muted-foreground py-2 text-sm leading-relaxed">
                        <CircleCheck aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 一切正常。AI
                        收纳盒会自动归位。失效检测和合并重复在书签库里发起，做完的结果会出现在这里，随时可撤销。
                    </p>
                ) : (
                    <ul>
                        {feedSlice.map((item, index) => (
                            <Fragment key={item.key}>
                                <li className="data-row list-row text-sm">
                                    <span className="text-muted-foreground/60 w-16 shrink-0 text-xs">
                                        {item.time}
                                    </span>
                                    {item.version ? (
                                        <VersionFeedPreview
                                            version={item.version}
                                            onOpen={() => setDetailVersion(item.version!)}
                                        />
                                    ) : (
                                        <span className="min-w-0 flex-1 truncate">{item.text}</span>
                                    )}
                                    {item.tag && (
                                        <span className="text-muted-foreground shrink-0 text-[11px]">
                                            {item.tag}
                                        </span>
                                    )}
                                    {item.undo && (
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            className="size-7 shrink-0 p-0"
                                            disabled={undoing !== null}
                                            onClick={() => void rollback(item.undo!)}
                                            aria-label={`撤销：${item.text}`}
                                            title={VERSION_UNDO_HINT}
                                        >
                                            <RotateCcw
                                                className={cn(undoing === item.undo.id && 'animate-spin')}
                                                aria-hidden="true"
                                            />
                                        </Button>
                                    )}
                                </li>
                                {index < feedSlice.length - 1 && (
                                    <li aria-hidden="true" className="border-border/40 mx-1 border-t" />
                                )}
                            </Fragment>
                        ))}
                    </ul>
                )}
            </section>

            <OrganizeVersionDetailDialog
                version={detailVersion}
                open={detailVersion !== null}
                onOpenChange={open => {
                    if (!open) setDetailVersion(null)
                }}
                onUndone={load}
            />

            {/* 最近添加：内容浏览，不是任务 */}
            {recent.length > 0 && (
                <section className="home-section">
                    <div className="mb-2 flex items-center justify-between gap-3">
                        <h2 className="home-section-title mb-0">最近添加</h2>
                        <button
                            className="text-muted-foreground hover:text-foreground text-xs hover:underline"
                            onClick={() => go('bookmarks')}
                        >
                            全部书签 →
                        </button>
                    </div>
                    <div className="grid grid-cols-1 gap-x-10 sm:grid-cols-2">
                        {recent.map(b => (
                            <button
                                key={b.id}
                                className="data-row list-row w-full gap-2.5 text-left transition-colors"
                                title="在书签库中查看"
                                onClick={() => {
                                    void fetchers.recordBookmarkClick(cfg, b.id)
                                    go('bookmarks', { folderId: b.folder_id, q: b.title })
                                }}
                            >
                                <SiteIcon title={b.title} url={b.url_canonical} faviconUrl={b.favicon_url} size="sm" />
                                <span className="min-w-0 flex-1 truncate text-[13px]">
                                    {b.is_private === 1 && <span className="mr-0.5 text-xs"><ShieldCheck aria-hidden size={14} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /></span>}
                                    {b.title}
                                </span>
                                <span className="text-muted-foreground/60 shrink-0 text-[11px]">
                                    {timeAgo(b.added_at)}
                                </span>
                            </button>
                        ))}
                    </div>
                </section>
            )}

            {/* 安静的事实行 */}
            <p className="text-muted-foreground/60 mt-8 text-xs">
                {stats && `共 ${stats.total.toLocaleString()} 条书签 · ${stats.folders} 个目录`}
                {health && ` · 快照 ${health.snapshotUsageMb} MB`}
                {report && ` · 上次体检 ${report.created_at.slice(0, 10)}`}
            </p>
        </PageScroll>
    )
}
