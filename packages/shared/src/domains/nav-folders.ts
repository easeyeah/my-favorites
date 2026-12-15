import { compareFolderNames } from './organize/folder-order'

interface Folder {
    id: string
    parent_id: string | null
    name: string
}

export interface NavFolder<T> {
    folderId: string
    parentId: string | null
    name: string
    items: T[]
    total: number
    clicks: number
}

/**
 * 输入必须是已通过范围校验的条目。只向上保留有公开后代的节点。
 * 指定目录以最高的已选节点为根，单独分享的书签不携带目录信息。
 * 按目录而非逐书签回溯，断链和环都能终止。
 */
export function navFolders<T extends { folder_id: string }>(
    folders: readonly Folder[],
    items: readonly T[],
    scope: { mode: 'all' | 'custom'; folderIds: readonly string[] },
    compare: (a: NavFolder<T>, b: NavFolder<T>) => number = compareFolderNames,
    clicks?: (item: T) => number,
): NavFolder<T>[] {
    const index = new Map(folders.map(f => [f.id, f]))
    const selected = new Set(scope.folderIds)
    const visible = new Map<string, NavFolder<T>>()
    const owners = new Map<string, NavFolder<T>>()
    const make = (folderId: string, name: string, parentId: string | null): NavFolder<T> =>
        ({ folderId, name, parentId, items: [], total: 0, clicks: 0 })

    function resolve(id: string) {
        const chain: Folder[] = []
        const seen = new Set<string>()
        let root = -1
        let current = index.get(id)
        while (current && !seen.has(current.id)) {
            seen.add(current.id)
            if (scope.mode === 'all' || selected.has(current.id)) root = chain.length
            chain.push(current)
            current = current.parent_id ? index.get(current.parent_id) : undefined
        }
        if (root < 0) {
            const fallback = visible.get('standalone') ?? make('standalone', scope.mode === 'all' ? '未整理' : '单独发布', null)
            visible.set(fallback.folderId, fallback)
            return fallback
        }
        let parentId: string | null = null
        for (let i = root; i >= 0; i--) {
            const f = chain[i]!
            if (!visible.has(f.id)) visible.set(f.id, make(f.id, f.name, parentId))
            parentId = f.id
        }
        return visible.get(id)!
    }
    for (const item of items) {
        const owner = owners.get(item.folder_id) ?? resolve(item.folder_id)
        owners.set(item.folder_id, owner)
        owner.items.push(item)
        owner.clicks += clicks?.(item) ?? 0
    }
    const children = new Map<string | null, NavFolder<T>[]>()
    for (const group of visible.values()) {
        const siblings = children.get(group.parentId) ?? []
        siblings.push(group)
        children.set(group.parentId, siblings)
        group.total = group.items.length
    }
    // 逆先序聚合子树，再按同级排序，避免深目录递归栈。
    const queue = [...(children.get(null) ?? [])]
    for (const group of queue) {
        for (const child of children.get(group.folderId) ?? []) queue.push(child)
    }
    for (const group of queue.reverse()) {
        const parent = group.parentId && visible.get(group.parentId)
        if (parent) {
            parent.total += group.total
            parent.clicks += group.clicks
        }
    }
    const result: NavFolder<T>[] = []
    const stack = (children.get(null) ?? []).sort(compare).reverse()
    while (stack.length) {
        const group = stack.pop()!
        result.push(group)
        for (const child of (children.get(group.folderId) ?? []).sort(compare).reverse()) stack.push(child)
    }
    return result
}
