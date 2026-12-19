import { Archive, BookMarked, Eye, EyeOff, FolderInput, Loader2, Plus, Search, Sparkles, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Btn } from '@/components/shared'
import { cn } from '@/lib/utils'
import type { FolderTreeNode } from '@/lib/api'
import type { LibraryStatusFilter } from '@/lib/library-view'

export const LIBRARY_STATUS_CHIPS: Array<[LibraryStatusFilter, string]> = [
    ['all', '全部'],
    ['dead', '失效'],
    ['duplicate', '重复'],
    ['archived', '已归档'],
]

export function LibraryHeader({
    viewLabel,
    countLabel,
    refreshError,
    onRetryRefresh,
    hasOrganizable,
    libraryOrganizable,
    aiEnabled,
    activeTaskId,
    reviewActive,
    libraryReviewActive,
    confirmDirect,
    confirmLibraryDirect,
    processing,
    organizableId,
    organizableCount,
    onOpenPreview,
    onStartPreview,
    onOpenTask,
    onStartOrganize,
    onOpenLibraryPreview,
    onStartLibraryPreview,
    onStartLibraryOrganize,
    onAdd,
}: {
    viewLabel: string
    countLabel: string
    refreshError: string | null
    onRetryRefresh: () => void
    hasOrganizable: boolean
    libraryOrganizable: boolean
    aiEnabled: boolean
    activeTaskId: string | null
    reviewActive: boolean
    libraryReviewActive: boolean
    confirmDirect: boolean
    confirmLibraryDirect: boolean
    processing: boolean
    organizableId: string | null
    organizableCount: number
    onOpenPreview: () => void
    onStartPreview: () => void
    onOpenTask: () => void
    onStartOrganize: () => void
    onOpenLibraryPreview: () => void
    onStartLibraryPreview: () => void
    onStartLibraryOrganize: () => void
    onAdd: () => void
}) {
    return (
        <header className="mb-5 flex flex-wrap items-center justify-between gap-3">
            <div>
                <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight">
                    <BookMarked className="size-4" /> 书签
                </h2>
                <p className="text-muted-foreground mt-1 text-[13px]">
                    {viewLabel}
                    {countLabel}
                    {refreshError && (
                        <button
                            className="ml-2 text-[11px] text-amber-600 underline-offset-2 hover:underline dark:text-amber-400"
                            title={refreshError}
                            onClick={onRetryRefresh}
                        >
                            更新失败，正在重试 · 手动重试
                        </button>
                    )}
                </p>
            </div>
            <div className="flex items-center gap-2">
                {hasOrganizable && !activeTaskId && reviewActive && (
                    <Button variant="outline" size="sm" onClick={onOpenPreview} data-preview-open>
                        <Eye className="size-3.5" /> 查看预览
                    </Button>
                )}
                {hasOrganizable && aiEnabled && !activeTaskId && !reviewActive && (
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={onStartPreview}
                        disabled={organizableCount === 0 || processing}
                        data-preview-start={organizableId ?? undefined}
                        title="预览整理（只出方案）：先看整理后的目录树，再决定应用或放弃——这期间不移动任何书签；应用后在整理记录里可整次撤销，版本历史可撤销单个批次"
                    >
                        <Eye className="size-3.5" /> 预览整理
                    </Button>
                )}
                {hasOrganizable && aiEnabled && (
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={activeTaskId ? onOpenTask : onStartOrganize}
                        disabled={!activeTaskId && (organizableCount === 0 || processing)}
                        title={confirmDirect ? '再点一次确认：已有预览尚未评估，直接整理会按方案改动书签（仍可撤销）' : '直接整理此目录：立即生效，可停止；整理记录里可整次撤销，版本历史可撤销单个批次'}
                        data-organize-start={activeTaskId ? 'active' : 'idle'}
                    >
                        {activeTaskId ? (
                            <Loader2 className="animate-spin" />
                        ) : confirmDirect ? (
                            <Sparkles className="text-amber-500 size-3.5" />
                        ) : (
                            <Sparkles className="size-3.5" />
                        )}
                        {activeTaskId ? '查看整理进度' : confirmDirect ? '已有预览，仍要整理？' : '整理此目录'}
                    </Button>
                )}
                {libraryOrganizable && !activeTaskId && libraryReviewActive && (
                    <Button variant="outline" size="sm" onClick={onOpenLibraryPreview} data-preview-library-open>
                        <Eye className="size-3.5" /> 查看预览
                    </Button>
                )}
                {libraryOrganizable && aiEnabled && !activeTaskId && !libraryReviewActive && (
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={onStartLibraryPreview}
                        disabled={processing}
                        data-preview-library-header
                        title="预览重新归类全部书签：先看方案，这期间不移动书签"
                    >
                        <Eye className="size-3.5" /> 预览整理
                    </Button>
                )}
                {libraryOrganizable && aiEnabled && (
                    <Button
                        variant="outline"
                        size="sm"
                        onClick={activeTaskId ? onOpenTask : onStartLibraryOrganize}
                        disabled={processing && !activeTaskId}
                        title={
                            confirmLibraryDirect
                                ? '再点一次确认：已有预览尚未评估，直接重新归类会按方案改动书签（仍可撤销）'
                                : '按内容重新归类全部书签：立即生效，可停止；整理记录里可整次撤销'
                        }
                        data-reclassify-all={activeTaskId ? 'active' : 'idle'}
                    >
                        {activeTaskId ? (
                            <Loader2 className="animate-spin" />
                        ) : confirmLibraryDirect ? (
                            <Sparkles className="text-amber-500 size-3.5" />
                        ) : (
                            <Sparkles className="size-3.5" />
                        )}
                        {activeTaskId
                            ? '查看整理进度'
                            : confirmLibraryDirect
                              ? '已有预览，仍要整理？'
                              : '重新归类全部书签'}
                    </Button>
                )}
                <Btn primary onClick={onAdd}>
                    <Plus /> 添加书签
                </Btn>
            </div>
        </header>
    )
}

