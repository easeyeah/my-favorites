import { db, nid, type MockCtx } from '../db'
import { folderTree, subtreeIds } from '../helpers'

export function handleFolders(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // D139 parity：/folders 扁平（与真实 listFolders 同形，无计数）；/folders/tree 才带 directCount/totalCount
    if (method === 'GET' && path === '/folders/tree') return folderTree()
    if (method === 'GET' && path === '/folders') return db.folders.map(f => ({ ...f }))

    if (method === 'POST' && path === '/folders') {
        const body = (ctx.body ?? {}) as { name: string; parentId?: string }
        db.folders.push({ id: nid('f'), name: body.name, parent_id: body.parentId ?? null, is_system_inbox: 0 })
        return { ok: true }
    }

    if (method === 'PATCH' && seg[0] === 'folders' && seg.length === 2) {
        const body = (ctx.body ?? {}) as { name?: string; parentId?: string | null }
        const f = db.folders.find(x => x.id === seg[1])
        if (!f || f.is_system_inbox === 1) return { error: 'not_found_or_system' }
        if (body.parentId !== undefined) {
            const parentId = body.parentId || null
            if (parentId && !db.folders.some(x => x.id === parentId)) return { error: 'invalid_move' }
            // 防成环：目标不能是自身或自身后代（与服务端 moveFolder 同口径）
            if (parentId && subtreeIds(f.id).has(parentId)) return { error: 'invalid_move' }
            f.parent_id = parentId
        }
        if (body.name?.trim()) f.name = body.name.trim()
        if (body.parentId === undefined && !body.name?.trim()) return { error: 'name_or_parentId_required' }
        return f
    }

    if (method === 'DELETE' && seg[0] === 'folders' && seg.length === 2) {
        const f = db.folders.find(x => x.id === seg[1])
        if (!f) return undefined
        if (f.is_system_inbox === 1) return { error: 'system_folder' }
        // D73/D89 演示态同口径：树删（目录 + 子目录 + 书签 + 关联资料）
        const ids = subtreeIds(f.id)
        const removedBookmarks = db.bookmarks.filter(b => ids.has(b.folder_id))
        db.folders = db.folders.filter(x => !ids.has(x.id))
        db.bookmarks = db.bookmarks.filter(b => !ids.has(b.folder_id))
        const alive = new Set(db.bookmarks.map(b => b.id))
        db.materials = db.materials.filter(m => alive.has(m.bookmark_id))
        return { ok: true, folders: ids.size - 1, bookmarks: removedBookmarks.length }
    }
    return undefined
}
