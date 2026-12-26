/**
 * D234：移动落点的可搜索目录列表。
 * 目录很多时不再把全部路径摊进下拉框；按层级浏览，也可按名称或路径过滤。
 */
import { useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { ScrollArea } from '@/components/ui/scroll-area'
import { inboxLabel } from '@/lib/library-view'
import type { FolderTreeNode } from '@/lib/api'
import { cn } from '@/lib/utils'

export interface FolderPickRow {
    id: string
    name: string
    path: string
    depth: number
}

function displayName(folder: FolderTreeNode): string {
    return folder.is_system_inbox === 1 ? inboxLabel(folder.name) : folder.name
}

/** 目录树 → 先序行：父目录在前、子目录紧随；悬空父目录按根处理 */
export function flattenFolderPickRows(tree: FolderTreeNode[], excludeIds?: ReadonlySet<string>): FolderPickRow[] {
    const byId = new Map(tree.map(f => [f.id, f]))
    const children = new Map<string | null, FolderTreeNode[]>()
    for (const f of tree) {
        if (excludeIds?.has(f.id)) continue
        const key = f.parent_id && byId.has(f.parent_id) && !excludeIds?.has(f.parent_id) ? f.parent_id : null
        const arr = children.get(key) ?? []
        arr.push(f)
        children.set(key, arr)
    }
    const pathOf = (f: FolderTreeNode): string => {
        const parts = [displayName(f)]
        const seen = new Set<string>([f.id])
        let p = f.parent_id ? byId.get(f.parent_id) : undefined
        while (p && !seen.has(p.id)) {
            seen.add(p.id)
            parts.unshift(displayName(p))
            p = p.parent_id ? byId.get(p.parent_id) : undefined
        }
        return parts.join(' / ')
    }
    const rows: FolderPickRow[] = []
    const walk = (parentId: string | null, depth: number, ancestors: Set<string>) => {
        for (const f of children.get(parentId) ?? []) {
            if (ancestors.has(f.id)) continue
            rows.push({ id: f.id, name: displayName(f), path: pathOf(f), depth })
            const next = new Set(ancestors)
            next.add(f.id)
            walk(f.id, depth + 1, next)
        }
    }
    walk(null, 0, new Set())
    return rows
}

export function FolderPickList({
    tree,
    value,
    onChange,
    excludeIds,
    includeRoot = false,
    rootLabel = '根级（顶层）',
}: {
    tree: FolderTreeNode[]
    value: string
    onChange: (id: string) => void
    excludeIds?: ReadonlySet<string>
    includeRoot?: boolean
    rootLabel?: string
}) {
    const [query, setQuery] = useState('')
    const rows = useMemo(() => flattenFolderPickRows(tree, excludeIds), [tree, excludeIds])
    const q = query.trim().toLowerCase()
    const visible = q ? rows.filter(r => r.path.toLowerCase().includes(q) || r.name.toLowerCase().includes(q)) : rows
    const showRoot = includeRoot && (!q || rootLabel.toLowerCase().includes(q))

    return (
        <div className="flex flex-col gap-2">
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
            {visible.length === 0 && !showRoot ? (
                <p className="text-muted-foreground py-6 text-center text-xs">没有匹配的目录</p>
            ) : (
                <ScrollArea className="bg-muted/40 max-h-72 rounded-lg">
                <div
                    role="listbox"
                    aria-label="选择目录"
                    className="p-1"
                >
                    {showRoot && (
                        <button
                            type="button"
                            role="option"
                            aria-selected={value === '__root__'}
                            onClick={() => onChange('__root__')}
                            className={cn(
                                'data-row flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-[13px]',
                                value === '__root__' && 'bg-primary/10 text-primary font-medium',
                            )}
                        >
                            {rootLabel}
                        </button>
                    )}
                    {visible.map(row => {
                        const selected = value === row.id
                        return (
                            <button
                                key={row.id}
                                type="button"
                                role="option"
                                aria-selected={selected}
                                aria-label={row.path}
                                onClick={() => onChange(row.id)}
                                className={cn(
                                    'data-row flex w-full items-center rounded-lg py-1.5 pr-2.5 text-left text-[13px]',
                                    selected && 'bg-primary/10 text-primary font-medium',
                                )}
                                style={{ paddingLeft: q ? 10 : 10 + row.depth * 14 }}
                            >
                                <span className="min-w-0 truncate">{q ? row.path : row.name}</span>
                            </button>
                        )
                    })}
                </div>
                </ScrollArea>
            )}
        </div>
    )
}
