/**
 * D170：导航站「选择目录」弹窗——搜索框 + 按层级缩进的多选列表。
 * 真实库上百个目录，逐个平铺成胶囊没人愿意用；列表只在需要时打开，可搜。
 * 勾父目录 = 整棵子树生效（与发布递归子目录同语义），子目录行标「已含」不可重复勾；
 * lockedIds（全部目录模式下固定不公开的目录）勾选态锁定、不可改。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Search } from 'lucide-react'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Btn } from '@/components/shared'
import type { FolderTreeNode } from '@/lib/api'
import { cn } from '@/lib/utils'

interface PickerRow {
    id: string
    name: string
    /** 完整路径（搜索匹配与搜索态显示用） */
    path: string
    depth: number
    count: number
}

/** 目录树（扁平 + parent_id）→ 先序排列的行：父目录在前、子目录紧随；悬空父目录按根处理 */
function flatten(tree: FolderTreeNode[]): PickerRow[] {
    const byId = new Map(tree.map(f => [f.id, f]))
    const children = new Map<string | null, FolderTreeNode[]>()
    for (const f of tree) {
        const key = f.parent_id && byId.has(f.parent_id) ? f.parent_id : null
        const arr = children.get(key) ?? []
        arr.push(f)
        children.set(key, arr)
    }
    const pathOf = (f: FolderTreeNode): string => {
        const parts = [f.name]
        const seen = new Set<string>([f.id])
        let p = f.parent_id ? byId.get(f.parent_id) : undefined
        while (p && !seen.has(p.id)) {
            seen.add(p.id)
            parts.unshift(p.name)
            p = p.parent_id ? byId.get(p.parent_id) : undefined
        }
        return parts.join(' / ')
    }
    const rows: PickerRow[] = []
    const walk = (parentId: string | null, depth: number, ancestors: Set<string>) => {
        for (const f of children.get(parentId) ?? []) {
            if (ancestors.has(f.id)) continue
            rows.push({ id: f.id, name: f.name, path: pathOf(f), depth, count: f.totalCount })
            const next = new Set(ancestors)
            next.add(f.id)
            walk(f.id, depth + 1, next)
        }
    }
    walk(null, 0, new Set())
    return rows
}

