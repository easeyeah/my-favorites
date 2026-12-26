import { sha256Text } from '../../security/hash'
import type { Store, OrganizeTaskRow } from '../../db/store'
import { bookmarkGate } from '../sensitive/sensitive'
import { SensitiveSemanticIndex } from '../sensitive/sensitive-semantic'

export const ORGANIZE_FOLDER_LIST_CAP = 80
export const ORGANIZE_EVENT_CAP = 800

export interface OrganizeVisionFolder {
    id: string
    parentId: string | null
    root: string
    name: string
    path: string
    directCount: number
    subtreeCount: number
    empty: boolean
    aiCreated: boolean
    mutable: boolean
    fingerprint: string
    rev: number
    titles: Array<{ title: string }>
    listedTitles: number
    truncated: boolean
}

export interface OrganizeVision {
    folderCount: number
    listedTitles: number
    truncatedFolders: number
    treeFingerprint: string
    publicIds: Set<string>
    folders: OrganizeVisionFolder[]
}

export function assembleOrganizeVision(store: Store, selected?: ReadonlySet<string>): OrganizeVision {
    const rows = store.listFolders()
    const publicIds = new Set<string>()
    const excluded = new Set(store.protectedFolderIds())
    const inboxId = selected?.size ? store.inboxFolder()?.id : null
    const gate = bookmarkGate(store, { semantic: new SensitiveSemanticIndex(store) })
    const byId = new Map<string, OrganizeVisionFolder>()
    const children = new Map<string, string[]>()
    const members = new Map<string, Array<[string, number]>>()
    for (const row of rows) {
        byId.set(row.id, {
            id: row.id,
            parentId: row.parent_id,
            root: row.root ?? 'bar',
            name: row.name,
            path: store.folderPath(row.id).join(' / '),
            rev: row.rev ?? 0,
            directCount: 0,
            subtreeCount: 0,
            empty: true,
            aiCreated: row.source === 'ai_created',
            mutable: !excluded.has(row.id),
            fingerprint: '',
            titles: [],
            listedTitles: 0,
            truncated: false,
        })
        if (row.parent_id) {
            const siblings = children.get(row.parent_id) ?? []
            siblings.push(row.id)
            children.set(row.parent_id, siblings)
        }
    }
    for (const b of store.organizeBookmarkInventory()) {
        const folder = byId.get(b.folder_id)
        if (!folder) continue
        folder.directCount++
        const stamps = members.get(folder.id) ?? []
        stamps.push([b.id, b.content_revision ?? 0])
        members.set(folder.id, stamps)
        const original = b.materialized_at && b.materialized_from_folder_id && byId.get(b.materialized_from_folder_id)
        if (original) original.mutable = false
        if (b.archived_into || b.materialized_at || b.status === 'archived' || gate(b)) {
            folder.mutable = false
            continue
        }
        if (excluded.has(folder.id)) {
            if (folder.id === inboxId && selected?.has(b.id)) publicIds.add(b.id)
            continue
        }
        publicIds.add(b.id)
        if (b.title) folder.titles.push({ title: b.title.slice(0, 80) })
    }
    // Any protected descendant or restoration reference protects the enclosing subtree.
    const visit = (f: OrganizeVisionFolder, visiting: Set<string>): void => {
        if (f.fingerprint) return
        if (visiting.has(f.id)) {
            f.mutable = false
            return
        }
        visiting.add(f.id)
        f.subtreeCount = f.directCount
        const descendants: string[] = []
        for (const id of (children.get(f.id) ?? []).sort()) {
            const child = byId.get(id)!
            visit(child, visiting)
            f.mutable &&= child.mutable
            f.subtreeCount += child.subtreeCount
            descendants.push(child.fingerprint)
        }
        visiting.delete(f.id)
        f.empty = f.mutable && f.subtreeCount === 0
        f.listedTitles = f.titles.length
        f.fingerprint = sha256Text(
            JSON.stringify([f.id, f.parentId, f.path, f.rev, f.mutable, members.get(f.id), descendants]),
        )
    }
    for (const f of byId.values()) visit(f, new Set())
    const folders = [...byId.values()].filter(f => !excluded.has(f.id)).sort((a, b) => a.id.localeCompare(b.id))
    return {
        folderCount: folders.length,
        listedTitles: folders.reduce((n, f) => n + f.listedTitles, 0),
        truncatedFolders: 0,
        treeFingerprint: sha256Text(JSON.stringify(folders.map(f => [f.id, f.parentId, f.rev, f.name]))),
        publicIds,
        folders,
    }
}

export function structureScope(store: Store, task: Pick<OrganizeTaskRow, 'scope' | 'folder_id'>): Set<string> {
    if (task.scope === 'selection') return new Set()
    return new Set(
        task.scope === 'folder' ? store.folderSubtreeIds(task.folder_id) : store.listFolders().map(f => f.id),
    )
}

export function visionSummary({ folderCount, listedTitles, truncatedFolders }: OrganizeVision) {
    return { folderCount, listedTitles, truncatedFolders }
}
