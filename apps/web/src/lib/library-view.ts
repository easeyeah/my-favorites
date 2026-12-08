import type { Bookmark, FolderTreeNode } from '@/lib/api'

export type LibraryStatusFilter = 'all' | 'dead' | 'normal' | 'archived' | 'duplicate'

export const apiStatus = (status: LibraryStatusFilter) => (
    status === 'all' ? undefined : status === 'dead' ? 'invalid' : status
)

export const dedupeById = (rows: Bookmark[]): Bookmark[] => {
    const seen = new Set<string>()
    return rows.filter(row => (seen.has(row.id) ? false : (seen.add(row.id), true)))
}

export const inboxLabel = (name: string): string => `📥 ${name.replace(/^(?:\u{1F4E5}\s*)+/u, '')}`

export const folderPathOf = (tree: FolderTreeNode[], id: string): string => {
    const byId = new Map(tree.map(folder => [folder.id, folder]))
    const parts: string[] = []
    let folder = byId.get(id)
    while (folder) {
        parts.unshift(folder.is_system_inbox === 1 ? inboxLabel(folder.name) : folder.name)
        folder = folder.parent_id ? byId.get(folder.parent_id) : undefined
    }
    return parts.join(' / ') || '未整理'
}
