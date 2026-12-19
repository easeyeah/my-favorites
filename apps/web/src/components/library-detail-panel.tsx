/**
 * D137③：书签行内详情面板（library.tsx 拆分，零行为变更）。
 * 状态簇在 useDetailPanel（D52 草稿保护 + D82 冲突态）；本组件只收渲染与动作接线。
 * D82 编排（背景刷新跟随/存在性订阅/阻塞判定）仍在 Library——面板不持有状态机。
 */
import {
    Archive,
    ArchiveRestore,
    BookMarked,
    Check,
    Loader2,
    Pencil,
    ShieldCheck,
    Sparkles,
    Trash2,
    X,
} from 'lucide-react'
import { useState, type Dispatch, type SetStateAction } from 'react'
import { fetchers, loadConfig } from '@/lib/api'
import { Btn, fmtDate, libraryAge } from '@/components/shared'
import { Input } from '@/components/ui/input'
import { MoveButton } from '@/components/library-controls'
import type { Bookmark, FolderTreeNode } from '@/lib/api'
import type { useDetailPanel } from '@/lib/use-detail-panel'
import { cn } from '@/lib/utils'

// 内部枚举 → 人话（界面不裸露枚举值）
const FETCH_VIA_LABEL: Record<string, string> = {
    server_crawl: '服务端抓取',
    'server-crawl': '服务端抓取',
    extension_capture: '扩展就地捕获',
}
const fetchViaLabel = (v: string) => FETCH_VIA_LABEL[v] ?? v

