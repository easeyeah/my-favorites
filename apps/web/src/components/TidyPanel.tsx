/**
 * 整理能力分布：
 * - CheckupSection：失效检测（书签页「失效」标签页）——进度流 + 失效/疑似明细
 * - DupSection：重复书签（书签页「重复」标签页）——实时组明细 + 合并全部（D28：直接生效，7 天内版本可恢复；
 *   D109：清单每次现算，与合并同源）
 * - HistoryTrigger / HistorySection：版本历史——入口挂目录树底部「直接整理全部书签」下方（链接态开关，移动端在目录 chips 行），
 *   点击后右栏切换为历史时间线面板（整理的唯一安全面；版本历史撤销单个批次，整次撤销在整理记录）
 * - OrganizeAllButton：直接整理全部书签（D110）——入口挂目录树底部（移动端在目录 chips 行），
 *   点击即创建整库整理任务并打开任务弹窗（OrganizeTaskDialog），与目录整理同一流程；
 *   取代旧的同步全库重分类面板（ReorgSection 已下线）。归档/删除建议永不自动执行（红线③）。
 * - SensitiveButton / SensitiveSection：敏感内容旁路（D43）——入口挂目录树底部版本历史下方，
 *   点了就跑：命中项标私密 + 移入「私人收藏」，不再外发；版本历史可整批撤销。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
    CircleCheck,
    Camera,
    CheckCircle2,
    Copy,
    History,
    Loader2,
    Play,
    RotateCcw,
    ShieldOff,
    Sparkles,
    Square,
    TriangleAlert,
    X,
    Archive,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import {
    Btn,
    EmptyState,
    NumberedPagination,
    SiteIcon,
    fmtDate,
    hostOf,
    tidyNotify,
    timeAgo,
    toast,
} from '@/components/shared'
import { useShell } from '@/components/layout'
import { OrganizeVersionDetailDialog } from '@/components/organize-version-detail'
import { useServerChanges } from '@/lib/events'
import { VERSION_UNDO_HINT, versionFolderLabel, versionHeadline } from '@/lib/organize-version-copy'
import {
    ApiError,
    apiCall,
    fetchers,
    privateHeaders,
    type DupView,
    type LinkCheckStatus,
    type LinkCheckTaskView,
    type LinkSummary,
    type ProposalAction,
    type VersionRow,
} from '@/lib/api'
import { cn } from '@/lib/utils'

/** D27 act + undo：一次调用直接生效；actions 为只读明细（事后呈现，不承担确认职责） */
interface OrganizeRunResponse {
    sessionId: string
    status: 'applied' | 'answered'
    answer: string
    actions: ProposalAction[] | null
    versionId?: string
    applied?: number
}

/**
 * 失效检测区块（D105 后台任务化）：检测在服务端后台运行，本组件只做
 * 「启动 / 轮询进度快照 / 软停止」——切换页签、关闭管理台都不中断检测；
 * 范围跟随左侧选中目录（scopeFolderId='all' = 全部书签）。
 *
 * D108：这里展示的数字与可操作对象一律取**实时状态**（/maintenance/links/summary，与下方列表
 * 同口径同范围），库里任何变更后随门铃刷新。检测报告只是时点快照——书签被归档/删除后它不会变；
 * 曾直接拿它当「当前有多少失效」展示，页面写着「打不开 63 条——都列在下方」而下方一条都没有。
 */
