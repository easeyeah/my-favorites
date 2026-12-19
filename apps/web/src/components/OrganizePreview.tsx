/**
 * 整理预览模式（《整理预览与准确率评估》v3 §3–§8）
 *
 * 预览 = 在书签库里直接看到「整理之后」的样子：左栏是整理后的目录树（拟新建带标记、条数「现在 → 之后」），
 * 点开任意目录看移入 / 保留 / 移出，逐条 👍👎、拟新建目录可改名或不建、转资料可整支保留为书签。
 * 「应用之前，不改动任何书签、目录与版本」——应用 = 按评估结论走既有提交阶段（不新增写路径）。
 *
 * 自备状态：不触碰 library.tsx 既有的列表 / 实时刷新状态机；预览条替换表头、本组件替换两栏正文。
 * UI 约束（§8）：主色 #4F46E5、zinc 中性色、bg-muted 浅底圆角条；目录级操作与评估按钮 size="xs" 纯图标
 * + aria-label；数据行 .data-row 整行 hover；行内信息位 ≤4（标题含次行站点 / 来源或去向 / 理由 / 评估）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
    ChevronDown,
    ChevronRight,
    Eye,
    FolderX,
    Layers,
    ListChecks,
    Pencil,
    ThumbsDown,
    ThumbsUp,
    Undo2,
    X,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Btn, NumberedPagination, toast } from '@/components/shared'
import { subscribeChanges, subscribeTasks } from '@/lib/events'
import { cn } from '@/lib/utils'
import {
    ApiError,
    fetchers,
    type AdminConfig,
    type OrganizePreviewItem,
    type OrganizePreviewNode,
    type OrganizePreviewTree,
    type OrganizeReadiness,
} from '@/lib/api'
import { approvalRate, isUnrootedOrganizeScope, taskReasonLabel } from '@/lib/organize-task'

const PAGE_SIZE = 25
type NodeView = 'in' | 'keep' | 'out'

/** 「只看有变化的目录」：没有移入 / 移出 / 新建 / 标记的目录剪掉，保留它们祖先以维持结构（§3.5） */
function pruneUnchanged(nodes: OrganizePreviewNode[]): OrganizePreviewNode[] {
    const out: OrganizePreviewNode[] = []
    for (const n of nodes) {
        const children = pruneUnchanged(n.children)
        const changed = n.kind !== 'folder' || n.plannedIn > 0 || n.plannedOut > 0 || n.rejected || n.belowThreshold
        if (changed || children.length > 0) out.push({ ...n, children })
    }
    return out
}

function findNode(nodes: OrganizePreviewNode[], key: string): OrganizePreviewNode | undefined {
    for (const n of nodes) {
        if (n.key === key) return n
        const hit = findNode(n.children, key)
        if (hit) return hit
    }
    return undefined
}

const countLabel = (n: OrganizePreviewNode): string => (n.now === n.after ? String(n.now) : `${n.now} → ${n.after}`)