export function LibraryDetailPanel({
    b,
    panel,
    tree,
    patch,
    convertingId,
    convertMaterial,
    reclassifyBookmark,
    setPendingDelete,
    setMoveDialogs,
    openSnapshot,
    folderPath,
    folderName,
}: {
    b: Bookmark
    panel: ReturnType<typeof useDetailPanel>
    tree: FolderTreeNode[]
    patch: (id: string, body: Record<string, unknown>, okText: string) => Promise<void>
    convertingId: string | null
    convertMaterial: (b: Bookmark) => Promise<void>
    reclassifyBookmark?: (b: Bookmark) => void
    setPendingDelete: Dispatch<SetStateAction<Bookmark | null>>
    setMoveDialogs: Dispatch<SetStateAction<number>>
    openSnapshot: (snapshotId: string) => Promise<void>
    folderPath: (id: string) => string
    folderName: (id: string) => string
}) {
    const {
        detail,
        detailId,
        detailLoading,
        detailSnaps,
        editing,
        editForm,
        setEditForm,
        savingEdit,
        editConflict,
        setEditConflict,
        externalDetail,
        setExternalDetail,
        setEditing,
        closeDetail,
        startEdit,
        saveEdit,
        copyDraft,
    } = panel
    const [summaryOpen, setSummaryOpen] = useState(false)
    if (detailId !== b.id) return null
    return (
<li data-marquee-skip className="mx-1 mb-1 mt-0">
    <div className="animate-in fade-in slide-in-from-top-1 relative rounded-b-xl py-3.5 pr-3.5 pl-[84px] duration-200">
        {/* 关闭按钮钉死右上角，不参与内容换行 */}
        <button
            className="text-muted-foreground hover:bg-accent hover:text-foreground absolute top-2 right-2 rounded-lg p-1 transition-colors"
            title="收起"
            onClick={closeDetail}
        >
            <X className="size-3.5" />
        </button>
        {detailLoading || !detail ? (
            <div className="flex items-center justify-center py-6">
                <Loader2 className="text-muted-foreground animate-spin" />
            </div>
        ) : (
            <>
                {/* 一行安静事实：只放行里没有的信息，标题/图标/状态不重复；pr-7 给关闭按钮让位 */}
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 pr-7 text-xs">
                    <span className="text-muted-foreground">
                        {folderPath(detail.folder_id)}
                    </span>
                    <span className="text-muted-foreground">
                        入库 {fmtDate(detail.added_at)}（
                        {libraryAge(detail.added_at)}）
                    </span>
                    <span className="text-muted-foreground">
                        上次检测{' '}
                        {fmtDate(detail.last_checked_at)}
                    </span>
                    {detail.cache?.fetched_via && (
                        <span className="text-muted-foreground">
                            缓存来源{' '}
                            {fetchViaLabel(
                                detail.cache.fetched_via,
                            )}
                        </span>
                    )}
                    {detail.cache?.fail_reason && (
                        <span className="text-muted-foreground">
                            正文未抓（
                            {detail.cache.fail_reason}）
                        </span>
                    )}
                </div>

                {/* D52 编辑区：安静一行入口，点开变三条内联输入（标题/URL/备注） */}
                <div className="mt-2 max-w-[560px] pr-7">
                    {editing ? (
                        <div className="space-y-1.5">
                            {/* D82 编辑冲突：外部删除 → 草稿保留但禁止保存；外部修改 → 显式覆盖确认，不静默 */}
                            {editConflict === 'deleted' && (
                                <div
                                    className="bg-destructive/10 text-destructive flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-3 py-2 text-xs"
                                    data-conflict="deleted"
                                >
                                    <span>
                                        该书签已被外部删除——草稿已保留，无法保存。
                                    </span>
                                    <button
                                        className="underline underline-offset-2 hover:opacity-80"
                                        onClick={copyDraft}
                                    >
                                        复制草稿
                                    </button>
                                </div>
                            )}
                            {editConflict ===
                                'modified' && (
                                <div
                                    className="rounded-lg bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-400"
                                    data-conflict="modified"
                                >
                                    编辑期间该书签被外部修改
                                    {externalDetail
                                        ? `（现标题：${externalDetail.title}）`
                                        : ''}
                                    ——你的输入未被覆盖，保存将覆盖外部改动。
                                </div>
                            )}
                            <Input
                                value={editForm.title}
                                onChange={e =>
                                    setEditForm(sf => ({
                                        ...sf,
                                        title: e.target
                                            .value,
                                    }))
                                }
                                placeholder="标题"
                                className="h-8 bg-background text-[13px]"
                            />
                            <Input
                                value={editForm.url}
                                onChange={e =>
                                    setEditForm(sf => ({
                                        ...sf,
                                        url: e.target.value,
                                    }))
                                }
                                placeholder="URL"
                                spellCheck={false}
                                className="h-8 bg-background font-mono text-[12px]"
                            />
                            <Input
                                value={editForm.description}
                                onChange={e =>
                                    setEditForm(sf => ({
                                        ...sf,
                                        description:
                                            e.target.value,
                                    }))
                                }
                                placeholder="备注（可选）：为什么收藏它？"
                                className="h-8 bg-background text-[13px]"
                            />
                            <div className="flex items-center gap-2 pt-0.5">
                                <Btn
                                    primary
                                    onClick={() =>
                                        void saveEdit()
                                    }
                                    disabled={
                                        savingEdit ||
                                        editConflict ===
                                            'deleted'
                                    }
                                >
                                    {savingEdit ? (
                                        <Loader2 className="animate-spin" />
                                    ) : (
                                        <Check />
                                    )}
                                    <span>
                                        {editConflict ===
                                        'modified'
                                            ? '仍要保存（覆盖外部改动）'
                                            : '保存'}
                                    </span>
                                </Btn>
                                <Btn
                                    onClick={() => {
                                        setEditing(false)
                                        setEditConflict(
                                            null,
                                        )
                                        setExternalDetail(
                                            null,
                                        )
                                    }}
                                >
                                    取消
                                </Btn>
                                <span className="text-muted-foreground ml-1 text-[11px]">
                                    改动将同步到浏览器收藏夹（若已开启双向同步）
                                </span>
                            </div>
                        </div>
                    ) : (
                        <div className="flex items-center gap-2">
                            {detail.description && (
                                <span
                                    className="text-muted-foreground min-w-0 flex-1 truncate text-[12px]"
                                    title={
                                        detail.description
                                    }
                                >
                                    <Pencil aria-hidden size={14} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> {detail.description}
                                </span>
                            )}
                            <button
                                className="text-muted-foreground hover:bg-accent/60 hover:text-foreground flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors"
                                onClick={() =>
                                    startEdit(detail)
                                }
                            >
                                <Pencil className="size-3.5" />{' '}
                                编辑
                            </button>
                            <button
                                className="text-muted-foreground hover:bg-accent/60 hover:text-foreground flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors"
                                disabled={
                                    convertingId !== null
                                }
                                onClick={() =>
                                    void convertMaterial(
                                        detail,
                                    )
                                }
                            >
                                {convertingId ===
                                detail.id ? (
                                    <Loader2 className="size-3.5 animate-spin" />
                                ) : (
                                    <BookMarked className="size-3.5" />
                                )}
                                {convertingId === detail.id
                                    ? '转资料中…'
                                    : '转资料'}
                            </button>
                            {reclassifyBookmark && detail.status !== 'archived' && (
                                <button
                                    className="text-muted-foreground hover:bg-accent/60 hover:text-foreground flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-xs transition-colors"
                                    onClick={() => reclassifyBookmark(detail)}
                                >
                                    <Sparkles className="size-3.5" /> AI 重新归类
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {/* AI 摘要：有内容才显示，没有就安静；纯文本与上方元信息同列对齐 */}
                {(detail.cache?.l1_summary ||
                    (detail.cache?.l1_tags ?? []).length >
                        0) && (
                    <div className="mt-2.5 space-y-2">
                        {detail.cache?.l1_summary && (
                            <div>
                                <p className={summaryOpen ? 'text-[13px] leading-relaxed' : 'text-[13px] leading-relaxed line-clamp-1'}>
                                    {detail.cache.l1_summary}
                                </p>
                                <button
                                    type="button"
                                    className="text-muted-foreground hover:text-foreground mt-1 text-[11px] underline-offset-2 hover:underline"
                                    aria-expanded={summaryOpen}
                                    onClick={() => {
                                        if (!summaryOpen && detail.is_private !== 1) {
                                            // D213：内容相关事件走服务端内容策略校验（私密/隐私域/策略未知不记录）
                                            void fetchers.recordContentEvent(loadConfig(), {
                                                name: 'summary_viewed',
                                                bookmarkId: detail.id,
                                                props: { expanded: true, surface: 'library' },
                                            })
                                        }
                                        setSummaryOpen(v => !v)
                                    }}
                                >
                                    {summaryOpen ? '收起摘要' : '展开摘要'}
                                </button>
                            </div>
                        )}
                        {(detail.cache?.l1_tags ?? [])
                            .length > 0 && (
                            <div className="text-muted-foreground flex flex-wrap gap-x-2 gap-y-1 text-[11px]">
                                {(
                                    detail.cache?.l1_tags ??
                                    []
                                ).map(t => (
                                    <span key={t}>
                                        #{t}
                                    </span>
                                ))}
                            </div>
                        )}
                    </div>
                )}

                {detailSnaps.length > 0 && (
                    <div className="mt-3">
                        <p className="text-muted-foreground text-[11px] font-medium">
                            快照（{detailSnaps.length}{' '}
                            个版本 · 失效≠丢失）
                        </p>
                        <div className="bg-muted/40 mt-1 rounded-lg px-2.5 py-1">
                            {detailSnaps.map((sn, i) => (
                                <div
                                    key={sn.id}
                                    className="flex items-center gap-2 py-1 text-[11px]"
                                >
                                    <span
                                        className={cn(
                                            'rounded px-1 py-px font-medium',
                                            i === 0
                                                ? 'bg-primary/10 text-primary'
                                                : 'text-muted-foreground',
                                        )}
                                    >
                                        {i === 0
                                            ? '最新'
                                            : `v${detailSnaps.length - i}`}
                                    </span>
                                    <span className="text-muted-foreground flex-1 truncate">
                                        {fmtDate(
                                            sn.created_at,
                                        )}{' '}
                                        ·{' '}
                                        {sn.size >
                                        1024 * 1024
                                            ? `${(sn.size / 1024 / 1024).toFixed(1)} MB`
                                            : `${Math.max(1, Math.round(sn.size / 1024))} KB`}
                                    </span>
                                    <Btn
                                        className="h-5 gap-1 px-1.5 text-[10px]"
                                        onClick={() =>
                                            void openSnapshot(
                                                sn.id,
                                            )
                                        }
                                    >
                                        查看
                                    </Btn>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2">
                    <MoveButton
                        tree={tree}
                        current={detail.folder_id}
                        onOpenChange={open =>
                            setMoveDialogs(n =>
                                Math.max(
                                    0,
                                    n + (open ? 1 : -1),
                                ),
                            )
                        }
                        onMove={folderId =>
                            void patch(
                                detail.id,
                                { folderId },
                                `已移动到「${folderName(folderId)}」`,
                            )
                        }
                    />
                    {detail.status === 'archived' ? (
                        <Btn
                            onClick={() =>
                                void patch(
                                    detail.id,
                                    { status: 'normal' },
                                    '已取消归档',
                                )
                            }
                        >
                            <ArchiveRestore /> 取消归档
                        </Btn>
                    ) : (
                        <Btn
                            onClick={() =>
                                void patch(
                                    detail.id,
                                    { status: 'archived' },
                                    '已归档（可回滚）',
                                )
                            }
                            title="软归档：不删除，随时恢复"
                        >
                            <Archive /> 归档
                        </Btn>
                    )}
                    <Btn
                        onClick={() =>
                            void patch(
                                detail.id,
                                {
                                    isPrivate:
                                        detail.is_private !==
                                        1,
                                },
                                detail.is_private !== 1
                                    ? '已设为私密'
                                    : '已取消私密',
                            )
                        }
                        title="私密：仅隐藏显示，未做二次验证或加密（决策 D19）"
                    >
                        <ShieldCheck />{' '}
                        {detail.is_private === 1
                            ? '取消私密'
                            : '设为私密'}
                    </Btn>
                    <span className="flex-1" />
                    <button
                        className="text-destructive hover:bg-destructive/10 flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors"
                        onClick={() =>
                            setPendingDelete(detail)
                        }
                    >
                        <Trash2 className="size-3.5" /> 删除
                    </button>
                </div>
            </>
        )}
    </div>
</li>
    )
}
