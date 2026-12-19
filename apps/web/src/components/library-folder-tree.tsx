/**
 * D137③：目录树行渲染（library.tsx 拆分，零行为变更）。
 * 递归呈现组件；状态与 handler 仍在 Library（D82 阻塞判定读 creating/renaming/folderCtx），
 * 经 ctx 单 bundle 传入——不做散 prop 透传。
 */
import { ChevronRight, Folder, FolderOpen, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import type { Dispatch, ReactNode, SetStateAction } from 'react'
import { InlineInput, FolderMoveIcon } from '@/components/library-controls'
import type { FolderTreeNode } from '@/lib/api'
import { cn } from '@/lib/utils'

export interface FolderTreeCtx {
    tree: FolderTreeNode[]
    expanded: Set<string>
    selected: string
    multiFolders: Set<string>
    searching: boolean
    creating: { parentId: string | null } | null
    renaming: { id: string; name: string } | null
    dragId: string | null
    dropId: string | null
    activeTaskId: string | null
    childrenOf: (id: string) => FolderTreeNode[]
    toggle: (id: string) => void
    selectFolder: (id: string) => void
    toggleFolderMulti: (id: string, range: boolean) => void
    updateExpanded: (next: Set<string>) => void
    setFolderCtx: Dispatch<SetStateAction<{ x: number; y: number; folder: FolderTreeNode } | null>>
    setRenaming: Dispatch<SetStateAction<{ id: string; name: string } | null>>
    setCreating: Dispatch<SetStateAction<{ parentId: string | null } | null>>
    setDropId: Dispatch<SetStateAction<string | null>>
    setDragId: Dispatch<SetStateAction<string | null>>
    setMoveDialogs: Dispatch<SetStateAction<number>>
    moveBookmark: (id: string, folderId: string) => Promise<void>
    renameFolder: (id: string, name: string) => Promise<void>
    createFolder: (name: string, parentId: string | null) => Promise<void>
    moveFolderTo: (id: string, target: string | null) => Promise<void>
    deleteFolder: (folder: FolderTreeNode) => Promise<void>
}

export function FolderTreeRow({
    folder,
    depth,
    ctx,
}: {
    folder: FolderTreeNode
    depth: number
    ctx: FolderTreeCtx
}): ReactNode {
    const {
        tree, expanded, selected, multiFolders, searching, creating, renaming, dragId, dropId, activeTaskId,
        childrenOf, toggle, selectFolder, toggleFolderMulti, updateExpanded,
        setFolderCtx, setRenaming, setCreating, setDropId, setDragId, setMoveDialogs,
        moveBookmark, renameFolder, createFolder, moveFolderTo, deleteFolder,
    } = ctx
    const kids = childrenOf(folder.id)
    const hasKids = kids.length > 0
    const isOpen = expanded.has(folder.id)
    const isDrop = dropId === folder.id && dragId !== null
    return (
    <div>
        <div
            onContextMenu={e => {
                if (e.ctrlKey) return // 保留 Mac 原生菜单
                if (renaming?.id === folder.id) return // 行内改名时让输入框自己处理
                e.preventDefault()
                setFolderCtx({ x: e.clientX, y: e.clientY, folder })
            }}
            onDragOver={e => {
                if (!dragId) return
                e.preventDefault()
                setDropId(folder.id)
            }}
            onDragLeave={() => setDropId(t => (t === folder.id ? null : t))}
            onDrop={e => {
                e.preventDefault()
                const id = dragId
                setDropId(null)
                setDragId(null)
                if (id) void moveBookmark(id, folder.id)
            }}
            className={cn(
                'library-row group/tn flex items-center rounded-md',
                (selected === folder.id || multiFolders.has(folder.id)) && !searching && 'bg-accent',
                isDrop && 'bg-primary/10 ring-1 ring-primary/30',
            )}
        >
            <button
                className={cn(
                    'flex w-4 shrink-0 justify-center text-[10px] text-muted-foreground',
                    !hasKids && 'invisible',
                )}
                aria-label={isOpen ? '折叠目录' : '展开目录'}
                aria-expanded={isOpen}
                onClick={() => toggle(folder.id)}
                tabIndex={-1}
            >
                <ChevronRight aria-hidden className={cn('size-3.5', isOpen && 'rotate-90')} />
            </button>
            {renaming?.id === folder.id ? (
                <InlineInput
                    initial={folder.name}
                    depth={depth}
                    onCommit={name => void renameFolder(folder.id, name)}
                    onCancel={() => setRenaming(null)}
                />
            ) : (
                <>
                    <button
                        className={cn(
                            'flex min-w-0 flex-1 items-center gap-1.5 py-1.5 text-left text-[13px] transition-colors',
                            (selected === folder.id || multiFolders.has(folder.id)) && !searching
                                ? 'font-semibold text-foreground'
                                : 'text-muted-foreground hover:text-foreground',
                        )}
                        style={{ paddingLeft: depth * 12 }}
                        onClick={e => {
                            if (e.ctrlKey || e.metaKey) toggleFolderMulti(folder.id, false)
                            else if (e.shiftKey) toggleFolderMulti(folder.id, true)
                            else selectFolder(folder.id)
                        }}
                        onDoubleClick={() =>
                            !folder.is_system_inbox && setRenaming({ id: folder.id, name: folder.name })
                        }
                        title="点击进入 · Ctrl/Cmd+点击多选 · Shift+点击区间 · 双击重命名"
                    >
                        {isOpen ? (
                            <FolderOpen className="size-3.5 shrink-0 text-foreground/60" />
                        ) : (
                            <Folder className="size-3.5 shrink-0 text-foreground/60" />
                        )}
                        <span className="min-w-0 flex-1 truncate">{folder.name}</span>
                        {activeTaskId !== null && folder.id === selected && (
                            <Loader2 className="text-primary size-3 shrink-0 animate-spin" />
                        )}
                        <span className="tabular text-[11px] text-muted-foreground/50">
                            {folder.totalCount}
                        </span>
                    </button>
                    <span className="flex shrink-0 items-center opacity-0 transition-opacity group-hover/tn:opacity-100">
                        <button
                            className="text-muted-foreground hover:text-foreground rounded p-0.5"
                            title="新建子目录"
                            onClick={() => {
                                setCreating({ parentId: folder.id })
                                updateExpanded(new Set([...expanded, folder.id]))
                            }}
                        >
                            <Plus className="size-3" />
                        </button>
                        {!folder.is_system_inbox && (
                            <button
                                className="text-muted-foreground hover:text-foreground rounded p-0.5"
                                title="重命名（或双击目录名）"
                                onClick={() => setRenaming({ id: folder.id, name: folder.name })}
                            >
                                <Pencil className="size-3" />
                            </button>
                        )}
                        {!folder.is_system_inbox && (
                            <FolderMoveIcon
                                tree={tree}
                                folder={folder}
                                onOpenChange={open => setMoveDialogs(n => Math.max(0, n + (open ? 1 : -1)))}
                                onMove={target => void moveFolderTo(folder.id, target)}
                            />
                        )}
                        {folder.totalCount === 0 && (
                            <button
                                className="text-destructive rounded p-0.5"
                                title="删除空目录"
                                onClick={() => void deleteFolder(folder)}
                            >
                                <Trash2 className="size-3" />
                            </button>
                        )}
                    </span>
                </>
            )}
        </div>
        {creating?.parentId === folder.id && (
            <InlineInput
                depth={depth + 1}
                onCommit={name => void createFolder(name, folder.id)}
                onCancel={() => setCreating(null)}
            />
        )}
        {renaming?.id === folder.id ? null : !isOpen ? null : kids.map(k => <FolderTreeRow key={k.id} folder={k} depth={depth + 1} ctx={ctx} />)}
    </div>
    )
}
