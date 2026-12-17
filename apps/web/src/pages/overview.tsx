import { BrowserGuide } from '@/components/browser-connection'
/**
 * 今天（首页）：不是工作台，是「产品已经替你做了什么」的安静回执。
 * 哲学：产品了解用户、自动处理（D27 收纳盒默认全自动 + 直接生效可撤销）；
 * 首页只汇报自动处理的动态（可撤销）与内容（最近添加），绝不给用户派任务。
 */
import { usePrivateVisible } from '@/lib/use-private-visible'
import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { CircleCheck, ShieldCheck, RotateCcw, X } from 'lucide-react'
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
import { isGuideDismissed, setGuideDismissed as persistGuideDismissed } from '@/lib/guide-dismiss'
import { cn } from '@/lib/utils'

interface FeedItem {
    key: string
    time: string
    text: string
    version?: VersionRow
    undo?: VersionRow
    tag?: string
}

function GuideStep({
    n,
    title,
    desc,
    done,
    onClick,
}: {
    n: number
    title: string
    desc: string
    done: boolean
    onClick?: () => void
}) {
    const inner = (
        <>
            <span
                className={cn(
                    'flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold',
                    done ? 'bg-emerald-500/15 text-emerald-600' : 'bg-primary/10 text-primary',
                )}
            >
                {done ? <CircleCheck size={14} aria-hidden /> : n}
            </span>
            <span className="min-w-0 flex-1">
                <span className="block text-[13px] font-medium">{title}</span>
                <span className="text-muted-foreground block text-xs">{desc}</span>
            </span>
            {onClick && <span className="text-muted-foreground text-xs">去 →</span>}
        </>
    )
    return (
        <li>
            {onClick ? (
                <button
                    className="hover:bg-background/80 flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors"
                    onClick={onClick}
                >
                    {inner}
                </button>
            ) : (
                <div className="flex items-center gap-2.5 px-2 py-1.5">{inner}</div>
            )}
        </li>
    )
}

export function Overview() {
    const visible = usePrivateVisible()
    // 私密范围变化时同步丢弃整份首页快照（含最近添加、统计、详情及在途请求）。
    return <OverviewContent key={String(visible)} />
}

