/**
 * D156 分类池膨胀治理：目录合并执行（用户显式操作）。
 *
 * 红线③：合并永不自动执行——本服务只服务用户点「合并」。
 * 撤销：store.mergeFoldersAtomic 在同一事务内写 organize_version
 * （actions = [move…, pruneFolder…]，rollback 逆序 → 先复活目录树、再逆放书签），
 * 用户从版本历史整批撤销，走既有 rollback 内核。
 */
import type { Store } from '../../db/store'
import { assertLibraryWriteAllowed } from '../../db/reimport-guard'

export interface FolderMergeOutcome {
    ok: true
    movedBookmarks: number
    removedFolders: number
    versionId: string
    fromId: string
    toId: string
}

export interface FolderMergeError {
    ok: false
    error: string
    hint: string
    status: 400 | 404 | 409
}

export function mergeFolders(
    store: Store,
    input: { fromFolderId?: string; toFolderId?: string },
): FolderMergeOutcome | FolderMergeError {
    assertLibraryWriteAllowed(store.db)
    const fromFolderId = input.fromFolderId
    const toFolderId = input.toFolderId
    if (!fromFolderId || !toFolderId) {
        return { ok: false, error: 'ids_required', hint: '请选择要合并的两个目录。', status: 400 }
    }
    if (fromFolderId === toFolderId) {
        return { ok: false, error: 'same_folder', hint: '不能把目录合并到自身。', status: 400 }
    }
    const from = store.getFolder(fromFolderId)
    const to = store.getFolder(toFolderId)
    if (!from || !to) {
        return { ok: false, error: 'not_found', hint: '目录不存在或已被删除，请刷新后重试。', status: 404 }
    }
    if (from.is_system_inbox === 1 || to.is_system_inbox === 1) {
        return { ok: false, error: 'system_folder', hint: '收纳盒等系统目录不参与合并。', status: 400 }
    }
    try {
        const r = store.mergeFoldersAtomic(
            fromFolderId,
            toFolderId,
            `合并目录「${from.name}」→「${to.name}」`,
        )
        return { ok: true, ...r, fromId: fromFolderId, toId: toFolderId }
    } catch (err) {
        const msg = String(err)
        if (msg.includes('merge_system_folder')) {
            return { ok: false, error: 'system_folder', hint: '收纳盒等系统目录不参与合并。', status: 400 }
        }
        if (msg.includes('merge_folder_not_found')) {
            return { ok: false, error: 'not_found', hint: '目录已被删除，请刷新后重试。', status: 404 }
        }
        if (msg.includes('merge_same_folder')) {
            return { ok: false, error: 'same_folder', hint: '不能把目录合并到自身。', status: 400 }
        }
        throw err
    }
}
