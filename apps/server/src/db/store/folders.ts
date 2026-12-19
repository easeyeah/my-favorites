import {
    INBOX_FOLDER_TITLE,
    PRIVATE_FOLDER_NAME,
    isBrowserPermanentFolderId,
    isVirtualLibraryFolderName,
    normalizeFolderPath,
    sortFoldersByName,
    stripVirtualRootPrefix,
    type BookmarkRootScope,
} from '@mf/shared'
import { newId, now } from '../connection'
import { BrowserReimportError } from '../reimport-guard'
import { type FolderRow, folderChangePayload } from './rows'
import type { Store } from '../store'

export interface ImportedFolderPathInput {
    folderPath: string[]
    root?: BookmarkRootScope
    browserFolderIds?: string[]
}

/**
 * D152：同一次导入的来源图必须自洽（重导跨所有暂存批次）；只比较来源元数据，不拿应用目录
 * 当前名称/位置反推身份。追加导入时应用目录可能已手动改名/搬家，既有绑定仍是唯一真相。
 * 复用写入闸的结构化错误契约，让普通 ingest 和重导都返回明确 error/hint。
 */
export function createImportedFolderSourceValidator(deviceId?: string): (input: ImportedFolderPathInput) => void {
    const sources = new Map<string, string>()
    return input => {
        const { folderPath, root, browserFolderIds: ids } = input
        if (root !== undefined && root !== 'bar' && root !== 'other') {
            throw new BrowserReimportError('invalid_folder_source', '来源目录 root 无效，请重新读取浏览器书签。', 400)
        }
        if (ids === undefined) return
        if (!deviceId) {
            throw new BrowserReimportError('folder_source_device_required', '来源目录 ID 需要本机 deviceId，请重新连接扩展并读取书签。', 400)
        }
        if (
            root === undefined || !Array.isArray(ids) || ids.length !== folderPath.length || ids.length > 16 ||
            ids.some(id => typeof id !== 'string' || id.length < 1 || id.length > 64 || isBrowserPermanentFolderId(id)) ||
            folderPath.some(name => typeof name !== 'string' || name.length === 0 || name.length > 256)
        ) {
            throw new BrowserReimportError('invalid_folder_source', '来源目录 ID 链必须与目录路径逐级对齐并带 root，且不能包含浏览器平台根，请重新读取。', 400)
        }
        for (let i = 0; i < ids.length; i++) {
            const source = JSON.stringify([root, i === 0 ? null : ids[i - 1], folderPath[i]])
            const previous = sources.get(ids[i]!)
            if (previous !== undefined && previous !== source) {
                throw new BrowserReimportError('folder_source_conflict', '同一来源目录的父目录、root 或名称不一致，原书签库未改变，请重新读取完整浏览器树。')
            }
            sources.set(ids[i]!, source)
        }
    }
}

/** 同父/root/name 的精确候选；不剥编号、不按内容或相似名称猜身份。 */
function importedCandidates(store: Store, name: string, parentId: string | null, root: string): FolderRow[] {
    return store.db.prepare(`SELECT f.* FROM folders f WHERE f.name = ? AND IFNULL(f.root,'bar') = ?
        AND (f.parent_id = ? OR (? IS NULL AND (f.parent_id IS NULL OR f.parent_id NOT IN (SELECT id FROM folders))))
        ORDER BY (f.parent_id IS NULL) DESC, f.sort, f.rowid`).all(name, root, parentId, parentId) as unknown as FolderRow[]
}

function isSystemBranch(store: Store, folder: FolderRow): boolean {
    const seen = new Set<string>()
    let current: FolderRow | undefined = folder
    while (current) {
        if (current.is_system_inbox === 1 || seen.has(current.id)) return true
        seen.add(current.id)
        current = current.parent_id ? store.getFolder(current.parent_id) : undefined
    }
    return false
}