export function OrganizePreview({
    cfg,
    taskId,
    onExit,
    onApplied,
    onChanged,
    onRepreview,
}: {
    cfg: AdminConfig
    taskId: string
    /** 退出预览（≠ 放弃）：回正常视图，预览保留为待评估 */
    onExit: () => void
    /** 应用后移交：页面关闭预览态、打开任务对话框看提交进度并刷新列表 */
    onApplied: (taskId: string) => void
    /** 放弃 / 应用后刷新页面数据 */
    onChanged: () => void
    /** D125：用新的大类数量重新预览（仅整库范围；生成新预览任务，旧预览自动取代） */
    onRepreview?: (count: number) => void
}) {
    const [data, setData] = useState<OrganizePreviewTree | null>(null)
    const [loadError, setLoadError] = useState<string | null>(null)
    const [selected, setSelected] = useState<string | null>(null)
    const [view, setView] = useState<NodeView>('in')
    const [page, setPage] = useState(1)
    const [items, setItems] = useState<OrganizePreviewItem[] | null>(null)
    const [itemsTotal, setItemsTotal] = useState(0)
    const [readiness, setReadiness] = useState<OrganizeReadiness | null>(null)
    const [spot, setSpot] = useState<{ items: OrganizePreviewItem[]; pool: number } | null>(null)
    const [expanded, setExpanded] = useState<Set<string>>(new Set())
    const [onlyChanged, setOnlyChanged] = useState<boolean | null>(null) // null = 未初始化（按范围定默认）
    /** D125 大类数量输入（library 范围；数据变化时与服务端回填值对齐） */
    const [countDraft, setCountDraft] = useState<string>('')
    useEffect(() => {
        if (data?.task.scope !== 'library') return
        const n = data.task.category_count && data.task.category_count >= 5 ? data.task.category_count : 8
        setCountDraft(String(n))
    }, [data?.task.scope, data?.task.category_count])
    const [renaming, setRenaming] = useState<{ key: string; value: string } | null>(null)
    const [confirmDiscard, setConfirmDiscard] = useState(false)
    const [busy, setBusy] = useState(false)
    const seq = useRef(0)

    const load = useCallback(
        (keepSelection = true) => {
            const mine = ++seq.current
            fetchers
                .organizePreview(cfg, taskId)
                .then(r => {
                    if (mine !== seq.current) return
                    setData(r)
                    setLoadError(null)
                    setExpanded(prev => {
                        if (prev.size > 0) return prev
                        const roots = new Set<string>()
                        for (const n of r.tree) roots.add(n.key)
                        return roots
                    })
                    setSelected(prev =>
                        keepSelection && prev && findNode(r.tree, prev) ? prev : (r.tree[0]?.key ?? null),
                    )
                    setOnlyChanged(prev => prev ?? isUnrootedOrganizeScope(r.task.scope))
                })
                .catch(e => {
                    if (mine !== seq.current) return
                    setLoadError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e))
                })
        },
        [cfg, taskId],
    )

    const loadReadiness = useCallback(() => {
        fetchers
            .organizeReadiness(cfg, taskId)
            .then(setReadiness)
            .catch(() => undefined)
    }, [cfg, taskId])

    useEffect(() => {
        load()
        loadReadiness()
        // 评估落库 bump revision → 任务门铃（刷新计数与当前节点）；书签变更 → 重取预览树（「现在」的条数可能变了）
        const unsubTask = subscribeTasks(id => {
            if (id === taskId) {
                load()
                loadReadiness()
            }
        })
        const unsubChanges = subscribeChanges(() => {
            load()
            loadReadiness()
        })
        return () => {
            unsubTask()
            unsubChanges()
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg, taskId])

    // ---- 当前选中节点与明细 ----
    const node =
        data && selected
            ? (findNode(data.tree, selected) ??
              findNode(data.outside, selected) ??
              (selected === data.materials.key ? data.materials : findNode(data.materials.children, selected)))
            : undefined
    const selectedNode = node ?? undefined

    useEffect(() => {
        if (!data || !selected || spot) return
        const controller = new AbortController()
        setItems(null)
        const effectiveView: NodeView = selectedNode?.rejected || selectedNode?.belowThreshold ? 'keep' : view
        fetchers
            .organizePreviewItems(cfg, taskId, selected, effectiveView, (page - 1) * PAGE_SIZE, controller.signal)
            .then(r => {
                if (controller.signal.aborted) return
                setItems(r.items)
                setItemsTotal(r.total)
                const last = Math.max(1, Math.ceil(r.total / PAGE_SIZE))
                if (page > last) setPage(last)
            })
            .catch(() => undefined)
        return () => controller.abort()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg, taskId, selected, view, page, data?.task.revision, spot])

    // ---- 操作 ----
    const withBusy = async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
        if (busy) return false
        setBusy(true)
        try {
            await fn()
            if (done) toast.ok(done)
            return true
        } catch (e) {
            toast.err(e instanceof ApiError ? e.message : `操作失败：${e instanceof Error ? e.message : String(e)}`)
            return false
        } finally {
            setBusy(false)
        }
    }

    const setVerdict = (itemId: string, verdict: 'ok' | 'wrong' | null): void => {
        void withBusy(async () => {
            await fetchers.organizeVerdict(cfg, taskId, itemId, verdict)
            load()
            loadReadiness()
            if (spot) {
                const s = await fetchers.organizePreviewSample(cfg, taskId)
                setSpot(s)
            }
        })
    }

    const patchNode = (key: string, patch: { name?: string; rejected?: boolean }, done: string): void => {
        void withBusy(async () => {
            await fetchers.organizePreviewNodePatch(cfg, taskId, key, patch)
            load()
            loadReadiness()
            toast.ok(done)
        })
    }

    /** 「不放进来」：现有目录的改写目标是它的计划复用节点 key（树上节点 key 是 f:<id>，方案 key 不同） */
    const keepOut = (): void => {
        const key = selectedNode?.planKey
        if (!key) return
        patchNode(key, { rejected: true }, '已标记不放进来：拟移入的条目将保留原位')
    }

    const toggleSkipConverts = (): void => {
        if (!data) return
        void withBusy(async () => {
            await fetchers.organizeReviewPatch(cfg, taskId, !data.skipConverts)
            load()
            loadReadiness()
        })
    }

    const apply = (): void => {
        void withBusy(async () => {
            await fetchers.organizeApply(cfg, taskId)
        }).then(ok => {
            if (!ok) return
            onApplied(taskId)
            onChanged()
        })
    }

    const discard = (): void => {
        void withBusy(async () => {
            await fetchers.organizeDiscard(cfg, taskId)
        }).then(ok => {
            if (!ok) return
            toast.ok('已放弃预览：零变更，方案不再保留')
            onExit()
            onChanged()
        })
    }

    const openSpot = (): void => {
        fetchers
            .organizePreviewSample(cfg, taskId)
            .then(setSpot)
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
    }

    // Esc = 退出预览（≠ 放弃）
    useEffect(() => {
        const onKey = (e: KeyboardEvent): void => {
            if (e.key === 'Escape' && !renaming) onExit()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [onExit, renaming])

    // ---- 派生 ----
    const staleTotal = readiness?.stale.reduce((a, b) => a + b.count, 0) ?? 0
    const rate = data ? approvalRate(data.verdict.ok, data.verdict.wrong) : null
    const treeShown = useMemo(
        () => (data && onlyChanged ? pruneUnchanged(data.tree) : (data?.tree ?? [])),
        [data, onlyChanged],
    )
    const outsideShown = useMemo(
        () => (data && onlyChanged ? pruneUnchanged(data.outside) : (data?.outside ?? [])),
        [data, onlyChanged],
    )

    if (loadError && !data) {
        return (
            <div className="bg-muted/50 rounded-xl px-4 py-8 text-center" data-preview-error>
                <p className="text-[13px] text-red-500">预览暂时读不到：{loadError}</p>
                <div className="mt-3 flex justify-center gap-2">
                    <Btn onClick={() => load(false)}>重试</Btn>
                    <Btn onClick={onExit}>退出预览</Btn>
                </div>
            </div>
        )
    }
    if (!data) {
        return (
            <div className="bg-muted/50 rounded-xl px-4 py-8 text-center" role="status">
                <p className="text-muted-foreground text-[13px]">正在读取预览方案…</p>
            </div>
        )
    }

    const scopeLabel =
        data.task.scope === 'library'
            ? '全部书签'
            : data.task.scope === 'selection'
              ? data.task.folder_name
              : `「${data.task.folder_name}」`
    const applicable = readiness?.applicable ?? data.summary.move + data.summary.convert
    const canApply = applicable > 0 && !readiness?.rootMissing
    // D125：服务端回填的大类数量（0 = 未指定 → 默认 8）
    const currentCount = data.task.category_count && data.task.category_count >= 5 ? data.task.category_count : 8
    const rerunCount = (): void => {
        const n = Math.trunc(Number(countDraft))
        if (!onRepreview || !Number.isFinite(n) || n < 5 || n > 15 || n === currentCount) return
        onRepreview(n)
    }

    return (
        <div data-organize-preview data-preview-task={taskId}>
            {/* ---- 预览条（替换表头）---- */}
            <div className="bg-muted/60 rounded-xl px-4 py-3" role="region" aria-label="整理预览">
                <div className="flex flex-wrap items-center gap-2">
                    <Eye className="text-primary size-4" />
                    <h2 className="text-lg font-bold" data-preview-title>
                        整理预览 · {scopeLabel}
                    </h2>
                    <Badge variant="outline" className="font-normal" data-preview-state>
                        待评估
                    </Badge>
                    <span className="ml-auto flex items-center gap-2">
                        {/* 预览条操作保持原尺寸（§8）；data-* 钩子要求透传，故用 ui Button（shared Btn 不透传自定义属性） */}
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={openSpot}
                            title={`从 ${data.verdict.pool} 条拟调整里随机抽 10 条核对`}
                            data-preview-spot
                        >
                            <ListChecks /> 随机抽检
                        </Button>
                        <Button
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() => {
                                if (confirmDiscard) {
                                    discard()
                                    return
                                }
                                setConfirmDiscard(true)
                                window.setTimeout(() => setConfirmDiscard(false), 4000)
                            }}
                            title="放弃后方案不再保留；重新预览会重新调用模型"
                            data-preview-discard
                            className={confirmDiscard ? 'text-destructive' : undefined}
                        >
                            <Undo2 /> {confirmDiscard ? '确认放弃？' : '放弃预览'}
                        </Button>
                        <Button
                            variant="outline"
                            size="sm"
                            onClick={onExit}
                            title="回正常视图；预览保留为待评估，随时可从树底找回（Esc 同义）"
                            data-preview-exit
                        >
                            <X /> 退出预览
                        </Button>
                        <Button
                            size="sm"
                            disabled={!canApply || busy}
                            onClick={apply}
                            title={
                                readiness?.rootMissing
                                    ? '来源目录已不存在，请重新预览'
                                    : applicable === 0
                                      ? readiness && staleTotal > 0
                                          ? '可应用的调整都已在停放期间变化，建议重新预览'
                                          : '没有可应用的调整——所有建议都被否决'
                                      : '按评估结论应用：被否决的条目保留原位；应用后可整次撤销'
                            }
                            data-preview-apply
                        >
                            应用整理{staleTotal > 0 ? `（排除 ${staleTotal} 条）` : ''}
                        </Button>
                    </span>
                </div>
                <p className="text-muted-foreground mt-1 text-xs" data-preview-promise>
                    这是整理后的样子：还没有移动书签，也没有创建目录。
                </p>
                <p className="mt-1 text-xs tabular" data-preview-summary>
                    拟移动 {data.summary.move} · 拟转资料 {data.summary.convert} · 保持 {data.summary.keep} · 拟新建{' '}
                    {data.summary.newFolders} 个目录 · 复用现有 {data.summary.reusedFolders} 个
                </p>
                {data.task.scope === 'library' && onRepreview && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1" data-preview-category-count>
                        <span className="text-muted-foreground text-xs">顶层大类</span>
                        {[6, 8, 12].map(n => (
                            <Button
                                key={n}
                                variant={Number(countDraft) === n ? 'default' : 'outline'}
                                size="sm"
                                disabled={busy}
                                onClick={() => {
                                    setCountDraft(String(n))
                                    if (currentCount !== n) onRepreview(n)
                                }}
                                title={`按 ${n} 个顶层大类重新编排（主题已缓存，不会重跑归纳）`}
                            >
                                {n}
                            </Button>
                        ))}
                        <input
                            type="number"
                            min={5}
                            max={15}
                            value={countDraft}
                            disabled={busy}
                            onChange={e => setCountDraft(e.target.value)}
                            onBlur={rerunCount}
                            onKeyDown={e => {
                                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
                            }}
                            aria-label="顶层大类数量"
                            className="border-input bg-background h-8 w-16 rounded-md border px-2 text-xs tabular"
                        />
                        <span className="text-muted-foreground text-xs">个（5–15）· 调整后重新编排</span>
                    </div>
                )}
                <p className="text-muted-foreground mt-0.5 text-xs tabular" data-preview-verdict>
                    已评 {data.verdict.ok + data.verdict.wrong} · 认可 {data.verdict.ok} · 不对 {data.verdict.wrong}
                    {rate ? (
                        <>
                            {' · '}抽检认可率约 {rate.pct}%（±{rate.half}%）
                        </>
                    ) : data.verdict.ok + data.verdict.wrong > 0 ? (
                        ' · 评满 20 条后显示认可率'
                    ) : null}
                </p>
                {readiness && staleTotal > 0 && (
                    <p className="mt-0.5 text-xs tabular" data-preview-readiness>
                        预计可应用 {readiness.applicable} 条 · 预览期间已变化 {staleTotal} 条（应用时将跳过）
                    </p>
                )}
                {readiness?.rootMissing && (
                    <p className="mt-0.5 text-xs text-red-500" data-preview-root-missing>
                        来源目录已不存在，请重新预览
                    </p>
                )}
            </div>

            {/* ---- 两栏：整理后的目录树 + 所选目录内容 ---- */}
            <div className="mt-4 grid gap-4 lg:grid-cols-[minmax(260px,340px)_1fr]">
                <div className="bg-muted/30 rounded-xl p-2" data-preview-tree>
                    <label className="text-muted-foreground flex items-center gap-1.5 px-2 py-1 text-xs">
                        <input
                            type="checkbox"
                            checked={onlyChanged ?? false}
                            onChange={e => setOnlyChanged(e.target.checked)}
                            data-preview-only-changed
                        />
                        只看有变化的目录
                    </label>
                    <TreePanel
                        roots={treeShown}
                        outside={outsideShown}
                        materials={data.materials}
                        expanded={expanded}
                        selected={selected}
                        renaming={renaming}
                        scope={data.task.scope}
                        skipConverts={data.skipConverts}
                        onToggle={key =>
                            setExpanded(prev => {
                                const next = new Set(prev)
                                if (next.has(key)) next.delete(key)
                                else next.add(key)
                                return next
                            })
                        }
                        onSelect={key => {
                            setSelected(key)
                            setView('in')
                            setPage(1)
                            setSpot(null)
                        }}
                        onRenameStart={(key, value) => setRenaming({ key, value })}
                        onRenameCommit={(key, name) => {
                            setRenaming(null)
                            if (name.trim() && name.trim() !== '')
                                patchNode(key, { name: name.trim() }, '已改名：应用时按新名称创建')
                        }}
                    />
                </div>
                <div className="min-w-0" data-preview-detail>
                    {spot ? (
                        <SpotPanel
                            spot={spot}
                            busy={busy}
                            onVerdict={setVerdict}
                            onMore={openSpot}
                            onClose={() => setSpot(null)}
                        />
                    ) : selectedNode ? (
                        <NodePanel
                            node={selectedNode}
                            view={view}
                            setView={v => {
                                setView(v)
                                setPage(1)
                            }}
                            items={items}
                            total={itemsTotal}
                            page={page}
                            setPage={setPage}
                            scope={data.task.scope}
                            skipConverts={data.skipConverts}
                            busy={busy}
                            onVerdict={setVerdict}
                            onRenameStart={value =>
                                selectedNode.kind === 'new' && setRenaming({ key: selectedNode.key, value })
                            }
                            onReject={done =>
                                selectedNode.kind === 'new' && patchNode(selectedNode.key, { rejected: true }, done)
                            }
                            onUnreject={() =>
                                selectedNode.kind === 'new' &&
                                patchNode(selectedNode.key, { rejected: false }, '已恢复：应用时照常处理')
                            }
                            onKeepOut={
                                selectedNode?.kind === 'folder' && selectedNode.plannedIn > 0 && selectedNode.planKey
                                    ? keepOut
                                    : null
                            }
                            onToggleSkipConverts={toggleSkipConverts}
                        />
                    ) : (
                        <p className="text-muted-foreground px-2 py-6 text-center text-xs">
                            在左栏选择一个目录，看它整理后的内容。
                        </p>
                    )}
                </div>
            </div>
        </div>
    )
}

