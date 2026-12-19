/**
 * D137③：书签列表行渲染（library.tsx 拆分，零行为变更）。
 * 行卡 + 失效/疑似分组分隔 + 行内详情面板 + 分隔线；状态/handler 经 ctx 单 bundle 传入。
 * marquee 框选/拖拽/右键接线仍在 Library（suppressRowClick ref 透传）。
 */
import { ShieldCheck, Archive, Check, Trash2 } from 'lucide-react'
import { Fragment, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { SiteIcon, StatusBadge, fmtDate, hostOf, libraryAge } from '@/components/shared'
import { LibraryDetailPanel } from '@/components/library-detail-panel'
import { fetchers, type AdminConfig, type Bookmark, type FolderTreeNode } from '@/lib/api'
import type { useDetailPanel } from '@/lib/use-detail-panel'
import { cn } from '@/lib/utils'

export interface BookmarkRowCtx {
    cfg: AdminConfig
    failById: Map<string, { verdict: string; detail: string }>
    firstDead: number
    deadCount: number
    firstSuspect: number
    suspectCount: number
    itemsLength: number
    checked: Set<string>
    detailId: string | null
    detailPanel: ReturnType<typeof useDetailPanel>
    tree: FolderTreeNode[]
    convertingId: string | null
    suppressRowClick: { current: boolean }
    setDragId: Dispatch<SetStateAction<string | null>>
    setCtxMenu: Dispatch<SetStateAction<{ x: number; y: number; b: Bookmark } | null>>
    setPendingDelete: Dispatch<SetStateAction<Bookmark | null>>
    setMoveDialogs: Dispatch<SetStateAction<number>>
    toggleChecked: (id: string) => void
    openDetail: (b: Bookmark) => Promise<void>
    archiveBookmark: (b: Bookmark) => Promise<void>
    convertMaterial: (b: Bookmark) => Promise<void>
    reclassifyBookmark?: (b: Bookmark) => void
    patch: (id: string, body: Record<string, unknown>, okText: string) => Promise<void>
    openSnapshot: (snapshotId: string) => Promise<void>
    folderPath: (id: string) => string
    folderName: (id: string) => string
}

export function BookmarkRow({ b, i, ctx }: { b: Bookmark; i: number; ctx: BookmarkRowCtx }): ReactNode {
    const {
        cfg, failById, firstDead, deadCount, firstSuspect, suspectCount, itemsLength, checked, detailId,
        detailPanel, tree, convertingId, suppressRowClick, setDragId, setCtxMenu, setPendingDelete, setMoveDialogs,
        toggleChecked, openDetail, archiveBookmark, convertMaterial, reclassifyBookmark, patch, openSnapshot, folderPath, folderName,
    } = ctx
const f = failById.get(b.id)
const suspectRow = f?.verdict === 'suspect' || b.status === 'suspect'
// D89：正常状态收敛为图标左上角绿点（满屏「正常」文字是噪音）；
// 失效/疑似/已归档仍保留行尾文字徽章（那才是需要被看见的信号）
const isNormal = !suspectRow && b.status === 'normal'
// D108：失败原因优先取书签行自带的 last_fail_reason（检测写回、实时），报告快照只作兜底
const failDetail = b.last_fail_reason || f?.detail
const showFail =
    Boolean(failDetail) && (b.status === 'dead' || suspectRow)
return (
    <Fragment>
        {i === firstDead && (
            <li
                aria-hidden
                className="mb-1 mt-3 flex items-baseline gap-2 px-4 first:mt-0"
            >
                <span className="flex items-center gap-1.5 text-xs font-medium text-red-600 dark:text-red-400">
                    <span className="size-1.5 rounded-full bg-red-500" />{' '}
                    打不开
                </span>
                <span className="text-muted-foreground text-[11px]">
                    确认失效 · {deadCount} 条
                </span>
            </li>
        )}
        {i === firstSuspect && (
            <li
                aria-hidden
                className="mb-1 mt-5 flex items-baseline gap-2 px-4 first:mt-0"
            >
                <span className="flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400">
                    <span className="size-1.5 rounded-full bg-amber-500" />{' '}
                    疑似失效
                </span>
                <span className="text-muted-foreground text-[11px]">
                    被反爬 / 限流 / 登录墙挡住，未必真失效 ·{' '}
                    {suspectCount} 条
                </span>
            </li>
        )}
        <li
            data-bid={b.id}
            draggable
            onDragStart={e => {
                e.dataTransfer.setData('text/plain', b.id)
                e.dataTransfer.effectAllowed = 'move'
                setDragId(b.id)
            }}
            onDragEnd={() => setDragId(null)}
            onContextMenu={e => {
                // D52：行右键 = 操作菜单（复用现有单点动作）
                if (e.ctrlKey) return
                e.preventDefault()
                setCtxMenu({ x: e.clientX, y: e.clientY, b })
            }}
            className={cn(
                'data-row library-row group m-1 cursor-pointer rounded-xl px-3 py-2.5 transition-colors',
                checked.has(b.id) && 'bg-primary/5',
                // 展开时行与详情融合为一张卡：去下圆角与下边距，详情接下半段
                detailId === b.id && 'mb-0 rounded-b-none bg-accent/40',
            )}
            onClick={e => {
                if (suppressRowClick.current) return
                if (e.ctrlKey || e.metaKey) {
                    // Ctrl/Cmd+点击行 = 加入/移出选择（详情抽屉走普通点击）
                    toggleChecked(b.id)
                    return
                }
                void openDetail(b)
            }}
        >
            <div className="flex items-center gap-3">
                <button
                    role="checkbox"
                    aria-checked={checked.has(b.id)}
                    title={checked.has(b.id) ? '取消选择' : '选择'}
                    className={cn(
                        'border-border/70 hover:border-foreground/40 flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-[5px] border transition-all',
                        checked.has(b.id)
                            ? 'border-primary bg-primary text-primary-foreground'
                            : 'bg-background',
                        checked.has(b.id) || checked.size > 0
                            ? 'opacity-100'
                            : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                    )}
                    onClick={e => {
                        e.stopPropagation()
                        toggleChecked(b.id)
                    }}
                >
                    {checked.has(b.id) && (
                        <Check className="size-3" strokeWidth={3} />
                    )}
                </button>
                <span className="relative shrink-0">
                    <SiteIcon
                        title={b.title}
                        url={b.url_canonical}
                        size="md"
                    />
                    {isNormal && (
                        <span
                            role="img"
                            title="正常（可访问）"
                            aria-label="正常"
                            className="bg-emerald-500 ring-background absolute -top-0.5 -left-0.5 size-2 rounded-full ring-2"
                        />
                    )}
                </span>
                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                        {b.is_private === 1 && (
                            <span
                                title="隐私域名：只存元数据，不抓正文 / 不送 AI / 不生成快照（红线②）"
                                className="shrink-0 text-xs"
                            >
                                <ShieldCheck aria-hidden size={14} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" />
                            </span>
                        )}
                        <a
                            href={b.url_canonical}
                            target="_blank"
                            rel="noreferrer"
                            className="list-title truncate underline-offset-2 hover:text-primary hover:underline"
                            data-current={checked.has(b.id) || detailId === b.id}
                            title={`${b.title}（点击打开原页，点行其余位置展开详情）`}
                            onClick={e => {
                                e.stopPropagation()
                                void fetchers.recordBookmarkClick(cfg, b.id)
                            }}
                        >
                            {b.title}
                        </a>
                    </div>
                    <div
                        className={cn(
                            'truncate font-mono text-[11px]',
                            showFail
                                ? b.status === 'dead'
                                    ? 'text-red-600/90 dark:text-red-400/90'
                                    : 'text-amber-600/90 dark:text-amber-400/90'
                                : 'text-muted-foreground/80',
                        )}
                    >
                        {showFail && failDetail
                            ? failDetail
                            : hostOf(b.url_canonical)}
                    </div>
                </div>
                {!isNormal && (
                    <StatusBadge
                        status={suspectRow ? 'suspect' : b.status}
                    />
                )}
                <span
                    className="text-muted-foreground/60 hidden shrink-0 text-xs tabular xl:block"
                    title={`入库于 ${fmtDate(b.added_at)}`}
                >
                    {libraryAge(b.added_at)}
                </span>
                <div
                    className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100"
                    onClick={e => e.stopPropagation()}
                >
                    {b.status === 'dead' && (
                        <button
                            className="text-muted-foreground hover:bg-accent hover:text-foreground rounded-lg p-1.5 transition-colors"
                            title="归档（软归档可恢复）"
                            onClick={() => void archiveBookmark(b)}
                        >
                            <Archive className="size-3.5" />
                        </button>
                    )}
                    <button
                        className="text-destructive hover:bg-destructive/10 rounded-lg p-1.5 transition-colors"
                        title="删除（手动 · 二次确认）"
                        onClick={() => setPendingDelete(b)}
                    >
                        <Trash2 className="size-3.5" />
                    </button>
                </div>
            </div>
        </li>
        {/* 行内展开详情（替代抽屉）：点行展开/收起，嵌在选中书签下方便于对照操作 */}
        <LibraryDetailPanel
            b={b}
            panel={detailPanel}
            tree={tree}
            patch={patch}
            convertingId={convertingId}
            convertMaterial={convertMaterial}
            reclassifyBookmark={reclassifyBookmark}
            setPendingDelete={setPendingDelete}
            setMoveDialogs={setMoveDialogs}
            openSnapshot={openSnapshot}
            folderPath={folderPath}
            folderName={folderName}
        />
        {i < itemsLength - 1 && (
            <li
                aria-hidden
                className="border-border/40 mx-1 border-t"
            />
        )}
    </Fragment>
    )
}