/** 系统盒冲突不认领来源 ID；普通安全落点仍按显式 root 隔离。 */
function importedFallback(store: Store, root: string): FolderRow {
    for (let suffix = 0; ; suffix++) {
        const name = suffix === 0 ? '未整理' : suffix === 1 ? '未整理（导入）' : `未整理（导入 ${suffix}）`
        const candidates = importedCandidates(store, name, null, root)
        if (candidates.some(folder => isSystemBranch(store, folder))) continue
        return candidates[0] ?? store.createFolder(name, null, 'imported', false, root)
    }
}

const SYSTEM_IMPORT_PATH = Symbol('system_import_path')

export const foldersMethods = {
    // ---------- 变更日志（多端同步） ----------
    // D46 防回环的发起设备标记已迁至请求上下文（tenancy.currentSyncDevice）：
    // sync-apply 以 runAsSyncDevice 包裹执行体，产生的变更日志自动携带发起设备
    //（该设备 pullChanges 时被排除）；其他改动路径无上下文，device=null 全员下发。
    // D67 由单例可变字段改为 ALS——多用户下全局字段会跨用户污染防回环标记。

    // ---------- folders ----------
    /**
     * D111：目录顺序 = 目录名的本地化自然序（shared sortFoldersByName）——目录树、扩展目录下拉、
     * 整理提示词的目录清单、导航站分组、导出都从这里取顺序。此前直接返回 SQL 的 sort 序：
     * sort 是建目录时间片（Date.now() % 1e9，约 11.6 天回绕），排出来是「各路径首次被导入的先后」，
     * 用户看到的是「B01、B10、B02…」。SQL 仍按 sort 排好作并列次序：名称分不出先后的目录
     * （同名、仅大小写不同）保持先建的在前，matchFolderExact 与 findFolderByName 取到同一行。
     */
    listFolders(this: Store): FolderRow[] {
        const rows = this.db.prepare('SELECT * FROM folders ORDER BY sort, name').all() as unknown as FolderRow[]
        return sortFoldersByName(rows)
    },

    getFolder(this: Store, id: string): FolderRow | undefined {
        return this.db.prepare('SELECT * FROM folders WHERE id = ?').get(id) as FolderRow | undefined
    },

    /** 目录重命名（收纳盒等系统目录拒绝改名）。D81 复核 R05：递增 rev，变更载荷带 root/rev */
    renameFolder(this: Store, id: string, name: string): FolderRow | undefined {
        const row = this.getFolder(id)
        if (!row || row.is_system_inbox === 1) return undefined
        if (!row.parent_id && isVirtualLibraryFolderName(name)) return undefined
        this.db.prepare('UPDATE folders SET name = ?, rev = rev + 1 WHERE id = ?').run(name, id)
        const after = this.getFolder(id)!
        this.recordChange('folder', id, 'upsert', folderChangePayload(after))
        return after
    },

    /** 系统收纳盒改名：仅供 /inbox/setup 幂等校准（D36 术语迁移），用户面重命名仍走 renameFolder */
    renameSystemFolder(this: Store, id: string, name: string): FolderRow | undefined {
        const row = this.getFolder(id)
        if (!row) return undefined
        this.db.prepare('UPDATE folders SET name = ?, rev = rev + 1 WHERE id = ?').run(name, id)
        const after = this.getFolder(id)!
        this.recordChange('folder', id, 'upsert', folderChangePayload(after))
        return after
    },

    findFolderByName(this: Store, name: string): FolderRow | undefined {
        return this.db.prepare('SELECT * FROM folders WHERE name = ? ORDER BY sort LIMIT 1').get(name) as
            FolderRow | undefined
    },

    /**
     * 目录子树 ID 集合（含自身）。D89：目录级整理/资料提取的作用域——
     * 树是扁平 parent_id 结构，用一次全量目录表在内存做闭包，避免递归 SQL。
     */
    folderSubtreeIds(this: Store, folderId: string): string[] {
        const folders = this.listFolders()
        const children = new Map<string | null, string[]>()
        for (const f of folders) {
            const key = f.parent_id ?? null
            const arr = children.get(key) ?? []
            arr.push(f.id)
            children.set(key, arr)
        }
        const out: string[] = []
        const queue = [folderId]
        const seen = new Set<string>()
        while (queue.length > 0) {
            const id = queue.shift()!
            if (seen.has(id)) continue
            seen.add(id)
            out.push(id)
            for (const child of children.get(id) ?? []) queue.push(child)
        }
        return out
    },

    /** D81 §3-A：同父同名同根查找（folder.create 幂等绑定用；根级含悬空父，与 ensurePath 同口径） */
    findFolderUnder(this: Store, name: string, parentId: string | null, root = 'bar'): FolderRow | undefined {
        return (
            parentId
                ? this.db
                      .prepare(
                          "SELECT * FROM folders WHERE name = ? AND parent_id = ? AND IFNULL(root,'bar') = ? LIMIT 1",
                      )
                      .get(name, parentId, root)
                : this.db
                      .prepare(
                          `SELECT * FROM folders WHERE name = ?
             AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM folders))
             AND IFNULL(root,'bar') = ?
             ORDER BY (parent_id IS NULL) DESC, sort, name LIMIT 1`,
                      )
                      .get(name, root)
        ) as FolderRow | undefined
    },

    /** 初次同步只认领本设备尚未占用的候选；同名兄弟是不同实体，不按名称合并。 */
    findUnclaimedFolderUnder(this: Store, 
        name: string,
        parentId: string | null,
        root: string,
        deviceId: string,
    ): FolderRow | undefined {
        return this.db
            .prepare(
                `SELECT f.* FROM folders f
       WHERE f.name = ? AND IFNULL(f.root,'bar') = ?
         AND (f.parent_id = ? OR (? IS NULL AND (f.parent_id IS NULL OR f.parent_id NOT IN (SELECT id FROM folders))))
         AND NOT EXISTS (SELECT 1 FROM folder_identity i WHERE i.device_id = ? AND i.app_folder_id = f.id)
       ORDER BY (f.parent_id IS NULL) DESC, f.sort, f.rowid LIMIT 1`,
            )
            .get(name, root, parentId, parentId, deviceId) as FolderRow | undefined
    },

    createFolder(this: Store, 
        name: string,
        parentId: string | null,
        source = 'user',
        isSystemInbox = false,
        root = 'bar',
    ): FolderRow {
        if (!parentId && !isSystemInbox && isVirtualLibraryFolderName(name)) {
            throw new Error('virtual_root_folder')
        }
        const row: FolderRow = {
            id: newId(),
            parent_id: parentId,
            name,
            sort: Date.now() % 1e9,
            source,
            is_system_inbox: isSystemInbox ? 1 : 0,
            created_at: now(),
            root,
            rev: 0,
        }
        this.db
            .prepare(
                'INSERT INTO folders (id, parent_id, name, sort, source, is_system_inbox, created_at, root, rev) VALUES (?,?,?,?,?,?,?,?,0)',
            )
            .run(row.id, row.parent_id, row.name, row.sort, row.source, row.is_system_inbox, row.created_at, root)
        this.recordChange('folder', row.id, 'upsert', folderChangePayload(row))
        return row
    },

    /** 沿 folderPath 逐级 find-or-create（ingest 的目录树映射）。D81：root 维度隔离同名目录 */
    ensurePath(this: Store, path: string[], root = 'bar'): FolderRow {
        let parentId: string | null = null
        let current: FolderRow | null = null
        for (const name of normalizeFolderPath(path)) {
            // D79：根级匹配含「悬空父」目录（parent_id 指向不存在的 id，如传入浏览器根 "1"）——
            // 扩展 fetchAppFolders 的路径构造把悬空父视同根级，ensurePath 必须同口径，
            // 否则同名根目录被重复创建（create 绑定尊重目录后暴露：绑定把书签移进重复目录）
            const stmt = current
                ? this.db.prepare(
                      "SELECT * FROM folders WHERE name = ? AND parent_id = ? AND IFNULL(root,'bar') = ? LIMIT 1",
                  )
                : this.db.prepare(
                      `SELECT * FROM folders WHERE name = ?
             AND (parent_id IS NULL OR parent_id NOT IN (SELECT id FROM folders))
             AND IFNULL(root,'bar') = ?
             ORDER BY (parent_id IS NULL) DESC, sort, name LIMIT 1`,
                  )
            const found = (current ? stmt.get(name, current.id, root) : stmt.get(name, root)) as FolderRow | undefined
            current = found ?? this.createFolder(name, parentId, 'imported', false, root)
            parentId = current.id
        }
        // 空路径同样保留来源根；不能在递归 fallback 中把 other 丢成 bar。
        return current ?? this.ensurePath(['未整理'], root)
    },

    /**
     * D152 导入共同落点：可靠 source 链按设备 + 浏览器目录 ID 优先复用，不改名/搬家；
     * 初次绑定只认领本设备未占用的同父/root/name 普通目录。同名兄弟是不同实体。
     * 目录创建与身份写入共用 SAVEPOINT，可嵌入 D151 的整库提交事务。
     */
    ensureImportedPath(this: Store, input: ImportedFolderPathInput, deviceId?: string): FolderRow {
        const stripped = stripVirtualRootPrefix(input.folderPath)
        const normalized: ImportedFolderPathInput = {
            ...input,
            folderPath: stripped.path,
            ...(input.browserFolderIds ? { browserFolderIds: input.browserFolderIds.slice(stripped.dropped) } : {}),
        }
        createImportedFolderSourceValidator(deviceId)(normalized)
        const root = normalized.root ?? 'bar'
        try {
            return this.inSavepoint('mf_imported_path', () => {
                // 浏览器原生投递口即使位于另一根/服务端尚未 setup，也不能绑定为普通目录。
                if (normalized.folderPath.includes(INBOX_FOLDER_TITLE)) throw SYSTEM_IMPORT_PATH
                const ids = normalized.browserFolderIds
                const bound = ids?.map(id => this.resolveBoundFolderId(deviceId!, id))
                if (bound?.some(id => id && isSystemBranch(this, this.getFolder(id)!))) throw SYSTEM_IMPORT_PATH
                let current: FolderRow | undefined
                for (let i = 0; i < normalized.folderPath.length; i++) {
                    const appId = bound?.[i]
                    if (appId) {
                        current = this.getFolder(appId)!
                        const occupied = this.db.prepare(`SELECT 1 FROM folder_identity
                            WHERE device_id = ? AND app_folder_id = ? AND browser_folder_id != ? LIMIT 1`)
                            .get(deviceId!, appId, ids![i]!)
                        if (occupied) {
                            throw new BrowserReimportError('folder_source_conflict', '现有目录被本机多个来源 ID 占用，不能按名称合并；请重新读取并确认来源。')
                        }
                    } else {
                        // 已绑定父目录可能被用户跨根搬家：新子目录继承其应用 root，绝不搬回旧来源位置。
                        const targetRoot = current?.root === 'other' ? 'other' : current ? 'bar' : root
                        const parentId = current?.id ?? null
                        const name = normalized.folderPath[i]!
                        const candidates = importedCandidates(this, name, parentId, targetRoot)
                        if (candidates.some(folder => isSystemBranch(this, folder))) throw SYSTEM_IMPORT_PATH
                        current = (ids
                            ? this.findUnclaimedFolderUnder(name, parentId, targetRoot, deviceId!)
                            : candidates[0]) ?? this.createFolder(name, parentId, 'imported', false, targetRoot)
                    }
                    if (ids) this.upsertFolderIdentity({ deviceId: deviceId!, browserFolderId: ids[i]!, appFolderId: current.id })
                }
                return current ?? importedFallback(this, root)
            })
        } catch (error) {
            // 回滚可能已创建的祖先/绑定后再落安全目录，不把系统盒/子树的来源 ID 绑给未整理。
            if (error === SYSTEM_IMPORT_PATH) {
                return this.inSavepoint('mf_imported_fallback', () => importedFallback(this, root))
            }
            if (error instanceof Error && error.message.startsWith('folder_identity_')) {
                throw new BrowserReimportError('folder_source_conflict', '来源目录身份发生冲突，原目录绑定未改变，请重新读取浏览器书签。')
            }
            throw error
        }
    },

    /**
     * D81 §3-A / 复核 R04：目录搬家（reparent）——父目录与根归属纳入同一次移动。
     *  - 根继承：搬到某父目录下 → 继承该父的 root；搬到根级（newParentId=null）→ 取 newRoot ?? 当前 root；
     *  - 跨根移动 → 子孙 root 在同一事务内一致更新（root 逐行存储，不更新则子树路径键与另一根串号）；
     *  - 无变化判定 = 父相同 **且** 根相同（两端 parent_id 同为 null 的跨根移动不是 noop）；
     *  - 校验父存在、禁止成环；系统收纳盒不可移动。
     * 变更日志 op=move，载荷 {to, parent_id, root, rev} 供同步引擎搬运浏览器节点并推进修订缓存。
     */
    moveFolder(this: Store, id: string, newParentId: string | null, newRoot?: string): FolderRow | undefined {
        const row = this.getFolder(id)
        if (!row || row.is_system_inbox === 1) return undefined
        if (newParentId === null && isVirtualLibraryFolderName(row.name)) return undefined
        const curRoot = row.root === 'other' ? 'other' : 'bar'
        let targetRoot = curRoot
        if (newParentId !== null) {
            const parent = this.getFolder(newParentId)
            if (!parent) return undefined
            // 成环校验：从新父沿 parent_id 上溯，命中自身即成环
            let cur: FolderRow | undefined = parent
            const seen = new Set<string>()
            while (cur && !seen.has(cur.id)) {
                if (cur.id === id) return undefined
                seen.add(cur.id)
                cur = cur.parent_id ? this.getFolder(cur.parent_id) : undefined
            }
            if (newParentId === id) return undefined
            targetRoot = parent.root === 'other' ? 'other' : 'bar'
        } else if (newRoot === 'other' || newRoot === 'bar') {
            targetRoot = newRoot
        }
        if ((row.parent_id ?? null) === newParentId && targetRoot === curRoot) return row // noop：父与根都未变
        this.db.exec('SAVEPOINT mf_move_folder')
        try {
            this.db.prepare('UPDATE folders SET parent_id = ?, rev = rev + 1 WHERE id = ?').run(newParentId, id)
            if (targetRoot !== curRoot) this.updateSubtreeRoot(id, targetRoot)
            this.recordChange('folder', id, 'move', {
                id,
                to: newParentId,
                name: row.name,
                parent_id: newParentId,
                root: targetRoot,
                rev: (row.rev ?? 0) + 1,
            })
            this.db.exec('RELEASE mf_move_folder')
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_move_folder')
            this.db.exec('RELEASE mf_move_folder')
            throw err
        }
        return this.getFolder(id)
    },

    /** 子孙 root 一致更新（递归 CTE；R04：子树跨根搬家事务内同改） */
    updateSubtreeRoot(this: Store, rootId: string, root: string): void {
        this.db
            .prepare(
                `WITH RECURSIVE sub(id) AS (
           SELECT ?
           UNION ALL
           SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
         )
         UPDATE folders SET root = ? WHERE id IN (SELECT id FROM sub)`,
            )
            .run(rootId, root)
    },

    inboxFolder(this: Store): FolderRow | undefined {
        return this.db.prepare('SELECT * FROM folders WHERE is_system_inbox = 1 LIMIT 1').get() as FolderRow | undefined
    },

    /**
     * D170：自动范围永不参与的目录子树——系统收纳盒 + 「私人收藏」（敏感内容专用目录，D43）及其后代。
     * 消费方：整库整理范围（D110）、导航站「全部目录」模式的固定排除。同一规则只留这一份实现。
     */
    protectedFolderIds(this: Store): string[] {
        const ids: string[] = []
        for (const f of this.listFolders()) {
            if (f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) ids.push(...this.folderSubtreeIds(f.id))
        }
        return ids
    },

    /**
     * D147：按原 id 复活目录行（realign 撤销专用）——撤销 move 需要原目录已存在才能落回。
     * 与 createFolder 不同：保留原 id/parent/root/sort，使引用该 id 的 move 逆放回原位。
     */
    recreateFolder(
        this: Store,
        row: { id: string; name: string; parent_id: string | null; root?: string; sort?: number; source?: string },
    ): void {
        if (this.getFolder(row.id)) return // 已存在（用户手动重建过）则不覆盖
        this.db
            .prepare(
                'INSERT INTO folders (id, parent_id, name, sort, source, is_system_inbox, created_at, root, rev) VALUES (?,?,?,?,?,0,?,?,0)',
            )
            .run(
                row.id,
                row.parent_id,
                row.name,
                row.sort ?? Date.now() % 1e9,
                row.source ?? 'user',
                now(),
                row.root ?? 'bar',
            )
        this.recordChange(
            'folder',
            row.id,
            'upsert',
            folderChangePayload({
                id: row.id,
                parent_id: row.parent_id,
                name: row.name,
                sort: row.sort ?? 0,
                source: row.source ?? 'user',
                is_system_inbox: 0,
                created_at: now(),
                root: row.root ?? 'bar',
                rev: 0,
            } as FolderRow),
        )
    },

    deleteFolderIfEmpty(this: Store, id: string): boolean {
        if (this.getFolder(id)?.is_system_inbox === 1) return false
        const hasChildren = this.db.prepare('SELECT 1 FROM folders WHERE parent_id = ? LIMIT 1').get(id)
        const hasBookmarks = this.db.prepare('SELECT 1 FROM bookmarks WHERE folder_id = ? LIMIT 1').get(id)
        if (hasChildren || hasBookmarks) return false
        const folderName = this.getFolder(id)?.name ?? ''
        this.db.prepare('DELETE FROM folders WHERE id = ?').run(id)
        this.deleteFolderIdentitiesForApp(id) // D81：目录身份随目录删除清理
        // D73：载荷带目录名——同步引擎按名定位浏览器对应目录（id 映射在目录删除后无法反查）
        this.recordChange('folder', id, 'delete', { id, name: folderName })
        return true
    },

    /**
     * D56：目录树删除（浏览器删目录 → 库同步）。子优先递归删「子目录 + 全部子书签 + 本目录」，
     * 不受 deleteFolderIfEmpty 的"仅空目录"限制（那会导致父目录在子目录未删时删不掉而残留）。
     * 系统收纳盒拒绝。事务包裹保证原子；书签走 deleteBookmark（记日志 + 给他设备排 remove，
     * skipMirrorRemoveForDevice 跳过发起设备——其浏览器节点已删，无需回程）。
     */
    deleteFolderTree(this: Store, 
        id: string,
        opts: { skipMirrorRemoveForDevice?: string } = {},
    ): { folders: number; bookmarks: number } {
        const folder = this.getFolder(id)
        if (!folder || folder.is_system_inbox === 1) return { folders: 0, bookmarks: 0 }
        const acc = { folders: 0, bookmarks: 0 }
        // D81：SAVEPOINT 替代 BEGIN——可嵌套于 sync-apply 的每操作 SAVEPOINT（原子性不变）
        this.db.exec('SAVEPOINT mf_dft')
        try {
            this.deleteFolderTreeInner(id, opts, acc)
            this.db.exec('RELEASE mf_dft')
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_dft')
            this.db.exec('RELEASE mf_dft')
            throw err
        }
        return acc
    },

    /** 子优先递归（事务由外层 deleteFolderTree 统一管理，避免嵌套 BEGIN） */
    deleteFolderTreeInner(this: Store, 
        id: string,
        opts: { skipMirrorRemoveForDevice?: string },
        acc: { folders: number; bookmarks: number },
    ): void {
        const children = this.db.prepare('SELECT id FROM folders WHERE parent_id = ?').all(id) as Array<{ id: string }>
        for (const c of children) this.deleteFolderTreeInner(c.id, opts, acc)
        const bms = this.db.prepare('SELECT id FROM bookmarks WHERE folder_id = ?').all(id) as Array<{ id: string }>
        for (const b of bms) {
            this.deleteBookmark(b.id, opts)
            acc.bookmarks++
        }
        const folderName = this.getFolder(id)?.name ?? ''
        this.db.prepare('DELETE FROM folders WHERE id = ?').run(id)
        this.deleteFolderIdentitiesForApp(id) // D81：目录身份随树删清理
        // D73：载荷带目录名（同上）
        this.recordChange('folder', id, 'delete', { id, name: folderName })
        acc.folders++
    },

    /**
     * 目录树 + 计数聚合（设计原则：计数由服务端 GROUP BY 聚合，
     * 客户端不拉全量书签数数——上万书签也是一次轻查询）
     */
    folderTree(this: Store, privateVisibleOnly: boolean): Array<{
        id: string
        name: string
        parent_id: string | null
        is_system_inbox: number
        directCount: number
        totalCount: number
    }> {
        const folders = this.listFolders()
        // 仅管理树跟随收藏夹，未映射目录稳定保留 D111 自然序。
        const order = this.db.prepare(`
            SELECT value AS id, key AS pos FROM json_each(
                (SELECT value FROM sync_meta WHERE key = 'browser_order'), '$.folders')
        `).all() as { id: string; pos: number }[]
        const ranks = new Map(order.map(row => [row.id, row.pos]))
        folders.sort((a, b) => (ranks.get(a.id) ?? order.length) - (ranks.get(b.id) ?? order.length))
        const counts = new Map<string, number>()
        const rows = this.db
            .prepare(
                'SELECT folder_id, COUNT(*) as c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL GROUP BY folder_id',
            )
            .all() as unknown as Array<{ folder_id: string; c: number }>
        for (const r of rows) counts.set(r.folder_id, r.c)
        // 排除私密书签的计数（与列表可见性一致）
        if (privateVisibleOnly) {
            const visibleCounts = new Map<string, number>()
            const visRows = this.db
                .prepare(
                    'SELECT folder_id, COUNT(*) as c FROM bookmarks WHERE is_private = 0 AND archived_into IS NULL AND materialized_at IS NULL GROUP BY folder_id',
                )
                .all() as unknown as Array<{ folder_id: string; c: number }>
            for (const r of visRows) visibleCounts.set(r.folder_id, r.c)
            for (const f of folders) {
                counts.set(f.id, visibleCounts.get(f.id) ?? 0)
            }
        }
        // 子孙聚合：后序遍历（多轮收敛处理任意深度）
        const byParent = new Map<string | null, typeof folders>()
        for (const f of folders) {
            const arr = byParent.get(f.parent_id) ?? []
            arr.push(f)
            byParent.set(f.parent_id, arr)
        }
        const totalCache = new Map<string, number>()
        const computeTotal = (id: string, seen = new Set<string>()): number => {
            if (totalCache.has(id)) return totalCache.get(id)!
            if (seen.has(id)) return counts.get(id) ?? 0 // 防环
            seen.add(id)
            let total = counts.get(id) ?? 0
            for (const child of byParent.get(id) ?? []) {
                total += computeTotal(child.id, seen)
            }
            totalCache.set(id, total)
            return total
        }
        return folders.map(f => ({
            id: f.id,
            name: f.name,
            parent_id: f.parent_id,
            is_system_inbox: f.is_system_inbox,
            directCount: counts.get(f.id) ?? 0,
            totalCount: computeTotal(f.id),
        }))
    },
}
