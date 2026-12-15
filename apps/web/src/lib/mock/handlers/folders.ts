import { normalizeFolderName } from '@mf/shared'
import { db, nid, type MockCtx, type MockDb } from '../db'
import { folderTree, privateVisibleIn, subtreeIds } from '../helpers'

export function handleFolders(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // D139 parity：/folders 扁平（与真实 listFolders 同形，无计数）；/folders/tree 才带 directCount/totalCount
    // G：计数随 X-MF-Private 切换（与服务端 folderTree 同一契约，演示态的树与列表同一口径）
    if (method === 'GET' && path === '/folders/tree') return folderTree(!privateVisibleIn(ctx))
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
    // ---------- D156 目录同义体检与合并（与真实端同契约：合并/忽略都需显式请求） ----------

    if (method === 'GET' && path === '/folders/synonym-suggestions') {
        return { suggestions: db.folderSynonymSuggestions.filter(x => x.status === 'open').map(decorate) }
    }

    if (method === 'POST' && path === '/folders/synonym-suggestions/scan') {
        // 演示态：与真实端同判据（名称归一相等）现算同层目录对，零语义猜测
        for (let i = 0; i < db.folders.length; i++) {
            for (let j = i + 1; j < db.folders.length; j++) {
                const a = db.folders[i]!
                const b = db.folders[j]!
                if (a.is_system_inbox === 1 || b.is_system_inbox === 1) continue
                if ((a.parent_id ?? null) !== (b.parent_id ?? null)) continue
                if (normalizeFolderName(a.name) !== normalizeFolderName(b.name)) continue
                const [from, to] = a.id < b.id ? [a, b] : [b, a]
                const exists = db.folderSynonymSuggestions.find(
                    s => s.from_folder_id === from.id && s.to_folder_id === to.id,
                )
                if (exists) {
                    if (exists.status === 'dismissed') continue
                    exists.status = 'open'
                    continue
                }
                db.folderSynonymSuggestions.push({
                    id: `fs-${++db.seq}`,
                    from_folder_id: from.id,
                    to_folder_id: to.id,
                    method: 'name',
                    score: 1,
                    status: 'open',
                    evidence: JSON.stringify({ nameEqual: true, nameSimilarity: 1, hostOverlap: null }),
                    created_at: new Date().toISOString(),
                    updated_at: new Date().toISOString(),
                })
            }
        }
        return { ok: true, suggestions: db.folderSynonymSuggestions.filter(x => x.status === 'open').map(decorate) }
    }

    if (method === 'POST' && seg[0] === 'folders' && seg[1] === 'synonym-suggestions' && seg[3] === 'dismiss') {
        const s = db.folderSynonymSuggestions.find(x => x.id === seg[2] && x.status === 'open')
        if (!s) return { error: 'not_found' }
        s.status = 'dismissed'
        return { ok: true }
    }

    if (method === 'POST' && path === '/folders/merge') {
        const body = (ctx.body ?? {}) as { fromFolderId?: string; toFolderId?: string }
        const from = db.folders.find(x => x.id === body.fromFolderId)
        const to = db.folders.find(x => x.id === body.toFolderId)
        if (!body.fromFolderId || !body.toFolderId) return { error: 'ids_required' }
        if (body.fromFolderId === body.toFolderId) return { error: 'same_folder' }
        if (!from || !to) return { error: 'not_found' }
        if (from.is_system_inbox === 1 || to.is_system_inbox === 1) return { error: 'system_folder' }
        // 与真实端同语义：子树书签移到 to（相对结构用同名子目录复用），from 树删除
        const ids = subtreeIds(from.id)
        // 移动前数清子树内书签（合并回执如实——D62 失败可观测同源：数字不凑）
        const movedBookmarks = db.bookmarks.filter(b => ids.has(b.folder_id)).length
        const depthOf = (id: string): number => {
            let d = 0
            let cur = db.folders.find(x => x.id === id)
            while (cur?.parent_id && cur.parent_id !== from!.id) {
                cur = db.folders.find(x => x.id === cur!.parent_id)
                d++
                if (d > 32) break
            }
            return d
        }
        const ordered = [...ids].sort((a, b) => depthOf(a) - depthOf(b))
        for (const fid of ordered) {
            const rel =
                fid === from.id
                    ? []
                    : (() => {
                          const chain: string[] = []
                          let cur = db.folders.find(x => x.id === fid)
                          while (cur && cur.id !== from!.id) {
                              chain.unshift(cur.name)
                              cur = db.folders.find(x => x.id === cur!.parent_id)
                          }
                          return chain
                      })()
            let target = to
            for (const name of rel) {
                const found = db.folders.find(x => x.name === name && x.parent_id === target.id)
                if (found) target = found
                else {
                    const created = { id: nid('f'), name, parent_id: target.id, is_system_inbox: 0 }
                    db.folders.push(created)
                    target = created
                }
            }
            for (const b of db.bookmarks) if (b.folder_id === fid) b.folder_id = target.id
        }
        const removedFolders = ids.size
        db.folders = db.folders.filter(x => !ids.has(x.id))
        const s = db.folderSynonymSuggestions.find(
            x => x.from_folder_id === from.id && x.to_folder_id === to.id && x.status === 'open',
        )
        if (s) s.status = 'merged'
        db.folderSynonymSuggestions = db.folderSynonymSuggestions.filter(
            x => x.status === 'open' && x.from_folder_id !== from.id && x.to_folder_id !== from.id,
        )
        return { movedBookmarks, removedFolders, versionId: `v-merge-${++db.seq}` }
    }
    return undefined
}

/** D156：建议行补齐两侧名称/计数（与真实端 JOIN 口径一致） */
function decorate(s: MockDb['folderSynonymSuggestions'][number]) {
    const from = db.folders.find(x => x.id === s.from_folder_id)
    const to = db.folders.find(x => x.id === s.to_folder_id)
    const count = (id: string) => db.bookmarks.filter(b => b.folder_id === id).length
    return {
        ...s,
        from_name: from?.name ?? '',
        to_name: to?.name ?? '',
        aCount: count(s.from_folder_id),
        bCount: count(s.to_folder_id),
    }
}
