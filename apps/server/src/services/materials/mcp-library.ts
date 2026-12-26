/**
 * D240：原生收藏夹 MCP 工具面——按目录列出、建目录、改、移；删除只出待确认清单。
 */
import { canonicalizeUrl, matchCategoryFolderGlobally } from '@mf/shared'
import { newId, now } from '../../db/connection'
import type { Store } from '../../db/store'
import type { BookmarkRow, FolderRow } from '../../db/store/rows'

export const MCP_WRITE_TOOLS = new Set([
    'bookmarks_add',
    'bookmarks_update',
    'bookmarks_move',
    'bookmarks_remove',
    'folders_create',
    'folders_update',
    'folders_move',
    'folders_remove',
    'deletes_confirm',
    'deletes_dismiss',
    'bookmarks_convert',
])

export const MCP_PENDING_DELETES_PREF = 'mcp_pending_deletes'
const PENDING_DELETE_CAP = 100

export interface McpPendingDelete {
    id: string
    kind: 'bookmark' | 'folder'
    target_id: string
    title: string
    url: string | null
    folder_path: string[]
    bookmark_count: number
    created_at: string
}

type ToolOut = { ok: true; payload: Record<string, unknown> } | { ok: false; message: string }

function folderPathOf(store: Store, folderId: string | null): string[] {
    if (!folderId) return []
    return store.folderPath(folderId)
}

function slimBookmark(store: Store, r: BookmarkRow): Record<string, unknown> {
    const cache = store.getCache(r.id)
    return {
        id: r.id,
        title: r.title,
        url: r.url_canonical,
        folder_id: r.folder_id,
        folder_path: folderPathOf(store, r.folder_id),
        status: r.status,
        summary: cache?.l1_summary ?? null,
        tags: cache?.l1_tags ?? [],
        has_full_text: typeof cache?.l2_text === 'string' && cache.l2_text.length > 0,
        collected_at: r.added_at,
    }
}

function visibleBookmark(store: Store, id: string): BookmarkRow | undefined {
    const bm = store.getBookmark(id)
    if (!bm || bm.is_private === 1 || bm.materialized_at || bm.archived_into) return undefined
    return bm
}

function subtreeHasPrivate(store: Store, folderId: string): boolean {
    const ids = new Set(store.folderSubtreeIds(folderId))
    return store.listBookmarks({ limit: 'all' }).some(b => ids.has(b.folder_id) && b.is_private === 1)
}

function resolveFolder(
    store: Store,
    args: Record<string, unknown>,
    idKey: string,
    nameKey: string,
): FolderRow | undefined {
    const id = typeof args[idKey] === 'string' ? args[idKey].trim() : ''
    if (id) return store.getFolder(id)
    const name = typeof args[nameKey] === 'string' ? args[nameKey].trim() : ''
    if (!name) return undefined
    const hit = matchCategoryFolderGlobally(store.listFolders(), name)
    return hit ? store.getFolder(hit.id) : undefined
}

function num(v: unknown, dflt: number, max: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1), max) : dflt
}

function offsetOf(v: unknown): number {
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0
}

export function listPendingDeletes(store: Store): McpPendingDelete[] {
    const raw = store.getPref(MCP_PENDING_DELETES_PREF)
    return Array.isArray(raw) ? (raw as McpPendingDelete[]) : []
}

function savePendingDeletes(store: Store, rows: McpPendingDelete[]): void {
    store.setPref(MCP_PENDING_DELETES_PREF, rows.slice(0, PENDING_DELETE_CAP))
}

function enqueuePending(store: Store, item: Omit<McpPendingDelete, 'id' | 'created_at'>): McpPendingDelete {
    const rows = listPendingDeletes(store).filter(r => !(r.kind === item.kind && r.target_id === item.target_id))
    const row: McpPendingDelete = { ...item, id: newId(), created_at: now() }
    savePendingDeletes(store, [row, ...rows])
    return row
}