/** 现有目录的「不放进来」用它的计划复用节点 key 改写（见 keepOut）；其余节点操作直接用自身 key */

// ==================== 目录树 ====================

function TreePanel({
    roots,
    outside,
    materials,
    expanded,
    selected,
    renaming,
    scope,
    skipConverts,
    onToggle,
    onSelect,
    onRenameStart,
    onRenameCommit,
}: {
    roots: OrganizePreviewNode[]
    outside: OrganizePreviewNode[]
    materials: OrganizePreviewNode
    expanded: Set<string>
    selected: string | null
    renaming: { key: string; value: string } | null
    scope: 'folder' | 'library' | 'selection'
    skipConverts: boolean
    onToggle: (key: string) => void
    onSelect: (key: string) => void
    onRenameStart: (key: string, value: string) => void
    onRenameCommit: (key: string, name: string) => void
}) {
    return (
        <ul className="scroll-slim max-h-[520px] overflow-y-auto text-[13px]" role="tree" aria-label="整理后的目录树">
            {roots.map(n => (
                <TreeRow
                    key={n.key}
                    node={n}
                    depth={0}
                    expanded={expanded}
                    selected={selected}
                    renaming={renaming}
                    onToggle={onToggle}
                    onSelect={onSelect}
                    onRenameStart={onRenameStart}
                    onRenameCommit={onRenameCommit}
                />
            ))}
            {outside.length > 0 && (
                <li className="mt-2">
                    <p className="text-muted-foreground px-2 py-1 text-[11px]">
                        {scope === 'folder' ? '目录外的落点' : '新建目录'}
                    </p>
                    <ul>
                        {outside.map(n => (
                            <TreeRow
                                key={n.key}
                                node={n}
                                depth={0}
                                expanded={expanded}
                                selected={selected}
                                renaming={renaming}
                                onToggle={onToggle}
                                onSelect={onSelect}
                                onRenameStart={onRenameStart}
                                onRenameCommit={onRenameCommit}
                            />
                        ))}
                    </ul>
                </li>
            )}
            <li className="mt-2 border-t pt-2">
                <button
                    className={cn(
                        'data-row flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left',
                        selected === 'materials' && 'font-semibold',
                    )}
                    onClick={() => onSelect('materials')}
                    data-preview-materials
                >
                    <Layers className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">资料库</span>
                    {materials.plannedIn > 0 ? (
                        <span className="text-muted-foreground shrink-0 text-xs tabular">
                            转资料 {materials.plannedIn}
                        </span>
                    ) : (
                        <span className="text-muted-foreground/60 shrink-0 text-xs tabular">0</span>
                    )}
                </button>
                {expanded.has('materials') && materials.children.length > 0 && (
                    <ul>
                        {materials.children.map(c => (
                            <li key={c.key}>
                                <button
                                    className={cn(
                                        'data-row flex w-full items-center gap-1.5 rounded-lg py-1.5 pr-2 pl-6 text-left text-xs',
                                        selected === c.key && 'font-semibold',
                                    )}
                                    onClick={() => onSelect(c.key)}
                                >
                                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                                    <span className="text-muted-foreground shrink-0 tabular">{c.after}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
                {skipConverts && (
                    <p className="text-muted-foreground/70 px-2 pt-1 text-[11px]">
                        已开启「保留为书签」：这次应用不转资料。
                    </p>
                )}
            </li>
        </ul>
    )
}

function TreeRow({
    node,
    depth,
    expanded,
    selected,
    renaming,
    onToggle,
    onSelect,
    onRenameStart,
    onRenameCommit,
}: {
    node: OrganizePreviewNode
    depth: number
    expanded: Set<string>
    selected: string | null
    renaming: { key: string; value: string } | null
    onToggle: (key: string) => void
    onSelect: (key: string) => void
    onRenameStart: (key: string, value: string) => void
    onRenameCommit: (key: string, name: string) => void
}) {
    const isOpen = expanded.has(node.key)
    const isSelected = selected === node.key
    const dimmed = node.rejected || node.belowThreshold
    const isRenaming = renaming?.key === node.key
    return (
        <li role="treeitem" aria-expanded={node.children.length > 0 ? isOpen : undefined} aria-selected={isSelected}>
            <div
                className={cn(
                    'data-row group flex items-center gap-1 rounded-lg py-1.5 pr-2 text-left',
                    isSelected && 'font-semibold',
                    dimmed && 'opacity-50',
                )}
                style={{ paddingLeft: `${depth * 14 + 4}px` }}
            >
                {node.children.length > 0 ? (
                    <button
                        className="text-muted-foreground hover:text-foreground shrink-0 rounded p-0.5"
                        aria-label={isOpen ? `折叠 ${node.name}` : `展开 ${node.name}`}
                        onClick={() => onToggle(node.key)}
                    >
                        {isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                    </button>
                ) : (
                    <span className="size-[22px] shrink-0" aria-hidden="true" />
                )}
                {isRenaming ? (
                    <input
                        autoFocus
                        className="bg-card w-full min-w-0 flex-1 rounded px-1.5 py-0.5 text-[13px] outline-none ring-1 ring-primary/40"
                        value={renaming.value}
                        aria-label="目录名"
                        onChange={e => onRenameStart(node.key, e.target.value)}
                        onKeyDown={e => {
                            if (e.key === 'Enter') onRenameCommit(node.key, renaming.value)
                            if (e.key === 'Escape') onRenameCommit(node.key, node.name) // 恢复展示（未提交改名）
                        }}
                        onBlur={() => onRenameCommit(node.key, renaming.value)}
                    />
                ) : (
                    <button
                        className="min-w-0 flex-1 truncate text-left"
                        title={node.path}
                        onClick={() => onSelect(node.key)}
                        onDoubleClick={() =>
                            node.kind === 'new' && !node.rejected && onRenameStart(node.key, node.name)
                        }
                    >
                        <span className={cn(node.kind === 'new' && 'font-medium')}>{node.name}</span>
                    </button>
                )}
                {node.kind === 'new' && !node.rejected && (
                    <Badge
                        className="shrink-0 bg-primary/10 px-1.5 py-0 text-[10.5px] font-normal text-primary hover:bg-primary/10"
                        data-preview-new-badge
                    >
                        新建
                    </Badge>
                )}
                {node.rejected && (
                    <Badge variant="outline" className="shrink-0 px-1.5 py-0 text-[10.5px] font-normal">
                        不建
                    </Badge>
                )}
                {node.belowThreshold && (
                    <Badge
                        variant="outline"
                        className="shrink-0 px-1.5 py-0 text-[10.5px] font-normal"
                        title="剔除后不足 3 条，应用时不会建"
                    >
                        不足 3 条
                    </Badge>
                )}
                {node.outside && (
                    <Badge className="shrink-0 bg-primary/10 px-1.5 py-0 text-[10.5px] font-normal text-primary hover:bg-primary/10">
                        目录外
                    </Badge>
                )}
                <span className="text-muted-foreground shrink-0 text-xs tabular" data-preview-count={node.key}>
                    {node.belowThreshold || node.rejected ? (
                        <span title="剔除后不足成组门槛或已标记不建：应用时不会建，成员保留原位">
                            {countLabel(node)}
                        </span>
                    ) : (
                        countLabel(node)
                    )}
                </span>
            </div>
            {isOpen &&
                node.children.map(c => (
                    <TreeRow
                        key={c.key}
                        node={c}
                        depth={depth + 1}
                        expanded={expanded}
                        selected={selected}
                        renaming={renaming}
                        onToggle={onToggle}
                        onSelect={onSelect}
                        onRenameStart={onRenameStart}
                        onRenameCommit={onRenameCommit}
                    />
                ))}
        </li>
    )
}

// ==================== 目录内容（右栏） ====================

function NodePanel({
    node,
    view,
    setView,
    items,
    total,
    page,
    setPage,
    scope,
    skipConverts,
    busy,
    onVerdict,
    onRenameStart,
    onReject,
    onUnreject,
    onKeepOut,
    onToggleSkipConverts,
}: {
    node: OrganizePreviewNode
    view: NodeView
    setView: (v: NodeView) => void
    items: OrganizePreviewItem[] | null
    total: number
    page: number
    setPage: (p: number) => void
    scope: 'folder' | 'library' | 'selection'
    skipConverts: boolean
    busy: boolean
    onVerdict: (itemId: string, verdict: 'ok' | 'wrong' | null) => void
    onRenameStart: (value: string) => void
    onReject: (done: string) => void
    onUnreject: () => void
    onKeepOut: (() => void) | null
    onToggleSkipConverts: () => void
}) {
    const isMaterials = node.key === 'materials' || node.key.startsWith('c:')
    const dropped = node.rejected || node.belowThreshold
    const tabs: Array<[NodeView, string, number]> = [
        ['in', '移入', node.plannedIn],
        ['keep', '保留', Math.max(0, node.now - node.plannedOut)],
        ['out', '移出', node.plannedOut],
    ]
    const shown = isMaterials
        ? [['in', '将转入', node.plannedIn] as [NodeView, string, number]]
        : dropped
          ? [['keep', '将保留原位', node.plannedIn] as [NodeView, string, number]]
          : tabs.filter(([, , count]) => count > 0)
    const activeView = shown.some(([v]) => v === view) ? view : (shown[0]?.[0] ?? 'in')

    return (
        <div className="bg-muted/30 rounded-xl p-3" data-preview-node={node.key}>
            <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-[15px] font-bold" data-preview-node-path>
                    {node.kind === 'new' && <span className="text-primary mr-1.5 text-xs">[新建] </span>}
                    {node.path}
                </h3>
                {node.outside && (
                    <Badge className="bg-primary/10 px-1.5 py-0 text-[10.5px] font-normal text-primary hover:bg-primary/10">
                        目录外
                    </Badge>
                )}
                {node.rejected && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10.5px] font-normal">
                        已标记不建
                    </Badge>
                )}
                {node.belowThreshold && (
                    <Badge variant="outline" className="px-1.5 py-0 text-[10.5px] font-normal">
                        不足 3 条，应用时不会建
                    </Badge>
                )}
                <span className="ml-auto flex items-center gap-1.5">
                    {node.kind === 'new' && !node.rejected && (
                        <>
                            <Button
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => onRenameStart(node.name)}
                                aria-label="改名"
                                title="改名（双击左栏目录名同义）；改成与同级现有目录同名则并入"
                                data-preview-rename
                            >
                                <Pencil />
                            </Button>
                            <Button
                                variant="ghost"
                                size="xs"
                                disabled={busy}
                                onClick={() => onReject('已标记不建：这些条目将保留原位')}
                                aria-label="不建这个目录"
                                title="不建这个目录：成员保留原位；其下拟新建子目录一并级联不建"
                                data-preview-reject
                            >
                                <FolderX />
                            </Button>
                        </>
                    )}
                    {node.kind === 'new' && node.rejected && (
                        <Button
                            variant="ghost"
                            size="xs"
                            disabled={busy}
                            onClick={onUnreject}
                            aria-label="撤销不建标记"
                            title="撤销标记：应用时恢复照方案处理"
                        >
                            <Undo2 />
                        </Button>
                    )}
                    {onKeepOut && (
                        <Button
                            variant="ghost"
                            size="xs"
                            disabled={busy}
                            onClick={onKeepOut}
                            aria-label="不放进来"
                            title="不放进来：拟移入这个目录的条目应用时保留原位"
                            data-preview-keepout
                        >
                            <FolderX />
                        </Button>
                    )}
                </span>
            </div>
            {node.rejected && (
                <p className="text-muted-foreground mt-1 text-xs" data-preview-reject-note>
                    已标记不建：这 {node.plannedIn} 条将保留原位。
                </p>
            )}
            {node.belowThreshold && (
                <p className="text-muted-foreground mt-1 text-xs">
                    剔除后不足 3 条：应用时不会建，这 {node.plannedIn} 条将保留原位。
                </p>
            )}
            {isMaterials && (
                <div className="mt-1 flex items-center gap-2">
                    <label
                        className="text-muted-foreground flex items-center gap-1.5 text-xs"
                        data-preview-skip-converts
                    >
                        <input type="checkbox" checked={skipConverts} disabled={busy} onChange={onToggleSkipConverts} />
                        应用时保留为书签，不转资料
                    </label>
                </div>
            )}
            {!isMaterials && !dropped && (
                <p className="text-muted-foreground mt-1 text-xs tabular">
                    整理后 {node.after} 条 · 拟移入 {node.plannedIn} · 拟移出 {node.plannedOut}
                </p>
            )}

            {/* 页签：有哪类变化显示哪类；默认「移入」 */}
            <div
                className="bg-muted/60 mt-2 flex w-fit flex-wrap items-center gap-0.5 rounded-full p-1"
                role="tablist"
                aria-label="目录内容"
            >
                {shown.map(([v, label, count]) => (
                    <button
                        key={v}
                        role="tab"
                        aria-selected={activeView === v}
                        onClick={() => setView(v)}
                        className={cn(
                            'rounded-full px-3 py-1 text-xs transition-all',
                            activeView === v
                                ? 'bg-card text-foreground shadow-xs font-medium'
                                : 'text-muted-foreground hover:text-foreground',
                        )}
                        data-preview-tab={v}
                    >
                        {label} {count}
                    </button>
                ))}
            </div>

            {items === null ? (
                <p className="text-muted-foreground px-2 py-3 text-xs">正在读取…</p>
            ) : items.length === 0 ? (
                <p className="text-muted-foreground px-2 py-3 text-xs">这一类没有条目。</p>
            ) : (
                <ul className="mt-1 space-y-0.5">
                    {items.map(it => (
                        <PreviewItemRow key={it.itemId ?? it.bookmarkId} item={it} busy={busy} onVerdict={onVerdict} />
                    ))}
                </ul>
            )}
            <NumberedPagination
                page={page}
                total={total}
                pageSize={PAGE_SIZE}
                onPageChange={setPage}
                label="预览明细分页"
            />
            {scope === 'library' && node.kind === 'folder' && (
                <p className="text-muted-foreground/70 px-2 pt-1 text-[11px]">收纳盒与「私人收藏」不参与这次整理。</p>
            )}
            {scope === 'selection' && node.kind === 'folder' && (
                <p className="text-muted-foreground/70 px-2 pt-1 text-[11px]">这次只重新归类你点名的书签。</p>
            )}
        </div>
    )
}

function PreviewItemRow({
    item,
    busy,
    onVerdict,
}: {
    item: OrganizePreviewItem
    busy: boolean
    onVerdict: (itemId: string, verdict: 'ok' | 'wrong' | null) => void
}) {
    const moveLabel =
        item.action === 'convert'
            ? `转资料 · ${item.toPath}`
            : item.action === 'in'
              ? `从 ${item.fromPath ?? '—'} 移入`
              : item.action === 'out'
                ? `→ ${item.toPath ?? '—'}`
                : null
    return (
        <li
            className={cn(
                'data-row flex items-start gap-2 rounded-lg px-2 py-1.5 text-[13px]',
                item.verdict === 0 && 'opacity-55',
            )}
            data-preview-item={item.itemId ?? undefined}
        >
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-emerald-500/70" />
            <span className="min-w-0 flex-1">
                <span className="block truncate" title={item.title}>
                    {item.title}
                </span>
                <span className="text-muted-foreground block truncate text-[11px]">
                    {moveLabel ?? (item.stale ? '已变化，应用时将跳过' : '保留原位')}
                </span>
            </span>
            <span className="text-muted-foreground line-clamp-2 max-w-[30%] text-right text-xs">
                {item.reason ? taskReasonLabel(item.reason) : ''}
                {item.stale && <span className="block text-amber-600 dark:text-amber-400">已变化，应用时将跳过</span>}
            </span>
            {item.itemId && !item.stale && (
                <span className="flex shrink-0 items-center gap-0.5">
                    <Button
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        aria-label="认可"
                        title="认可：应用时照方案执行"
                        className={cn(item.verdict === 1 && 'text-primary')}
                        onClick={() => onVerdict(item.itemId!, item.verdict === 1 ? null : 'ok')}
                        data-preview-ok={item.verdict === 1 ? 'on' : 'off'}
                    >
                        <ThumbsUp />
                    </Button>
                    <Button
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        aria-label="不对"
                        title="不对：应用时保留原位"
                        className={cn(item.verdict === 0 && 'text-red-500')}
                        onClick={() => onVerdict(item.itemId!, item.verdict === 0 ? null : 'wrong')}
                        data-preview-wrong={item.verdict === 0 ? 'on' : 'off'}
                    >
                        <ThumbsDown />
                    </Button>
                </span>
            )}
            {item.itemId && item.stale && <span className="text-muted-foreground/60 shrink-0 text-[11px]">已变化</span>}
        </li>
    )
}

// ==================== 随机抽检 ====================

function SpotPanel({
    spot,
    busy,
    onVerdict,
    onMore,
    onClose,
}: {
    spot: { items: OrganizePreviewItem[]; pool: number }
    busy: boolean
    onVerdict: (itemId: string, verdict: 'ok' | 'wrong' | null) => void
    onMore: () => void
    onClose: () => void
}) {
    return (
        <div className="bg-muted/30 rounded-xl p-3" data-preview-spot-panel>
            <div className="flex items-center gap-2">
                <h3 className="text-[15px] font-bold">随机抽检</h3>
                <span className="text-muted-foreground text-xs tabular" data-spot-pool>
                    从 {spot.pool} 条未评的拟调整里随机抽出 {spot.items.length} 条
                </span>
                <Button
                    variant="ghost"
                    size="xs"
                    className="ml-auto"
                    onClick={onClose}
                    aria-label="回到目录视图"
                    title="点左栏任意目录同样回到目录视图"
                >
                    <X />
                </Button>
            </div>
            {spot.items.length === 0 ? (
                <p className="text-muted-foreground px-2 py-4 text-xs">
                    这一轮拟调整都已评估——评满 20 条可在预览条看到认可率。
                </p>
            ) : (
                <ul className="mt-1 space-y-0.5">
                    {spot.items.map(it => (
                        <PreviewItemRow key={it.itemId ?? it.bookmarkId} item={it} busy={busy} onVerdict={onVerdict} />
                    ))}
                </ul>
            )}
            <div className="mt-2 flex items-center gap-3">
                <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || spot.items.length === 0}
                    onClick={onMore}
                    data-preview-spot-more
                >
                    再抽 10 条
                </Button>
                <p className="text-muted-foreground text-[11px]">
                    标为「不对」的条目，应用时会保留原位；评过的不再抽中。
                </p>
            </div>
        </div>
    )
}