export function NavFolderPicker({
    open,
    onOpenChange,
    candidates,
    selected,
    lockedIds,
    title,
    description,
    onConfirm,
}: {
    open: boolean
    onOpenChange: (open: boolean) => void
    /** 可选的目录（调用方已剔除收纳盒；含空目录——以后才会填内容的目录也能提前排除） */
    candidates: FolderTreeNode[]
    selected: ReadonlySet<string>
    /** 固定不公开的目录子树：显示为已选且不可改 */
    lockedIds?: ReadonlySet<string>
    title: string
    description: string
    onConfirm: (next: Set<string>) => void
}) {
    const rows = useMemo(() => flatten(candidates), [candidates])
    const [draft, setDraft] = useState<Set<string>>(new Set())
    const [query, setQuery] = useState('')
    // 每次打开从当前已选起步、清空搜索；关闭不保留草稿
    const selectedRef = useRef(selected)
    selectedRef.current = selected
    useEffect(() => {
        if (open) {
            setDraft(new Set(selectedRef.current))
            setQuery('')
        }
    }, [open])

    const byId = useMemo(() => new Map(candidates.map(f => [f.id, f])), [candidates])
    const parentOf = useMemo(() => new Map(candidates.map(f => [f.id, f.parent_id])), [candidates])
    /** id 自身的全部后代（勾父目录时移除冗余的子孙选择） */
    const descendantIds = (id: string): string[] => {
        const out: string[] = []
        const seen = new Set<string>([id])
        const queue = candidates.filter(f => f.parent_id === id).map(f => f.id)
        while (queue.length > 0) {
            const cur = queue.shift()!
            if (seen.has(cur)) continue
            seen.add(cur)
            out.push(cur)
            queue.push(...candidates.filter(f => f.parent_id === cur).map(f => f.id))
        }
        return out
    }
    /** 最近的已选祖先（它整棵子树已生效，本行不可重复勾） */
    const coveredBy = (id: string): string | null => {
        const seen = new Set<string>()
        let p = parentOf.get(id) ?? null
        while (p && !seen.has(p)) {
            seen.add(p)
            if (draft.has(p)) return p
            p = parentOf.get(p) ?? null
        }
        return null
    }

    const toggle = (id: string) => {
        if (lockedIds?.has(id) || coveredBy(id) !== null) return
        setDraft(prev => {
            const next = new Set(prev)
            if (next.has(id)) {
                next.delete(id)
            } else {
                for (const d of descendantIds(id)) next.delete(d)
                next.add(id)
            }
            return next
        })
    }

    const q = query.trim().toLowerCase()
    const visible = q ? rows.filter(r => r.path.toLowerCase().includes(q)) : rows

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    <DialogDescription>{description}</DialogDescription>
                </DialogHeader>
                <div className="relative">
                    <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2" />
                    <Input
                        value={query}
                        onChange={e => setQuery(e.target.value)}
                        placeholder="搜索目录"
                        aria-label="搜索目录"
                        className="h-8 pl-8 text-[13px]"
                        autoFocus
                    />
                </div>
                {candidates.length === 0 ? (
                    <p className="text-muted-foreground py-6 text-center text-xs">暂无目录，先去书签库整理</p>
                ) : visible.length === 0 ? (
                    <p className="text-muted-foreground py-6 text-center text-xs">没有匹配的目录</p>
                ) : (
                    <ScrollArea className="max-h-72">
                    <div role="listbox" aria-multiselectable="true" aria-label={title} className="space-y-0.5">
                        {visible.map(row => {
                            const locked = lockedIds?.has(row.id) === true
                            const covered = coveredBy(row.id)
                            // 父目录已选 = 整棵子树生效：子目录行按「已选」呈现，只是不可重复勾
                            const checked = locked || covered !== null || draft.has(row.id)
                            return (
                                <button
                                    key={row.id}
                                    type="button"
                                    role="option"
                                    aria-selected={checked}
                                    disabled={locked || covered !== null}
                                    onClick={() => toggle(row.id)}
                                    className={cn(
                                        'data-row flex w-full items-center gap-2 rounded-lg py-1.5 pr-2.5 text-left text-[13px]',
                                        (locked || covered !== null) && 'cursor-default',
                                    )}
                                    style={{ paddingLeft: q ? 10 : 10 + row.depth * 14 }}
                                >
                                    <span
                                        aria-hidden
                                        className={cn(
                                            'flex size-4 shrink-0 items-center justify-center rounded border',
                                            checked ? 'border-primary bg-primary text-primary-foreground' : 'border-border',
                                        )}
                                    >
                                        {checked && <Check className="size-3" />}
                                    </span>
                                    <span className="list-title min-w-0 flex-1 truncate" data-current={checked}>{q ? row.path : row.name}</span>
                                    {locked && <span className="text-muted-foreground shrink-0 text-xs">固定不公开</span>}
                                    {covered !== null && (
                                        <span className="text-muted-foreground shrink-0 text-xs">
                                            已含于「{byId.get(covered)?.name ?? ''}」
                                        </span>
                                    )}
                                    <span className="text-muted-foreground w-10 shrink-0 text-right text-xs tabular-nums">
                                        {row.count}
                                    </span>
                                </button>
                            )
                        })}
                    </div>
                    </ScrollArea>
                )}
                <DialogFooter>
                    <span className="text-muted-foreground mr-auto text-xs">已选 {draft.size} 个目录</span>
                    <DialogClose asChild>
                        <Btn>取消</Btn>
                    </DialogClose>
                    <Btn
                        primary
                        onClick={() => {
                            onConfirm(draft)
                            onOpenChange(false)
                        }}
                    >
                        完成
                    </Btn>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