export function CheckupSection({
    scopeFolderId,
    scopeFolderName,
    onSummary,
    onChecked,
}: {
    scopeFolderId: string | 'all'
    scopeFolderName: string
    /** 实时摘要回传父级：头部计数、分组计数、空态文案与本区同源 */
    onSummary?: (s: LinkSummary) => void
    onChecked?: () => void
}) {
    const { cfg, refreshBadges, connected } = useShell()
    const [summary, setSummary] = useState<LinkSummary | null>(null)
    const [task, setTask] = useState<LinkCheckTaskView | null>(null)
    const [recent, setRecent] = useState<LinkCheckStatus['recent']>([])
    const [starting, setStarting] = useState(false)
    const [archivingDead, setArchivingDead] = useState(false)
    const [archivingOld, setArchivingOld] = useState(false)
    const prevStatus = useRef<string | null>(null)
    const scopeFolder = scopeFolderId === 'all' ? null : scopeFolderId
    // 父级传的是内联回调：用 ref 持有，避免依赖它们的 effect / useCallback 每次渲染都变身份
    const onSummaryRef = useRef(onSummary)
    onSummaryRef.current = onSummary
    const onCheckedRef = useRef(onChecked)
    onCheckedRef.current = onChecked

    const loadSummary = useCallback(async () => {
        try {
            const s = await fetchers.linkSummary(cfg, scopeFolder ?? undefined)
            setSummary(s)
            onSummaryRef.current?.(s)
        } catch {
            // 摘要暂不可得时保留旧值（不影响检测与列表）
        }
    }, [cfg, scopeFolder])

    useEffect(() => {
        void loadSummary()
    }, [loadSummary])
    // 库里任何变更（行内归档/删除、检测写回、其它端改动）后摘要跟着刷新——与顶栏角标同一门铃
    useServerChanges(() => void loadSummary(), connected)

    const refreshStatus = useCallback(async () => {
        try {
            const st = await fetchers.linkStatus(cfg)
            setTask(st.task)
            setRecent(st.recent ?? [])
        } catch {
            // 状态暂不可得时保留旧快照（后台任务不受页面影响）
        }
    }, [cfg])

    const active = task?.status === 'running' || task?.status === 'stopping'

    // 挂载即取快照；任务在途期间 2s 轮询（进度真相在服务端，回来就能看到）
    useEffect(() => {
        void refreshStatus()
    }, [refreshStatus])
    useEffect(() => {
        if (!active) return
        const h = setInterval(() => void refreshStatus(), 2000)
        return () => clearInterval(h)
    }, [active, refreshStatus])

    // 运行→终态迁移：完成反馈只在本组件亲眼观察到时提示一次（重新挂载看到终态不再打扰）
    useEffect(() => {
        const status = task?.status ?? null
        const prev = prevStatus.current
        prevStatus.current = status
        if (!status || !prev || status === prev) return
        if (prev !== 'running' && prev !== 'stopping') return
        if (status === 'done') {
            const t = task!
            toast.ok(
                t.dead === 0 && t.suspect === 0
                    ? `检测完成：${t.checked} 条全部正常`
                    : `检测完成：失效 ${t.dead}、疑似 ${t.suspect}（已在下方标注）`,
            )
        } else if (status === 'stopped') {
            toast.info(`检测已停止：已检 ${task?.checked ?? 0}/${task?.total ?? 0} 条，已检部分的结果已保留`)
        }
        void loadSummary()
        refreshBadges()
        onCheckedRef.current?.()
    }, [task, loadSummary, refreshBadges])

    const dead = summary?.dead ?? 0
    const suspect = summary?.suspect ?? 0
    const invalidTotal = dead + suspect
    const lastCheck = summary?.lastCheck ?? null
    const archiveCandidates = summary?.archiveCandidates ?? []

    const startCheckup = async () => {
        if (starting || active) return
        setStarting(true)
        try {
            const r = await fetchers.linkStart(cfg, scopeFolder)
            setTask(r.task)
            if (r.existing) toast.info(`已有检测在进行（范围：${r.task.scope_label}）——下面是它的实时进度`)
        } catch (e) {
            toast.err(`无法开始检测：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setStarting(false)
        }
    }

    const stopCheckup = async () => {
        try {
            const r = await fetchers.linkStop(cfg)
            if (r.task) setTask(r.task)
        } catch (e) {
            toast.err(`停止失败：${e instanceof Error ? e.message : String(e)}`)
        }
    }

    /**
     * 一键归档范围内全部确认失效书签（D108）：服务端按**当下库里的状态**取数——不依赖检测报告快照，
     * 也不受下方列表「已加载几页」限制；软归档可在「已归档」恢复，疑似项不参与（未必真失效）。
     */
    const archiveDead = async () => {
        if (archivingDead || dead === 0) return
        setArchivingDead(true)
        try {
            const r = await apiCall<{ archived: number }>(cfg, '/bookmarks/archive-dead', {
                method: 'POST',
                body: JSON.stringify({ folderId: scopeFolder }),
            })
            if (r.archived > 0) tidyNotify.ok(`已归档 ${r.archived} 条失效书签——可在「已归档」标签随时恢复`)
            else toast.info('没有需要归档的失效书签（可能刚刚已被处理）')
            await loadSummary()
            refreshBadges()
            onCheckedRef.current?.()
        } catch (e) {
            toast.err(`归档失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setArchivingDead(false)
        }
    }

    // 原型 14：归档建议清单（实时取「两年前收藏且非置顶」；永不自动执行——一键归档由用户点，红线③）
    const archiveAll = async () => {
        if (archivingOld || archiveCandidates.length === 0) return
        setArchivingOld(true)
        let ok = 0
        let failed = 0
        for (const c of archiveCandidates) {
            try {
                await apiCall(cfg, `/bookmarks/${c.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ status: 'archived' }),
                })
                ok++
            } catch {
                failed++ // 单条失败不中断（条目可能刚被删除）；候选是实时清单，刷新后自动消失
            }
        }
        setArchivingOld(false)
        if (ok > 0) {
            tidyNotify.ok(
                `已归档 ${ok} 条${failed > 0 ? `，${failed} 条未成功（可能刚被删除）` : ''}——软归档可恢复，历史不删`,
            )
        } else {
            toast.err('归档未成功：这些条目可能已被删除或移动')
        }
        void loadSummary()
        refreshBadges()
        onCheckedRef.current?.()
    }

    const copySummary = () => {
        if (!summary) return
        const lines = [
            `my-favorites 维护摘要（${new Date().toLocaleDateString('zh-CN')}）`,
            `确认失效 ${dead} 条 · 疑似失效 ${suspect} 条（反爬 / 限流 / 登录墙拦截，仅标注）`,
            lastCheck ? `最近一次检测 ${fmtDate(lastCheck.at)}，共检 ${lastCheck.checked} 条` : '尚未检测过',
        ]
        void navigator.clipboard.writeText(lines.join('\n')).then(() => toast.ok('本周摘要已复制'))
    }

    return (
        <div className="mb-4 space-y-2 px-3">
            <div>
                <Btn
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => void startCheckup()}
                    disabled={starting || active}
                >
                    {starting || active ? <Loader2 className="size-3 animate-spin" /> : <Play className="size-3" />}
                    {active ? '检测中…' : scopeFolderId === 'all' ? '检测全部书签' : `检测「${scopeFolderName}」`}
                </Btn>
                {active && (
                    <Btn className="ml-1.5 h-7 gap-1 px-2.5 text-xs" onClick={() => void stopCheckup()}>
                        <Square className="size-3" /> 停止检测
                    </Btn>
                )}
                {!active && summary && (
                    <Btn className="ml-1.5 h-7 gap-1 px-2.5 text-xs" onClick={copySummary}>
                        <Copy className="size-3" /> 复制本周摘要
                    </Btn>
                )}
                {!active && dead > 0 && (
                    <Btn
                        className="ml-1.5 h-7 gap-1 px-2.5 text-xs"
                        onClick={() => void archiveDead()}
                        disabled={archivingDead}
                    >
                        {archivingDead ? <Loader2 className="size-3 animate-spin" /> : <Archive className="size-3" />}
                        {archivingDead ? '归档中…' : `一键归档失效（${dead}）`}
                    </Btn>
                )}
            </div>
            {active && task && (
                <div className="bg-accent/40 space-y-3 rounded-xl p-3">
                    <div className="flex items-center justify-between text-sm">
                        <span className="text-sm font-medium tabular">
                            {task.checked}/{task.total || '…'} 条已检查 · 范围「{task.scope_label}」
                            {task.status === 'stopping' && '（停止中…）'}
                        </span>
                        <span className="flex gap-1.5">
                            <Badge variant="success">正常 {task.normal}</Badge>
                            <Badge variant="warning">疑似 {task.suspect}</Badge>
                            <Badge variant="destructive">失效 {task.dead}</Badge>
                            {task.skipped > 0 && <Badge variant="outline">跳过 {task.skipped}</Badge>}
                        </span>
                    </div>
                    <Progress value={task.total > 0 ? Math.round((task.checked / task.total) * 100) : 0} />
                    <ul className="space-y-1 text-xs">
                        {recent.map((it, i) => (
                            <li key={`${it.title}-${it.host}-${i}`} className="flex items-center justify-between gap-2">
                                <span className="min-w-0 flex-1 truncate">
                                    {it.verdict === 'dead' ? (
                                        <TriangleAlert className="text-destructive inline size-3.5" />
                                    ) : it.verdict === 'suspect' ? (
                                        <TriangleAlert className="text-amber-500 inline size-3.5" />
                                    ) : (
                                        <CheckCircle2 className="text-emerald-500 inline size-3.5" />
                                    )}{' '}
                                    {it.title}
                                </span>
                                <Badge
                                    variant={
                                        it.verdict === 'dead'
                                            ? 'destructive'
                                            : it.verdict === 'suspect'
                                              ? 'warning'
                                              : 'success'
                                    }
                                    className="shrink-0"
                                >
                                    {it.verdict === 'dead' ? '失效' : it.verdict === 'suspect' ? '疑似' : '正常'}
                                </Badge>
                            </li>
                        ))}
                    </ul>
                    <p className="text-muted-foreground text-[11px]">
                        检测在服务端后台运行——切换页面、关闭管理台都不会中断，回来自动继续显示进度。
                    </p>
                </div>
            )}
            {task?.status === 'stopped' && (
                <p className="text-muted-foreground text-xs">
                    上次检测已停止：已检 {task.checked}/{task.total} 条（正常 {task.normal} · 疑似 {task.suspect} · 失效{' '}
                    {task.dead}
                    ）——已检部分的结果已标注在下方，可重新开始。
                </p>
            )}
            {task?.status === 'failed' && (
                <p className="text-destructive text-xs">检测任务失败：{task.error ?? '未知原因'}——可重新开始。</p>
            )}
            {/* 摘要行：数字 = 当前库里真实存在的失效/疑似（与下方列表同范围），不是某次检测的快照 */}
            {summary ? (
                <p className="text-muted-foreground px-1 text-xs">
                    {invalidTotal > 0 ? (
                        <>
                            打不开 <span className="text-foreground font-medium">{dead}</span> 条（确认失效）· 疑似{' '}
                            <span className="text-foreground font-medium">{suspect}</span> 条（被反爬 / 限流 /
                            登录墙挡住，未必真失效）——都列在下方
                            {lastCheck && ` · 最近一次检测 ${fmtDate(lastCheck.at)}，共检 ${lastCheck.checked} 条`}
                        </>
                    ) : lastCheck ? (
                        <>
                            当前没有失效或疑似的书签——最近一次检测 {fmtDate(lastCheck.at)}，共检 {lastCheck.checked} 条
                        </>
                    ) : (
                        <>还没检测过——点上方「检测」跑一遍</>
                    )}
                </p>
            ) : (
                !active && <p className="text-muted-foreground px-1 text-xs">摘要加载中…</p>
            )}
            {archiveCandidates.length > 0 && (
                <div className="rounded-xl border border-dashed p-3 text-xs">
                    <div className="flex items-center justify-between gap-2">
                        <span className="font-medium">
                            <Archive aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 归档建议清单（{archiveCandidates.length}）——两年前收藏，没有自动执行
                        </span>
                        <Btn
                            className="h-6 gap-1 px-2 text-[11px]"
                            onClick={() => void archiveAll()}
                            disabled={archivingOld}
                        >
                            {archivingOld ? '归档中…' : '一键全部归档'}
                        </Btn>
                    </div>
                    <ul className="divide-border/60 mt-1.5 divide-y">
                        {archiveCandidates.slice(0, 6).map(c => (
                            <li key={c.id} className="flex items-center justify-between gap-2 py-1.5">
                                <span className="min-w-0 flex-1 truncate">
                                    {c.title}
                                    {c.hasSnapshot && <span className="text-primary ml-1.5 text-[10px]"><Camera aria-hidden size={13} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /></span>}
                                </span>
                                <span className="text-muted-foreground shrink-0 text-[10px]">
                                    {c.added_at.slice(0, 10)} 收藏
                                </span>
                            </li>
                        ))}
                    </ul>
                    {archiveCandidates.length > 6 && (
                        <p className="text-muted-foreground mt-1 text-[10px]">…等 {archiveCandidates.length} 条</p>
                    )}
                    <p className="text-muted-foreground mt-1 text-[10px]">
                        归档 = 移入「已归档」，快照保留，随时恢复；彻底删除永远在你手里。
                    </p>
                </div>
            )}
        </div>
    )
}

/**
 * 重复书签区块（「重复」标签页）：组明细 + 合并全部（D28：一次调用直接生效，7 天内版本可恢复）。
 * D109：清单取**实时视图**（GET /maintenance/duplicates，与「合并全部」共用服务端同一实现）——
 * 页签列什么、合并就合什么。此前读落库的 duplicate_scan 报告快照，而全仓没有入口重新生成它：
 * 真实实例的快照停在 12 天前，合并后页签纹丝不动、新进的重复永远不出现。
 */
export function DupSection() {
    const { cfg, refreshBadges } = useShell()
    const [view, setView] = useState<DupView | null>(null)
    const viewRef = useRef<DupView | null>(null)
    viewRef.current = view
    const [loadError, setLoadError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)

    const load = useCallback(async () => {
        try {
            setView(await fetchers.duplicates(cfg))
            setLoadError(null)
        } catch (e) {
            // 首次就失败 → 如实给出原因与重试（此前停在转圈）；后台校准失败 → 保留已有清单
            if (viewRef.current === null) setLoadError(e instanceof ApiError ? e.message : String(e))
        }
    }, [cfg])
    useEffect(() => {
        void load()
    }, [load])
    // D82：重复视图随门铃校准（外部删除/归档改变重复组）；失败保留旧清单，不回退加载态
    useServerChanges(() => {
        void load()
    })

    const groups = view?.suggestions ?? []

    /** 合并全部（D28：一次调用直接生效——保留最早收藏的一条，其余软归档，7 天内版本可恢复） */
    const mergeAll = async () => {
        if (busy) return
        setBusy(true)
        try {
            const r = await apiCall<OrganizeRunResponse>(cfg, '/organize/sessions', {
                method: 'POST',
                body: JSON.stringify({ message: '合并重复' }),
            })
            await load()
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
            if (r.status === 'applied' && (r.applied ?? 0) > 0) {
                tidyNotify.ok(`已合并 ${r.applied} 组重复，7 天内可在版本历史恢复`)
            } else {
                // 显式点击的结果必须看得见：「无需合并」属于需要知道的事，不走可被静默档吞掉的成功提示
                toast.info('没有需要合并的重复书签（可能刚刚已被处理）')
            }
        } catch (e) {
            toast.err(`合并失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    // 首次加载失败：给出原因与重试，不停在转圈
    if (view === null && loadError) {
        return (
            <div className="mb-4">
                <EmptyState
                    icon={<TriangleAlert aria-hidden />}
                    title="重复书签加载失败"
                    hint={loadError}
                    action={
                        <Btn className="h-7 gap-1 px-2.5 text-xs" onClick={() => void load()}>
                            <RotateCcw className="size-3" /> 重试
                        </Btn>
                    }
                />
            </div>
        )
    }

    // 视图未返回时不闪「没有重复书签」空态
    if (view === null) {
        return (
            <div className="mb-4 flex items-center justify-center py-8">
                <Loader2 className="text-muted-foreground animate-spin" />
            </div>
        )
    }

    // 无重复：整个操作区替换为统一空态（无可执行动作就不显示按钮）
    if (groups.length === 0 && !busy) {
        return (
            <div className="mb-4">
                <EmptyState icon={<CircleCheck aria-hidden />} title="没有重复书签" hint="检测出重复的书签会出现在这里" />
            </div>
        )
    }

    return (
        <div className="mb-4 space-y-2 px-3">
            <div>
                <Btn
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => void mergeAll()}
                    disabled={busy || groups.length === 0}
                >
                    {busy ? <Loader2 className="size-3 animate-spin" /> : <Copy className="size-3" />} 合并全部
                </Btn>
            </div>
            <p className="text-muted-foreground text-xs">
                {groups.length > 0
                    ? `${groups.length} 组重复 · 保留最早收藏的一条，可在版本历史撤销`
                    : '正在刷新重复书签…'}
            </p>
            {groups.length > 0 && (
                <ul className="divide-border/60 divide-y">
                    {groups.map(g => (
                        <li key={g.keep} className="flex items-start gap-2.5 py-3">
                            <SiteIcon title={g.title} url={g.items.find(it => it.isKeep)?.url} size="sm" />
                            <div className="min-w-0 flex-1">
                                <div className="truncate text-[13px] font-medium">{g.title}</div>
                                <div className="text-muted-foreground/80 mt-0.5 space-y-0.5 text-[11px]">
                                    {g.items
                                        .filter(it => !it.isKeep)
                                        .map(it => (
                                            <p key={it.id} className="truncate">
                                                重复副本：{it.title}（{hostOf(it.url)}）
                                            </p>
                                        ))}
                                </div>
                            </div>
                            <Badge variant="warning" className="mt-0.5 shrink-0">
                                重复 {g.dupes.length + 1} 条
                            </Badge>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    )
}

/** 版本历史入口（目录树底部，重分类下方）：链接态视觉的开关；点击后右栏切换为历史面板 */
export function HistoryTrigger({
    mobile = false,
    active = false,
    onClick,
}: {
    mobile?: boolean
    active?: boolean
    onClick: () => void
}) {
    const { cfg } = useShell()
    const [count, setCount] = useState(0)

    const load = useCallback(() => {
        fetchers
            .versions(cfg)
            // G：角标用 total（全量计数）——此前取 versions.length（首窗口条数），版本超过一页就少报
            .then(r => setCount(r.total ?? r.versions.length))
            .catch(() => setCount(0))
    }, [cfg])

    useEffect(() => {
        load()
        const h = () => load()
        window.addEventListener('mf:versions-changed', h)
        return () => window.removeEventListener('mf:versions-changed', h)
    }, [load])

    const title = '整理的每一批都记为版本，可撤销单个批次——整理的唯一安全面；整次任务的撤销在「整理记录」里'
    return mobile ? (
        <button
            onClick={onClick}
            title={title}
            className={cn(
                'bg-muted/70 text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition-colors',
                active && 'bg-accent font-medium text-foreground',
            )}
        >
            <History className="size-3" /> 版本历史
            {count > 0 && <span className="text-[10px] opacity-70">{count}</span>}
        </button>
    ) : (
        <button
            onClick={onClick}
            title={title}
            className={cn(
                'text-muted-foreground/60 hover:text-foreground mt-1 flex w-full items-center gap-1.5 px-2 py-1 text-left text-[11px] transition-colors hover:underline',
                active && 'text-foreground font-medium',
            )}
        >
            <History className="size-3" /> 版本历史
            {count > 0 && (
                <span className={cn(active ? 'text-muted-foreground' : 'text-muted-foreground/50')}>· {count} 条</span>
            )}
        </button>
    )
}

/** 直接整理全部书签入口（D110，目录树底部 / 移动端目录 chips）：点击即创建整库整理任务并打开任务弹窗，
 *  与目录整理同一流程（进度、可停止、可撤销）；取代旧的同步全库重分类面板。
 *  撤销口径与实现一致：整次撤销（按批次逆序恢复整个任务）在「整理记录」的任务详情里；
 *  版本历史撤销的是单个批次版本。
 *  confirmLabel：同范围已有待评估预览时的误触确认——第一次点击先要求确认（§3.2），由页面传入 */
export function OrganizeAllButton({
    mobile = false,
    onClick,
    confirmLabel,
}: {
    mobile?: boolean
    onClick: () => void
    confirmLabel?: string
}) {
    const title =
        '直接整理全部书签：按内容重新规划目录并归位书签，内容页转入资料——立即生效、先整理先变动；只移动不删除，有进度、可停止；整理记录里可整次撤销，版本历史可撤销单个批次'
    return mobile ? (
        <TidyChip
            icon={Sparkles}
            label={confirmLabel ?? '直接整理全部书签'}
            title={confirmLabel ? '再点一次确认：这份方案尚未评估，直接整理会按方案改动书签（仍可撤销）' : title}
            onClick={onClick}
        />
    ) : (
        <button
            onClick={onClick}
            title={confirmLabel ? '再点一次确认：这份方案尚未评估，直接整理会按方案改动书签（仍可撤销）' : title}
            data-organize-all={confirmLabel ? 'confirm' : 'idle'}
            className="text-muted-foreground hover:bg-accent/50 hover:text-foreground mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors"
        >
            <Sparkles className={confirmLabel ? 'text-amber-500 size-3.5' : 'size-3.5'} />{' '}
            {confirmLabel ?? '直接整理全部书签'}
        </button>
    )
}

/** D43 敏感内容旁路入口（目录树底部、版本历史下方）：点击后右栏切换为旁路面板 */
export function SensitiveButton({
    mobile = false,
    active = false,
    onClick,
}: {
    mobile?: boolean
    active?: boolean
    onClick: () => void
}) {
    const title = '把敏感站点书签自动标私密并移入「私人收藏」——不再外发，可整批撤销'
    return mobile ? (
        <TidyChip icon={ShieldOff} label="敏感内容旁路" title={title} onClick={onClick} />
    ) : (
        <button
            onClick={onClick}
            title={title}
            className={cn(
                'text-muted-foreground hover:bg-accent/50 hover:text-foreground mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors',
                active && 'bg-accent/60 font-medium text-foreground',
            )}
        >
            <ShieldOff className="size-3.5" /> 敏感内容旁路
        </button>
    )
}

/**
 * D43 敏感内容旁路面板（右栏内容区）：点了就跑——供应商审核整包拒收会让整理整批失败，
 * 命中项标私密 + 移入「私人收藏」后不再外发；结果直显，可整批撤销，也可在书签库开「显示私密」逐条复核。
 */
interface SensitiveResult {
    marked: number
    scanned: number
    versionId: string
}

export function SensitiveSection({
    onClose,
    onApplied,
    onShowHistory,
}: {
    onClose: () => void
    onApplied: () => void
    onShowHistory: () => void
}) {
    const { cfg, refreshBadges } = useShell()
    const [busy, setBusy] = useState(false)
    const [undoing, setUndoing] = useState(false)
    const [result, setResult] = useState<SensitiveResult | null>(null)

    const runSweep = async () => {
        if (busy) return
        setBusy(true)
        try {
            const r = await apiCall<{ scanned: number; marked: number; versionId: string | null; folderName: string }>(
                cfg,
                '/tidy/sensitive',
                { method: 'POST' },
            )
            if (r.marked > 0 && r.versionId) {
                setResult({ marked: r.marked, scanned: r.scanned, versionId: r.versionId })
                tidyNotify.ok(`已标私密 ${r.marked} 条并移入「${r.folderName}」`)
                onApplied()
            } else {
                setResult(null)
                tidyNotify.ok('未发现需要旁路的敏感内容')
            }
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
        } catch (e) {
            toast.err(`旁路失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const undoBatch = async () => {
        if (!result || undoing) return
        setUndoing(true)
        try {
            const r = await apiCall<{ reversed: number }>(cfg, `/organize/rollback/${result.versionId}`, {
                method: 'POST',
                headers: privateHeaders(),
            })
            tidyNotify.ok(`已还原 ${r.reversed} 项——私密标记与目录都回到原样`)
            setResult(null)
            onApplied()
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
        } catch (e) {
            toast.err(`撤销失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setUndoing(false)
        }
    }

    return (
        <div>
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h3 className="text-base font-semibold tracking-tight">敏感内容旁路</h3>
                    <p className="text-muted-foreground mt-1 max-w-xl text-sm">
                        {result
                            ? `这一批 ${result.marked} 条已标私密并移入「私人收藏」——它们不再进入 AI 批次，随时可整批撤销。`
                            : '扫描整个书签库，把敏感站点自动标私密并移入「私人收藏」——不外发给 AI、不进公开导航站；不做道德判断，只做工程规避。'}
                    </p>
                </div>
                <button
                    onClick={onClose}
                    title="返回书签列表"
                    className="text-muted-foreground hover:bg-accent hover:text-foreground shrink-0 rounded-lg p-1.5 transition-colors"
                >
                    <X className="size-4" />
                </button>
            </div>

            {result ? (
                <div className="mt-5 flex flex-wrap items-center gap-3">
                    <Btn onClick={() => void undoBatch()} disabled={undoing || busy}>
                        {undoing ? <Loader2 className="animate-spin" /> : <RotateCcw />} 撤销这批
                    </Btn>
                    <Btn primary onClick={() => void runSweep()} disabled={busy || undoing}>
                        {busy ? <Loader2 className="animate-spin" /> : <ShieldOff />} 再扫一次
                    </Btn>
                    <p className="text-muted-foreground text-xs">
                        共扫描 <b className="text-foreground">{result.scanned}</b> 条 · 记录在
                        <button className="text-foreground hover:underline" onClick={onShowHistory}>
                            版本历史
                        </button>
                        ，可在书签库筛选行打开「显示私密」逐条复核
                    </p>
                </div>
            ) : (
                <>
                    <ul className="mt-5 space-y-1.5">
                        <li className="text-muted-foreground flex gap-2 text-[13px]">
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
                            标私密 + 移入「私人收藏」，只移动不删除（红线③），全程可撤销
                        </li>
                        <li className="text-muted-foreground flex gap-2 text-[13px]">
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
                            旁路后这些条目不再进入 AI 批次——整理/摘要不会再被供应商审核整包拒收
                        </li>
                        <li className="text-muted-foreground flex gap-2 text-[13px]">
                            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-amber-500" />
                            默认视图会隐藏私密项；在书签库筛选行打开「显示私密」即可复核与逐条还原
                        </li>
                    </ul>
                    <div className="mt-5">
                        <Btn primary onClick={() => void runSweep()} disabled={busy}>
                            {busy ? <Loader2 className="animate-spin" /> : <ShieldOff />}
                            {busy ? '正在扫描…' : '扫描并旁路'}
                        </Btn>
                    </div>
                </>
            )}
        </div>
    )
}

/** 版本历史面板（右栏内容区）：整理的唯一安全面；撤销单个批次恢复该批改动前的位置并记为新版本，历史永不删除（红线③） */
export function HistorySection({
    onClose,
    onApplied,
    onShowTaskRecords,
}: {
    onClose: () => void
    onApplied: () => void
    /** 指向「整理记录」的入口（整次任务撤销的唯一位置）；缺省时说明句不含跳转 */
    onShowTaskRecords?: () => void
}) {
    const { cfg, refreshBadges } = useShell()
    const [versions, setVersions] = useState<VersionRow[]>([])
    const [busy, setBusy] = useState(false)
    const [loading, setLoading] = useState(false)
    const [page, setPage] = useState(1)
    const [total, setTotal] = useState(0)
    const [error, setError] = useState('')
    const [detailVersion, setDetailVersion] = useState<VersionRow | null>(null)
    const request = useRef<AbortController | null>(null)
    const rollingBack = useRef(false)
    const pageSize = 10

    const load = useCallback(() => {
        request.current?.abort()
        const controller = new AbortController()
        request.current = controller
        setLoading(true)
        void fetchers
            .versions(cfg, { limit: pageSize, offset: (page - 1) * pageSize, signal: controller.signal })
            .then(r => {
                if (controller.signal.aborted) return
                setTotal(r.total ?? r.versions.length)
                const last = Math.max(1, Math.ceil((r.total ?? r.versions.length) / pageSize))
                if (page > last) setPage(last)
                else setVersions(r.versions)
                setError('')
            })
            .catch(e => {
                if (!controller.signal.aborted)
                    setError(`版本记录暂时未更新：${e instanceof Error ? e.message : String(e)}`)
            })
            .finally(() => {
                if (request.current === controller) setLoading(false)
            })
    }, [cfg, page])

    useEffect(() => {
        load()
        const h = () => load()
        window.addEventListener('mf:versions-changed', h)
        return () => {
            request.current?.abort()
            window.removeEventListener('mf:versions-changed', h)
        }
    }, [load])
    useServerChanges(load)

    async function rollback(v: VersionRow) {
        if (rollingBack.current || v.canRevert === false) return
        rollingBack.current = true
        setBusy(true)
        try {
            const r = await apiCall<{ reversed: number; pending?: boolean }>(cfg, `/organize/rollback/${v.id}`, {
                method: 'POST',
                headers: privateHeaders(),
            })
            if (r.pending) {
                // D92：任务仍在进行——已请求停止，撤销会在在途提交排空后执行（可在整理记录里查看）
                toast.info('已请求停止这次整理并撤销，稍后会在这里更新')
            } else if (r.reversed > 0) tidyNotify.ok(`已撤销 ${r.reversed} 项（生成新版本，历史永不删除）`)
            else toast.info('条目已有其他改动，本次没有覆盖')
            load()
            onApplied()
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
        } catch (e) {
            toast.err(`撤销失败：${e instanceof Error ? e.message : String(e)}`)
        } finally {
            rollingBack.current = false
            setBusy(false)
        }
    }

    return (
        <div>
            <div className="flex items-start justify-between gap-3">
                <div>
                    <h3 className="text-base font-semibold tracking-tight">版本历史</h3>
                    <p className="text-muted-foreground mt-1 max-w-xl text-sm">
                        {VERSION_UNDO_HINT}——撤销本身也记为新版本，历史永不删除。点「查看详情」可核对每条书签的去向与依据。
                        {onShowTaskRecords && (
                            <>
                                要撤销整次整理，去「
                                <button className="text-foreground hover:underline" onClick={onShowTaskRecords}>
                                    整理记录
                                </button>
                                」的任务详情里操作。
                            </>
                        )}
                    </p>
                </div>
                <button
                    onClick={onClose}
                    title="返回书签列表"
                    className="text-muted-foreground hover:bg-accent hover:text-foreground shrink-0 rounded-lg p-1.5 transition-colors"
                >
                    <X className="size-4" />
                </button>
            </div>

            {error && (
                <p className="text-muted-foreground mt-3 text-xs" role="status">
                    {error}
                </p>
            )}
            {versions.length === 0 ? (
                <p className="text-muted-foreground mt-6 text-sm">
                    {loading
                        ? '正在读取版本记录…'
                        : error
                          ? '记录读取失败，请稍后重试。'
                          : '还没有整理记录——自动归位或整理后，这里就会出现记录。'}
                </p>
            ) : (
                <div className="relative mt-5 pl-4" aria-busy={loading}>
                    <div className="bg-border absolute top-1 bottom-1 left-[5px] w-px" aria-hidden="true" />
                    <ol className="flex flex-col gap-3">
                        {versions.map((v, i) => (
                            <li key={v.id} className="relative">
                                <span
                                    aria-hidden="true"
                                    className={cn(
                                        'border-card absolute top-2 -left-4 size-2.5 rounded-full border-2',
                                        v.reverted > 0
                                            ? 'bg-muted-foreground/40'
                                            : i === 0 && page === 1
                                              ? 'bg-primary'
                                              : 'bg-primary/40',
                                    )}
                                />
                                <div
                                    className={cn(
                                        'data-row rounded-xl px-2 py-1.5',
                                        i === 0 && page === 1 && v.reverted === 0 && 'bg-primary/5',
                                    )}
                                >
                                    <p className="flex items-center gap-1.5 text-[13px] font-semibold">
                                        <span className="min-w-0 flex-1 truncate">{versionHeadline(v)}</span>
                                        {i === 0 && page === 1 && v.reverted === 0 && (
                                            <Badge className="px-1.5 py-0">最新</Badge>
                                        )}
                                    </p>
                                    <p className="text-muted-foreground mt-0.5 text-xs">
                                        {(v.visibleActionCount ?? v.actionCount)} 项可见 · {timeAgo(v.created_at)}
                                        {v.reverted > 0 && ' · 已撤销'}
                                    </p>
                                    {v.sample?.title && (
                                        <p className="text-muted-foreground mt-1 truncate text-xs">
                                            {v.sample.title}
                                            {v.sample.fromLabel && v.sample.toLabel
                                                ? ` · ${versionFolderLabel(v.sample.fromLabel)} → ${versionFolderLabel(v.sample.toLabel)}`
                                                : ''}
                                        </p>
                                    )}
                                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                                        <Btn size="xs" disabled={loading} onClick={() => setDetailVersion(v)}>
                                            查看详情
                                        </Btn>
                                        {v.reverted === 0 && v.canRevert !== false && (
                                            <Btn
                                                size="xs"
                                                disabled={busy || loading}
                                                onClick={() => void rollback(v)}
                                                title={`${VERSION_UNDO_HINT}；整次任务的撤销在「整理记录」里`}
                                            >
                                                {busy ? <Loader2 className="animate-spin" /> : <RotateCcw />}{' '}
                                                撤销这次处理
                                            </Btn>
                                        )}
                                        {v.reverted === 0 && v.canRevert === false && (
                                            <span className="text-muted-foreground text-[11px]">
                                                需开启显示私密后撤销
                                            </span>
                                        )}
                                    </div>
                                </div>
                            </li>
                        ))}
                    </ol>
                </div>
            )}
            <NumberedPagination
                page={page}
                total={total}
                pageSize={pageSize}
                onPageChange={setPage}
                disabled={loading || busy}
                label="版本历史分页"
            />
            <OrganizeVersionDetailDialog
                version={detailVersion}
                open={detailVersion !== null}
                onOpenChange={open => {
                    if (!open) setDetailVersion(null)
                }}
                onUndone={load}
            />
        </div>
    )
}

/** 功能按钮：圆角 pill，徽标琥珀色仅语义标注 */
function TidyChip({
    icon: Icon,
    label,
    badge,
    title,
    busy,
    disabled,
    onClick,
}: {
    icon: React.ComponentType<{ className?: string }>
    label: string
    badge?: string
    title?: string
    busy?: boolean
    disabled?: boolean
    onClick: () => void
}) {
    return (
        <button
            onClick={onClick}
            disabled={disabled || busy}
            title={title}
            className="bg-muted/60 hover:bg-accent text-foreground inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-55"
        >
            <Icon className="size-3.5" />
            {label}
            {badge && <span className="text-[10.5px] font-normal text-amber-600 dark:text-amber-400">{badge}</span>}
            {busy && <Loader2 className="size-3 animate-spin" />}
        </button>
    )
}
