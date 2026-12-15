/**
 * 书签库的独立控件（自 library.tsx 抽出，纯呈现 + 局部态，无页面状态机依赖）：
 * 目录行内新建输入 / 移动端目录 chip / 书签「移动到…」/ 目录搬家弹窗与树行入口。
 */
import { useEffect, useMemo, useState } from 'react'
import { ChevronRight, FolderInput } from 'lucide-react'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Btn } from '@/components/shared'
import { cn } from '@/lib/utils'
import type { FolderTreeNode } from '@/lib/api'

export function InlineInput({
    initial = '',
    depth,
    onCommit,
    onCancel,
}: {
    initial?: string
    depth: number
    onCommit: (name: string) => void
    onCancel: () => void
}) {
    const [v, setV] = useState(initial)
    const commit = () => (v.trim() ? onCommit(v.trim()) : onCancel())
    return (
        <input
            autoFocus
            value={v}
            onChange={e => setV(e.target.value)}
            onKeyDown={e => {
                if (e.key === 'Enter') commit()
                if (e.key === 'Escape') onCancel()
            }}
            onBlur={commit}
            className="border-border bg-card focus:ring-ring/30 my-0.5 w-full rounded-md border px-2 py-1 text-[13px] outline-none focus:ring-2"
            style={{ marginLeft: depth * 12 }}
            placeholder="目录名，回车确认"
        />
    )
}

/** 移动端目录 chip（桌面端用左侧树）；disabled/title 供整理入口类 chip 使用（与桌面入口同语义） */
export function MobileChip({
    active,
    label,
    onClick,
    disabled,
    title,
}: {
    active: boolean
    label: React.ReactNode
    onClick: () => void
    disabled?: boolean
    title?: string
}) {
    return (
        <button
            onClick={onClick}
            disabled={disabled}
            title={title}
            className={cn(
                'rounded-full px-2.5 py-1 text-xs transition-colors disabled:opacity-55',
                active
                    ? 'bg-primary font-medium text-primary-foreground'
                    : 'bg-muted/70 text-muted-foreground hover:text-foreground',
            )}
        >
            {label}
        </button>
    )
}

/** 移动到…（目录下拉 + 确认）；onOpenChange 上报开合供页面阻塞判定（D82） */
export function MoveButton({
    tree,
    current,
    onMove,
    onOpenChange,
}: {
    tree: FolderTreeNode[]
    current: string
    onMove: (folderId: string) => void
    onOpenChange?: (open: boolean) => void
}) {
    const [open, setOpenState] = useState(false)
    const setOpen = (v: boolean) => {
        setOpenState(v)
        onOpenChange?.(v)
    }
    const [target, setTarget] = useState<string>(current)
    const flat = useMemo(() => {
        const out: Array<{ id: string; path: string }> = []
        const byParent = new Map(tree.map(f => [f.id, f]))
        const pathOf = (f: FolderTreeNode): string => {
            const parts: string[] = [f.name]
            let p = f.parent_id ? byParent.get(f.parent_id) : undefined
            while (p) {
                parts.unshift(p.name)
                p = p.parent_id ? byParent.get(p.parent_id) : undefined
            }
            return parts.join(' / ')
        }
        for (const f of tree) {
            if (f.id !== current) out.push({ id: f.id, path: pathOf(f) })
        }
        return out
    }, [tree, current])
    return (
        <>
            <Btn onClick={() => setOpen(true)}>
                <FolderInput /> 移动到…
            </Btn>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="sm:max-w-sm">
                    <DialogHeader>
                        <DialogTitle>移动到…</DialogTitle>
                        <DialogDescription>
                            移动直接生效（单条移动是直接操作，不记整理版本；批量移动可整批撤销）。
                        </DialogDescription>
                    </DialogHeader>
                    <Select value={target} onValueChange={setTarget}>
                        <SelectTrigger className="w-full">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent className="max-h-72">
                            {flat.map(f => (
                                <SelectItem key={f.id} value={f.id}>
                                    {f.path}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn>取消</Btn>
                        </DialogClose>
                        <Btn
                            primary
                            onClick={() => {
                                setOpen(false)
                                onMove(target)
                            }}
                        >
                            <ChevronRight /> 移动
                        </Btn>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    )
}

/** D81 §3-A / D89：目录搬家弹窗（右键菜单与树行 hover 图标共用）。目标排除自身与子孙（防成环 UI 前置） */
export function FolderMoveDialog({
    tree,
    folder,
    open,
    onOpenChange,
    onMove,
}: {
    tree: FolderTreeNode[]
    folder: FolderTreeNode | null
    open: boolean
    onOpenChange: (open: boolean) => void
    onMove: (parentId: string | null) => void
}) {
    const [target, setTarget] = useState<string>('__root__')
    useEffect(() => {
        if (open && folder) setTarget(folder.parent_id ?? '__root__')
    }, [open, folder])
    const flat = useMemo(() => {
        if (!folder) return []
        const banned = new Set<string>([folder.id])
        let grew = true
        while (grew) {
            grew = false
            for (const f of tree) {
                if (f.parent_id && banned.has(f.parent_id) && !banned.has(f.id)) {
                    banned.add(f.id)
                    grew = true
                }
            }
        }
        const byId = new Map(tree.map(f => [f.id, f]))
        const pathOf = (f: FolderTreeNode): string => {
            const parts: string[] = [f.name]
            let p = f.parent_id ? byId.get(f.parent_id) : undefined
            while (p) {
                parts.unshift(p.name)
                p = p.parent_id ? byId.get(p.parent_id) : undefined
            }
            return parts.join(' / ')
        }
        return tree.filter(f => !banned.has(f.id) && f.is_system_inbox !== 1).map(f => ({ id: f.id, path: pathOf(f) }))
    }, [tree, folder])
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-sm">
                <DialogHeader>
                    <DialogTitle>移动目录「{folder?.name ?? ''}」</DialogTitle>
                    <DialogDescription>目录搬家直接生效，并同步到浏览器收藏夹。</DialogDescription>
                </DialogHeader>
                <Select value={target} onValueChange={setTarget}>
                    <SelectTrigger className="w-full">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-72">
                        <SelectItem value="__root__">根级（顶层）</SelectItem>
                        {flat.map(f => (
                            <SelectItem key={f.id} value={f.id}>
                                {f.path}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
                <DialogFooter>
                    <DialogClose asChild>
                        <Btn>取消</Btn>
                    </DialogClose>
                    <Btn
                        primary
                        onClick={() => {
                            onOpenChange(false)
                            onMove(target === '__root__' ? null : target)
                        }}
                    >
                        <ChevronRight /> 移动
                    </Btn>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

/** 树行 hover 的目录搬家入口（图标 + 共用弹窗）；onOpenChange 上报开合供页面阻塞判定（D82） */
export function FolderMoveIcon({
    tree,
    folder,
    onMove,
    onOpenChange,
}: {
    tree: FolderTreeNode[]
    folder: FolderTreeNode
    onMove: (parentId: string | null) => void
    onOpenChange?: (open: boolean) => void
}) {
    const [open, setOpenState] = useState(false)
    const setOpen = (v: boolean) => {
        setOpenState(v)
        onOpenChange?.(v)
    }
    return (
        <>
            <button
                className="text-muted-foreground hover:text-foreground rounded p-0.5"
                title="移动到…（目录搬家，同步到浏览器）"
                onClick={() => setOpen(true)}
            >
                <FolderInput className="size-3" />
            </button>
            <FolderMoveDialog tree={tree} folder={folder} open={open} onOpenChange={setOpen} onMove={onMove} />
        </>
    )
}