function OverviewContent() {
    const { cfg, refreshBadges, currentUser, browserState } = useShell()
    const { go } = useRoute()
    const [stats, setStats] = useState<Stats | null>(null)
    const [health, setHealth] = useState<HealthReport | null>(null)
    const [report, setReport] = useState<LinkCheckReport | null>(null)
    const [versions, setVersions] = useState<VersionRow[] | null>(null)
    const [recent, setRecent] = useState<Bookmark[]>([])
    const [undoing, setUndoing] = useState<string | null>(null)
    const [detailVersion, setDetailVersion] = useState<VersionRow | null>(null)
    const undoingRef = useRef(false)
    // D143：空库首启引导——导航站完成态由既有事实派生；关闭标记按账号隔离
    const [navPublished, setNavPublished] = useState(false)
    const [guideDismissed, setGuideDismissed] = useState(() => isGuideDismissed(currentUser?.userId))
    useEffect(() => {
        setGuideDismissed(isGuideDismissed(currentUser?.userId))
    }, [currentUser?.userId])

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
            fetchers.navSites(cfg)
                .then(list => { if (!signal.aborted) setNavPublished(list.some(s => s.published === 1)) })
                .catch(apply(() => setNavPublished(false))),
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
    const suspect = health?.suspect ?? 0
    const calm = dead === 0 && suspect === 0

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
    if (feed.length < 4 && suspect > 0 && report) {
        feed.push({
            key: 'suspect',
            time: timeAgo(report.created_at),
            text: `${suspect} 条疑似失效（反爬拦截），按保守规则仅标注，不打扰你`,
            tag: '仅标注',
        })
    }
    const feedSlice = feed.slice(0, 4)

    return (
        <PageScroll>
            {/* 问候 */}
            <header className="pb-6 pt-1">
                <h1 className="text-[22px] font-bold tracking-tight">
                    {greeting()}
                </h1>
                <p className="text-muted-foreground mt-1.5 text-sm">
                    {todayLabel()}
                    {stats && (
                        <>
                            {/* G：stats.total 是全库口径（含私密与已归档），比书签库默认视图大——用「共」明示范围 */}
                            {' · '}共 {stats.total.toLocaleString()} 条书签
                        </>
                    )}
                    {calm && stats ? '，一切正常' : ''}
                </p>
            </header>

            {cfg.token && browserState === 'missing' && currentUser?.userId && <BrowserGuide key={currentUser.userId} userId={currentUser.userId}/>}
            {/* 空库首启：主路径=添加第一条（规则模式，无需扩展/模型）；整理/发布/主页为可选 */}
            {stats && stats.total === 0 && !guideDismissed && (
                <section className="bg-muted/40 mb-8 rounded-xl px-4 py-3.5" data-testid="empty-guide">
                    <div className="mb-2 flex items-start justify-between gap-3">
                        <div>
                            <p className="text-sm font-semibold">先收进第一条链接</p>
                            <p className="text-muted-foreground mt-0.5 text-xs">
                                无需扩展或 AI 模型——规则引擎会建议目录；未选目录时先落收纳盒，后台自动归位。
                            </p>
                        </div>
                        <Button
                            variant="ghost"
                            size="xs"
                            className="size-7 shrink-0 p-0"
                            aria-label="收起引导"
                            onClick={() => {
                                persistGuideDismissed(currentUser?.userId, true)
                                setGuideDismissed(true)
                            }}
                        >
                            <X className="size-3.5" />
                        </Button>
                    </div>
                    <div className="mb-2 flex flex-wrap gap-2">
                        <Button size="sm" onClick={() => go('bookmarks', { add: '1' })}>
                            添加第一个书签
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => go('settings', {}, 'data')}>
                            导入浏览器书签
                        </Button>
                    </div>
                    <ol className="space-y-0.5">
                        <GuideStep
                            n={1}
                            done={false}
                            title="添加第一个书签"
                            desc="打开添加表单；规则模式可立刻保存，不配模型也能用"
                            onClick={() => go('bookmarks', { add: '1' })}
                        />
                        <GuideStep
                            n={2}
                            done={false}
                            title="批量导入（可选）"
                            desc="浏览器导出 HTML 后，在「设置 → 数据」导入，保留映射目录"
                            onClick={() => go('settings', {}, 'data')}
                        />
                        <GuideStep
                            n={3}
                            done={(versions?.length ?? 0) > 0}
                            title="整理（可选）"
                            desc="有模型时可预览或直接整理；结果可撤销，跳过也不影响日常使用"
                            onClick={() => go('bookmarks')}
                        />
                        <GuideStep
                            n={4}
                            done={navPublished}
                            title="发布导航站 / 设主页（可选）"
                            desc="不会自动公开或开启同步；公开范围与密码在导航站页自行确认"
                            onClick={() => go('nav')}
                        />
                    </ol>
                </section>
            )}

            {/* 自动化承诺：产品在替你盯着，不是你在盯产品 */}
            <div className="text-muted-foreground mb-8 flex flex-wrap gap-x-6 gap-y-1.5 text-xs">
                <span className="flex items-center gap-1.5">
                    <span className="bg-emerald-500 size-1.5 rounded-full" />
                    收纳盒自动归位
                </span>
                <span className="flex items-center gap-1.5">
                    <span className="bg-emerald-500 size-1.5 rounded-full" />
                    失效链接自动检测
                </span>
                <span className="flex items-center gap-1.5">
                    <span className="bg-emerald-500 size-1.5 rounded-full" />
                    隐私域名强制保护
                </span>
                <span className="flex items-center gap-1.5">
                    <span className="bg-emerald-500 size-1.5 rounded-full" />
                    内容自动入资料库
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
            <section className="mb-9">
                <h2 className="mb-1 text-sm font-semibold">最近的自动动态</h2>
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
                    <p className="text-muted-foreground bg-muted/50 rounded-xl px-4 py-5 text-sm leading-relaxed">
                        <CircleCheck aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 一切正常。AI
                        会在后台自动归位收纳盒、合并重复、定期体检——每一次自动处理都会出现在这里，随时可撤销。
                    </p>
                ) : (
                    <ul>
                        {feedSlice.map((item, index) => (
                            <Fragment key={item.key}>
                                <li className="data-row flex items-start gap-3 rounded-lg px-1 py-2.5 text-sm">
                                    <span className="text-muted-foreground/60 w-16 shrink-0 pt-0.5 text-xs">
                                        {item.time}
                                    </span>
                                    {item.version ? (
                                        <VersionFeedPreview
                                            version={item.version}
                                            onOpen={() => setDetailVersion(item.version!)}
                                        />
                                    ) : (
                                        <span className="min-w-0 flex-1">{item.text}</span>
                                    )}
                                    {item.tag && (
                                        <span className="border-border/60 text-muted-foreground shrink-0 rounded-full border px-2 py-0.5 text-[10.5px]">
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
                <section className="mb-9">
                    <div className="mb-1 flex items-center justify-between">
                        <h2 className="text-sm font-semibold">最近添加</h2>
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
                                className="hover:bg-accent/50 flex w-full items-center gap-2.5 px-1.5 py-1.5 text-left transition-colors"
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
            <p className="text-muted-foreground/60 text-xs">
                {stats && `共 ${stats.total.toLocaleString()} 条书签 · ${stats.folders} 个目录`}
                {health && ` · 快照 ${health.snapshotUsageMb} MB`}
                {report && ` · 上次体检 ${report.created_at.slice(0, 10)}`}
            </p>
        </PageScroll>
    )
}