export function confirmPendingDelete(store: Store, id: string): { ok: true; deleted: McpPendingDelete } | { ok: false; error: string; hint: string } {
    const rows = listPendingDeletes(store)
    const item = rows.find(r => r.id === id)
    if (!item) return { ok: false, error: 'not_found', hint: '待确认删除不存在或已处理。' }
    if (item.kind === 'bookmark') {
        const bm = store.getBookmark(item.target_id)
        if (!bm) {
            savePendingDeletes(store, rows.filter(r => r.id !== id))
            return { ok: false, error: 'not_found', hint: '书签已不存在。' }
        }
        if (bm.is_private === 1) return { ok: false, error: 'private_bookmark', hint: '私密书签不能通过 MCP 删除。' }
        store.deleteBookmark(item.target_id)
    } else {
        const folder = store.getFolder(item.target_id)
        if (!folder) {
            savePendingDeletes(store, rows.filter(r => r.id !== id))
            return { ok: false, error: 'not_found', hint: '目录已不存在。' }
        }
        if (folder.is_system_inbox === 1) return { ok: false, error: 'system_folder', hint: '系统收纳盒不能删除。' }
        if (subtreeHasPrivate(store, folder.id)) {
            return { ok: false, error: 'private_bookmark', hint: '目录内含私密书签，不能通过 MCP 删除。' }
        }
        store.deleteFolderTree(item.target_id)
    }
    savePendingDeletes(store, rows.filter(r => r.id !== id))
    return { ok: true, deleted: item }
}

export function dismissPendingDelete(store: Store, id: string): boolean {
    const rows = listPendingDeletes(store)
    if (!rows.some(r => r.id === id)) return false
    savePendingDeletes(store, rows.filter(r => r.id !== id))
    return true
}

function pendingIdsOf(args: Record<string, unknown>): string[] {
    if (Array.isArray(args.ids)) return args.ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    if (typeof args.id === 'string' && args.id.trim()) return [args.id.trim()]
    return []
}