export function LibrarySearchToolbar({
    q,
    onQueryChange,
    onSearch,
    checkedCount,
    allPageChecked,
    statusFilter,
    inboxView,
    inboxNode,
    processing,
    itemsCount,
    onToggleAll,
    onClearChecked,
    onBatchMove,
    onBatchReclassify,
    onBatchArchive,
    onBatchDelete,
    onStatusChange,
    onPurgeArchived,
    onProcessInbox,
    privateVisible,
    onTogglePrivate,
}: {
    q: string
    onQueryChange: (value: string) => void
    onSearch: () => void
    checkedCount: number
    allPageChecked: boolean
    statusFilter: LibraryStatusFilter
    inboxView: boolean
    inboxNode: FolderTreeNode | undefined
    processing: boolean
    itemsCount: number
    onToggleAll: () => void
    onClearChecked: () => void
    onBatchMove: () => void
    onBatchReclassify?: () => void
    onBatchArchive: () => void
    onBatchDelete: () => void
    onStatusChange: (status: LibraryStatusFilter) => void
    onPurgeArchived: () => void
    onProcessInbox: () => void
    /** D136：显示私密开关（X-MF-Private 协议此前无 UI，只能手工置 localStorage） */
    privateVisible: boolean
    onTogglePrivate: () => void
}) {
    return (
        <div className="mb-4 flex flex-wrap items-center justify-end gap-2.5">
            {/* V2 复审：全断点唯一搜索框——移动端全宽（此前的移动端专用搜索框已删，双框绑定同一状态） */}
            <div className="relative w-full md:mr-auto md:w-56">
                <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2" />
                <Input
                    className="w-full rounded-full pl-8"
                    placeholder="搜索书签…"
                    value={q}
                    onChange={event => onQueryChange(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter') onSearch()
                    }}
                />
            </div>
            <button
                type="button"
                aria-pressed={privateVisible}
                title={privateVisible ? '隐藏私密书签' : '显示私密书签（仅自己可见，资料页同步生效）'}
                aria-label={privateVisible ? '隐藏私密书签' : '显示私密书签'}
                onClick={onTogglePrivate}
                className={cn(
                    'flex size-9 shrink-0 items-center justify-center rounded-full transition-colors',
                    privateVisible
                        ? 'bg-primary/10 text-primary'
                        : 'bg-muted/60 text-muted-foreground hover:text-foreground',
                )}
            >
                {privateVisible ? <Eye className="size-4" /> : <EyeOff className="size-4" />}
            </button>
            {checkedCount > 0 ? (
                <div className="bg-muted/60 flex h-9 items-center gap-x-1 rounded-full pr-1 pl-3">
                    <span className="mr-1 text-[13px] font-medium tabular">已选 {checkedCount} 条</span>
                    <button
                        className="text-muted-foreground hover:bg-card hover:text-foreground flex h-7 items-center rounded-full px-3 text-[13px]"
                        onClick={onToggleAll}
                    >
                        {allPageChecked ? '取消全选' : '全选本页'}
                    </button>
                    <button
                        className="text-muted-foreground hover:bg-card hover:text-foreground flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px]"
                        onClick={onBatchMove}
                    >
                        <FolderInput className="size-3.5" /> 移动到…
                    </button>
                    {onBatchReclassify && (
                        <button
                            className="text-muted-foreground hover:bg-card hover:text-foreground flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px]"
                            onClick={onBatchReclassify}
                        >
                            <Sparkles className="size-3.5" /> AI 重新归类
                        </button>
                    )}
                    <button
                        className="text-muted-foreground hover:bg-card hover:text-foreground flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px]"
                        onClick={onBatchArchive}
                    >
                        <Archive className="size-3.5" /> 归档
                    </button>
                    <button
                        className="text-destructive hover:bg-destructive/10 flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px]"
                        onClick={onBatchDelete}
                    >
                        <Trash2 className="size-3.5" /> 删除
                    </button>
                    <button
                        className="text-muted-foreground hover:text-foreground flex h-7 items-center rounded-full px-2.5 text-[13px]"
                        onClick={onClearChecked}
                    >
                        取消
                    </button>
                </div>
            ) : inboxView && inboxNode ? (
                <div className="bg-muted/60 flex items-center gap-3 rounded-full py-1 pr-1 pl-3">
                    <p className="text-muted-foreground text-xs">随手丢进来，站点归为书签，内容收入资料库；自动处理均可撤销。</p>
                    <Btn
                        primary
                        className="h-6 rounded-full bg-card px-2.5 text-xs text-primary hover:bg-card hover:text-primary/80"
                        onClick={onProcessInbox}
                        disabled={processing || itemsCount === 0}
                    >
                        {processing ? <Loader2 className="animate-spin" /> : <Sparkles className="size-3" />} AI 归位
                    </Btn>
                </div>
            ) : (
                <>
                    <div className="bg-muted/60 flex items-center gap-0.5 rounded-full p-1">
                        {LIBRARY_STATUS_CHIPS.map(([value, label]) => (
                            <button
                                key={value}
                                onClick={() => onStatusChange(statusFilter === value ? 'all' : value)}
                                className={cn(
                                    'rounded-full px-3 py-1 text-xs transition-all',
                                    statusFilter === value
                                        ? 'bg-card text-foreground shadow-xs font-medium'
                                        : 'text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                    {statusFilter === 'archived' && itemsCount > 0 && (
                        <button
                            onClick={onPurgeArchived}
                            className="text-destructive/80 hover:bg-destructive/10 hover:text-destructive ml-1.5 flex h-7 items-center gap-1 rounded-full px-2.5 text-xs"
                        >
                            <Trash2 className="size-3" /> 清空归档
                        </button>
                    )}
                </>
            )}
        </div>
    )
}
