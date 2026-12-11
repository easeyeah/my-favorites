/**
 * D137③：书签库内联确认弹窗群（library.tsx 拆分，零行为变更）。
 * 删除/清空已归档/批量移动/批量删除四个确认弹窗；状态与 handler 经 ctx 传入。
 * 红线③：删除永不自动执行，全部由用户手动发起 + 二次确认。
 */
import { ChevronRight, Loader2, Trash2 } from 'lucide-react'
import type { Dispatch, SetStateAction } from 'react'
import { Btn } from '@/components/shared'
import { Button } from '@/components/ui/button'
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
import type { Bookmark } from '@/lib/api'

export interface LibraryDialogsCtx {
    pendingDelete: Bookmark | null
    setPendingDelete: Dispatch<SetStateAction<Bookmark | null>>
    remove: (b: Bookmark) => Promise<void>
    purgeArchivedOpen: boolean
    setPurgeArchivedOpen: Dispatch<SetStateAction<boolean>>
    purgingArchived: boolean
    purgeArchived: () => Promise<void>
    batchMoveOpen: boolean
    setBatchMoveOpen: Dispatch<SetStateAction<boolean>>
    batchDeleteOpen: boolean
    setBatchDeleteOpen: Dispatch<SetStateAction<boolean>>
    checked: Set<string>
    batchTarget: string
    setBatchTarget: Dispatch<SetStateAction<string>>
    flatFolders: Array<{ id: string; path: string }>
    batchPatch: (body: Record<string, unknown>, okText: (n: number) => string) => Promise<void>
    batchDelete: () => Promise<void>
}

export function LibraryConfirmDialogs({ ctx }: { ctx: LibraryDialogsCtx }) {
    const {
        pendingDelete, setPendingDelete, remove,
        purgeArchivedOpen, setPurgeArchivedOpen, purgingArchived, purgeArchived,
        batchMoveOpen, setBatchMoveOpen, batchDeleteOpen, setBatchDeleteOpen,
        checked, batchTarget, setBatchTarget, flatFolders, batchPatch, batchDelete,
    } = ctx
    return (
        <>
{/* 删除确认（不可逆操作显式二次确认；删除只由用户手动发起） */}
<Dialog open={pendingDelete !== null} onOpenChange={open => !open && setPendingDelete(null)}>
    <DialogContent className="sm:max-w-md">
        <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
                <Trash2 className="text-destructive size-5" />
                删除书签
            </DialogTitle>
            <DialogDescription>
                确定删除「{pendingDelete?.title}」？该操作不可恢复，关联的正文缓存与快照将一并删除。
            </DialogDescription>
        </DialogHeader>
        <DialogFooter>
            <DialogClose asChild>
                <Btn>取消</Btn>
            </DialogClose>
            <Button
                variant="destructive"
                size="sm"
                onClick={() => pendingDelete && void remove(pendingDelete)}
            >
                <Trash2 /> 删除
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

{/* D108 追加：清空全部已归档（真删除 + 浏览器节点同步移除，强二次确认） */}
<Dialog open={purgeArchivedOpen} onOpenChange={open => !open && setPurgeArchivedOpen(false)}>
    <DialogContent className="sm:max-w-md">
        <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
                <Trash2 className="text-destructive size-5" />
                清空全部已归档书签
            </DialogTitle>
            <DialogDescription>
                将<strong>彻底删除全部</strong>已归档书签（不只是当前页），此操作不可恢复。
                已同步到浏览器的书签会一并从浏览器移除；关联的正文缓存与快照将一并删除。
            </DialogDescription>
        </DialogHeader>
        <DialogFooter>
            <DialogClose asChild>
                <Btn>取消</Btn>
            </DialogClose>
            <Button
                variant="destructive"
                size="sm"
                disabled={purgingArchived}
                onClick={() => void purgeArchived()}
            >
                {purgingArchived ? <Loader2 className="animate-spin" /> : <Trash2 />} 全部删除
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

{/* 批量移动（框选 / 复选后） */}
<Dialog open={batchMoveOpen} onOpenChange={setBatchMoveOpen}>
    <DialogContent className="sm:max-w-sm">
        <DialogHeader>
            <DialogTitle>移动 {checked.size} 条到…</DialogTitle>
            <DialogDescription>移动直接生效，并记入整理版本历史（可回滚）。</DialogDescription>
        </DialogHeader>
        <Select value={batchTarget} onValueChange={setBatchTarget}>
            <SelectTrigger className="w-full">
                <SelectValue placeholder="选择目标目录" />
            </SelectTrigger>
            <SelectContent className="max-h-72">
                {flatFolders.map(f => (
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
                disabled={!batchTarget}
                onClick={() => {
                    setBatchMoveOpen(false)
                    void batchPatch({ folderId: batchTarget }, n => `已移动 ${n} 条`)
                }}
            >
                <ChevronRight /> 移动
            </Btn>
        </DialogFooter>
    </DialogContent>
</Dialog>

{/* 批量删除（二次确认；规范红线③：删除永不自动执行） */}
<Dialog open={batchDeleteOpen} onOpenChange={setBatchDeleteOpen}>
    <DialogContent className="sm:max-w-md">
        <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
                <Trash2 className="text-destructive size-5" />
                删除 {checked.size} 条书签
            </DialogTitle>
            <DialogDescription>
                该操作不可恢复，关联的正文缓存与快照将一并删除。只是不想被打扰的话，建议用「归档」（可恢复）。
            </DialogDescription>
        </DialogHeader>
        <DialogFooter>
            <DialogClose asChild>
                <Btn>取消</Btn>
            </DialogClose>
            <Button variant="destructive" size="sm" onClick={() => void batchDelete()}>
                <Trash2 /> 删除
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
        </>
    )
}
