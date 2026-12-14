import { PRIVATE_FOLDER_NAME, sortFoldersByName } from '@mf/shared'
import { newId, now } from '../connection'
import { type FolderRow, folderChangePayload } from './rows'
import type { Store } from '../store'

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
        for (const name of path) {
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
        // path 为空时落到根下的"未整理"（ loose 书签不分根，统一落 bar 的未整理）
        return current ?? this.ensurePath(['未整理'])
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