export function callLibraryTool(store: Store, name: string, args: Record<string, unknown>): ToolOut | null {
    if (name === 'bookmarks_list') {
        const folder = resolveFolder(store, args, 'folder_id', 'folder')
        if (!folder) return { ok: false, message: 'folder_id or unique folder name is required' }
        const limit = num(args.limit, 50, 200)
        const offset = offsetOf(args.offset)
        const filter = { folderId: folder.id, includePrivate: false, browserOrder: true, limit, offset }
        const rows = store.listBookmarks(filter)
        return {
            ok: true,
            payload: {
                folder_id: folder.id,
                folder_path: folderPathOf(store, folder.id),
                count: rows.length,
                total: store.countBookmarksPage({ folderId: folder.id, includePrivate: false }),
                bookmarks: rows.map(r => slimBookmark(store, r)),
            },
        }
    }

    if (name === 'folders_create') {
        const name = typeof args.name === 'string' ? args.name.trim() : ''
        if (!name) return { ok: false, message: 'name is required' }
        let parent: FolderRow | undefined
        if (args.parent_id !== undefined || args.parent !== undefined) {
            parent = resolveFolder(store, args, 'parent_id', 'parent')
            if (!parent) return { ok: false, message: 'parent folder not found or ambiguous' }
            if (parent.is_system_inbox === 1) return { ok: false, message: 'cannot create under inbox' }
        }
        try {
            const created = store.createFolder(name, parent?.id ?? null, 'user', false, parent?.root ?? 'bar')
            const versionId = store.saveVersion(
                null,
                [
                    {
                        type: 'createFolder',
                        folderId: created.id,
                        name: created.name,
                        createdParentId: created.parent_id ?? null,
                        createdRoot: created.root === 'other' ? 'other' : 'bar',
                    },
                ],
                { label: 'MCP 新建目录' },
            )
            return {
                ok: true,
                payload: {
                    id: created.id,
                    name: created.name,
                    parent_id: created.parent_id,
                    path: folderPathOf(store, created.id),
                    version_id: versionId,
                },
            }
        } catch (err) {
            if (err instanceof Error && err.message === 'virtual_root_folder') {
                return { ok: false, message: 'virtual_root_folder: 不能建成浏览器永久根同名目录' }
            }
            throw err
        }
    }

    if (name === 'folders_update') {
        const folder = resolveFolder(store, args, 'id', 'folder')
        const next = typeof args.name === 'string' ? args.name.trim() : ''
        if (!folder) return { ok: false, message: 'folder not found or ambiguous' }
        if (!next) return { ok: false, message: 'name is required' }
        if (folder.is_system_inbox === 1) return { ok: false, message: 'system_folder' }
        const renamed = store.renameFolder(folder.id, next)
        if (!renamed) return { ok: false, message: 'rename failed' }
        const versionId = store.saveVersion(
            null,
            [{ type: 'rename', folderId: folder.id, fromName: folder.name, toName: next, revAfter: renamed.rev ?? 0 }],
            { label: 'MCP 重命名目录' },
        )
        return {
            ok: true,
            payload: { id: renamed.id, name: renamed.name, path: folderPathOf(store, renamed.id), version_id: versionId },
        }
    }

    if (name === 'folders_move') {
        const folder = resolveFolder(store, args, 'id', 'folder')
        if (!folder) return { ok: false, message: 'folder not found or ambiguous' }
        if (folder.is_system_inbox === 1) return { ok: false, message: 'system_folder' }
        if (args.parent_id === undefined && args.parent === undefined) {
            return { ok: false, message: 'parent_id or parent required (null parent_id moves to root)' }
        }
        let parentId: string | null = null
        if (args.parent_id === null || args.parent === null || args.parent === '') parentId = null
        else {
            const parent = resolveFolder(store, args, 'parent_id', 'parent')
            if (!parent) return { ok: false, message: 'parent folder not found or ambiguous' }
            if (parent.is_system_inbox === 1) return { ok: false, message: 'cannot move under inbox' }
            parentId = parent.id
        }
        const moved = store.moveFolder(folder.id, parentId)
        if (!moved) return { ok: false, message: 'invalid_move' }
        const versionId = store.saveVersion(
            null,
            [
                {
                    type: 'moveFolder',
                    folderId: folder.id,
                    fromParentId: folder.parent_id,
                    toParentId: parentId,
                    fromRoot: folder.root === 'other' ? 'other' : 'bar',
                    toRoot: moved.root === 'other' ? 'other' : 'bar',
                    revAfter: moved.rev ?? 0,
                },
            ],
            { label: 'MCP 移动目录' },
        )
        return {
            ok: true,
            payload: {
                id: moved.id,
                parent_id: moved.parent_id,
                path: folderPathOf(store, moved.id),
                version_id: versionId,
            },
        }
    }

    if (name === 'bookmarks_update') {
        const id = typeof args.id === 'string' ? args.id : ''
        const bm = visibleBookmark(store, id)
        if (!bm) return { ok: false, message: `bookmark not found: ${id}` }
        const fields: { title?: string; description?: string; url_raw?: string; url_canonical?: string; url_key_version?: number } = {}
        if (typeof args.title === 'string' && args.title.trim()) fields.title = args.title.trim()
        if (typeof args.description === 'string') fields.description = args.description.slice(0, 2000)
        if (typeof args.url === 'string' && args.url.trim() && args.url.trim() !== bm.url_raw) {
            const canon = canonicalizeUrl(args.url.trim())
            if (!canon) return { ok: false, message: 'invalid_url' }
            const dup = store.findByCanonical(canon.canonical)
            if (dup && dup.id !== bm.id) {
                if (dup.is_private === 1) return { ok: false, message: 'duplicate_url' }
                return { ok: false, message: `duplicate_url: ${dup.id}` }
            }
            fields.url_raw = args.url.trim()
            fields.url_canonical = canon.canonical
            fields.url_key_version = canon.rulesVersion
            store.clearCache(bm.id)
        }
        if (Object.keys(fields).length === 0) return { ok: false, message: 'title, url or description required' }
        store.updateBookmark(bm.id, fields)
        const after = store.getBookmark(bm.id)!
        const versionId = store.saveVersion(
            null,
            [
                {
                    type: 'updateBookmark',
                    bookmarkId: bm.id,
                    fromTitle: bm.title,
                    toTitle: after.title,
                    fromUrl: bm.url_raw,
                    toUrl: after.url_raw,
                    fromDescription: bm.description,
                    toDescription: after.description,
                    revisionAfter: after.content_revision,
                },
            ],
            { label: 'MCP 编辑书签' },
        )
        return { ok: true, payload: { ...slimBookmark(store, after), version_id: versionId } }
    }

    if (name === 'bookmarks_move') {
        const ids = Array.isArray(args.ids)
            ? args.ids.filter((x): x is string => typeof x === 'string')
            : typeof args.id === 'string'
              ? [args.id]
              : []
        if (ids.length === 0) return { ok: false, message: 'id or ids required' }
        const folder = resolveFolder(store, args, 'folder_id', 'folder')
        if (!folder) return { ok: false, message: 'target folder not found or ambiguous' }
        const visibleIds = ids.filter(id => visibleBookmark(store, id))
        if (visibleIds.length === 0) return { ok: false, message: 'bookmark not found' }
        try {
            const result = store.batchMoveBookmarks(visibleIds, folder.id)
            return {
                ok: true,
                payload: {
                    moved: result.moved,
                    moved_ids: result.movedIds,
                    folder_id: folder.id,
                    folder_path: folderPathOf(store, folder.id),
                    version_id: result.versionId,
                },
            }
        } catch (err) {
            if (String(err).includes('invalid_target_folder')) return { ok: false, message: 'invalid_target_folder' }
            throw err
        }
    }

    if (name === 'bookmarks_remove') {
        const ids = Array.isArray(args.ids)
            ? args.ids.filter((x): x is string => typeof x === 'string')
            : typeof args.id === 'string'
              ? [args.id]
              : []
        if (ids.length === 0) return { ok: false, message: 'id or ids required' }
        const pending: McpPendingDelete[] = []
        for (const id of ids) {
            const bm = visibleBookmark(store, id)
            if (!bm) continue
            pending.push(
                enqueuePending(store, {
                    kind: 'bookmark',
                    target_id: bm.id,
                    title: bm.title,
                    url: bm.url_canonical,
                    folder_path: folderPathOf(store, bm.folder_id),
                    bookmark_count: 1,
                }),
            )
        }
        if (pending.length === 0) return { ok: false, message: 'bookmark not found' }
        return {
            ok: true,
            payload: {
                pending: true,
                deleted: false,
                items: pending,
                hint: '删除尚未执行。请向用户列出将删除的内容，得到本轮明确确认后再调用 deletes_confirm。',
            },
        }
    }

    if (name === 'folders_remove') {
        const folder = resolveFolder(store, args, 'id', 'folder')
        if (!folder) return { ok: false, message: 'folder not found or ambiguous' }
        if (folder.is_system_inbox === 1) return { ok: false, message: 'system_folder' }
        if (subtreeHasPrivate(store, folder.id)) return { ok: false, message: 'private_bookmark' }
        const tree = store.folderTree(true).find(f => f.id === folder.id)
        const item = enqueuePending(store, {
            kind: 'folder',
            target_id: folder.id,
            title: folder.name,
            url: null,
            folder_path: folderPathOf(store, folder.id),
            bookmark_count: tree?.totalCount ?? 0,
        })
        return {
            ok: true,
            payload: {
                pending: true,
                deleted: false,
                item,
                hint: '删除尚未执行。请向用户列出该目录及其中书签，得到本轮明确确认后再调用 deletes_confirm。',
            },
        }
    }

    if (name === 'deletes_pending') {
        const items = listPendingDeletes(store)
        return { ok: true, payload: { count: items.length, items } }
    }

    if (name === 'deletes_confirm') {
        const ids = pendingIdsOf(args)
        if (ids.length === 0) return { ok: false, message: 'id or ids required' }
        const deleted: McpPendingDelete[] = []
        const failed: Array<{ id: string; error: string; hint: string }> = []
        for (const id of ids) {
            const out = confirmPendingDelete(store, id)
            if (out.ok) deleted.push(out.deleted)
            else failed.push({ id, error: out.error, hint: out.hint })
        }
        if (deleted.length === 0) {
            return { ok: false, message: failed[0]?.hint ?? '待确认删除不存在或已处理。' }
        }
        return {
            ok: true,
            payload: {
                deleted: true,
                count: deleted.length,
                items: deleted,
                failed,
            },
        }
    }

    if (name === 'deletes_dismiss') {
        const ids = pendingIdsOf(args)
        if (ids.length === 0) return { ok: false, message: 'id or ids required' }
        const dismissed: string[] = []
        const missing: string[] = []
        for (const id of ids) {
            if (dismissPendingDelete(store, id)) dismissed.push(id)
            else missing.push(id)
        }
        if (dismissed.length === 0) return { ok: false, message: '待确认删除不存在或已处理。' }
        return { ok: true, payload: { dismissed: true, count: dismissed.length, ids: dismissed, missing } }
    }

    return null
}
