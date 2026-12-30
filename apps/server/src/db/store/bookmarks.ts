import { likeContainsPattern, LIKE_ESCAPE_CHAR } from '@mf/shared'
import { newId, now } from '../connection'
import { type BookmarkRow, INVALID_DEAD_COND, INVALID_BASE_WHERE } from './rows'
import type { Store } from '../store'

/** D135：列表过滤口径单点——listBookmarks 与 countBookmarksPage 共用，分页 total 与 items 永远同口径 */
export interface BookmarkListFilter {
    browserOrder?: boolean
    folderId?: string
    /** D89：子树范围（IN 查询，目录级整理/资料扫描用；与 folderId 互斥选择） */
    folderIds?: string[]
    /** D143：元数据关键词（标题/URL/描述模糊匹配——MCP bookmarks_search 与列表筛选共用；正文检索仍走 search()） */
    q?: string
    status?: string
    siteType?: string
    hasSnapshot?: boolean
    /** D135：私密可见性进 SQL（undefined = 不过滤，保持存量调用方行为；false = 排除私密；true = 含私密） */
    includePrivate?: boolean
    /** D104："all" = 全库无截断（整理/查重这类承诺全库的操作专用）；缺省 1000 供分页列表 */
    limit?: number | 'all'
    offset?: number
    /** D237：按收藏时间倒序，忽略置顶；MCP bookmarks_recent 用 */
    recent?: boolean
}

function buildBookmarkFilter(filter?: BookmarkListFilter): {
    where: string
    args: (string | number)[]
    joined: boolean
} {
    const conds: string[] = []
    const args: (string | number)[] = []
    if (filter?.folderId) {
        conds.push('folder_id = ?')
        args.push(filter.folderId)
    }
    if (filter?.folderIds && filter.folderIds.length > 0) {
        const ids = filter.folderIds.slice(0, 500)
        // 极端子树（>500 目录）截断保护 SQL 变量上限——超出的深层分支本轮不进作用域，下轮续扫
        if (filter.folderIds.length > 500) {
            console.warn(`[listBookmarks] folderIds truncated 500/${filter.folderIds.length}`)
        }
        conds.push(`folder_id IN (${ids.map(() => '?').join(',')})`)
        args.push(...ids)
    }
    // D248：「失效」页只列确认失效。status=suspect 保留给旧客户端，迁移后为空。
    const wantSuspect = filter?.status === 'suspect'
    const wantInvalid = filter?.status === 'invalid'
    const joined = wantSuspect || wantInvalid
    if (wantInvalid) {
        conds.push(INVALID_DEAD_COND)
    } else if (wantSuspect) {
        conds.push("b.status = 'suspect'")
    } else if (filter?.status) {
        conds.push('status = ?')
        args.push(filter.status)
    }
    // 站点类型 / 有快照筛选（原型 11；与失效列表的 JOIN 形态互斥使用）
    if (!joined && filter?.siteType) {
        conds.push('site_type = ?')
        args.push(filter.siteType)
    }
    if (!joined && filter?.hasSnapshot) {
        conds.push('id IN (SELECT bookmark_id FROM snapshot)')
    }
    // D135：私密过滤进 WHERE——此前在 LIMIT 之后 JS 过滤，含私密库的页实际条数缩水
    if (filter?.includePrivate === false) {
        conds.push('is_private = 0')
    }
    // D143：元数据关键词（标题/URL/描述）——与 store.search 的正文维度区分：列表/MCP 检索不扫 l2_text
    // D175：字面量 ESCAPE，空模式不进条件
    if (filter?.q) {
        const like = likeContainsPattern(filter.q)
        if (like) {
            const esc = LIKE_ESCAPE_CHAR
            conds.push(
                `(title LIKE ? ESCAPE ? OR url_canonical LIKE ? ESCAPE ? OR IFNULL(description,'') LIKE ? ESCAPE ?)`,
            )
            args.push(like, esc, like, esc, like, esc)
        }
    }
    return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', args, joined }
}

export const bookmarksMethods = {
    // ---------- bookmarks ----------
    getBookmark(this: Store, id: string): BookmarkRow | undefined {
        return this.db.prepare('SELECT * FROM bookmarks WHERE id = ?').get(id) as BookmarkRow | undefined
    },

    /** D173：分块 IN 查询；缺失 id 不进 Map（调用方按「未知权限」保守隐藏） */
    getBookmarksByIds(this: Store, ids: string[]): Map<string, BookmarkRow> {
        const out = new Map<string, BookmarkRow>()
        const unique = [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))]
        const CHUNK = 400
        for (let i = 0; i < unique.length; i += CHUNK) {
            const chunk = unique.slice(i, i + CHUNK)
            const placeholders = chunk.map(() => '?').join(',')
            const rows = this.db
                .prepare(`SELECT * FROM bookmarks WHERE id IN (${placeholders})`)
                .all(...chunk) as unknown as BookmarkRow[]
            for (const row of rows) out.set(row.id, row)
        }
        return out
    },

    findByCanonical(this: Store, urlCanonical: string): BookmarkRow | undefined {
        return this.db.prepare('SELECT * FROM bookmarks WHERE url_canonical = ?').get(urlCanonical) as
            | BookmarkRow
            | undefined
    },

    createBookmark(
        this: Store,
        input: {
            folderId: string
            urlRaw: string
            urlCanonical: string
            title: string
            description?: string | null
            faviconUrl?: string | null
            addedAt?: string
            /** D151：继承的私密标记必须与首次 INSERT/变更日志原子写入，不能先公开再补改。 */
            isPrivate?: boolean | 0 | 1
            /** 查重键规则版本（DEV-13；与 @mf/shared URL_KEY_RULES_VERSION 一致） */
            urlKeyVersion?: number
            /** 仅批量操作在同一同步调用栈内已校验整批配额时提供。 */
            batchCapacityChecked?: true
        },
    ): BookmarkRow {
        if (!input.batchCapacityChecked) this.assertBookmarkCapacity?.(1)
        const row: BookmarkRow = {
            id: newId(),
            folder_id: input.folderId,
            url_raw: input.urlRaw,
            url_canonical: input.urlCanonical,
            title: input.title,
            description: input.description ?? null,
            status: 'normal',
            favicon_url: input.faviconUrl ?? null,
            cover_url: null,
            added_at: input.addedAt ?? now(),
            last_checked_at: null,
            pinned: 0,
            is_private: input.isPrivate ? 1 : 0,
            created_at: now(),
        }
        // 收藏落库、变更日志、新入口持久候选同事务，崩溃不能留下「已收藏但永远未登记」的空窗。
        this.db.exec('SAVEPOINT mf_create_bookmark')
        try {
            this.db
                .prepare(
                    'INSERT INTO bookmarks (id, folder_id, url_raw, url_canonical, title, description, status, favicon_url, cover_url, added_at, last_checked_at, pinned, is_private, created_at, url_key_version) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                )
                .run(
                    row.id,
                    row.folder_id,
                    row.url_raw,
                    row.url_canonical,
                    row.title,
                    row.description,
                    row.status,
                    row.favicon_url,
                    row.cover_url,
                    row.added_at,
                    row.last_checked_at,
                    row.pinned,
                    row.is_private,
                    row.created_at,
                    input.urlKeyVersion ?? 2,
                )
            // D81 R05：完整行含 DB 默认修订，端侧才能固定生成时的 baseRevision。
            this.recordChange('bookmark', row.id, 'upsert', this.getBookmark(row.id)!)
            if (this.getFolder(input.folderId)?.is_system_inbox === 1) this.registerMaterialCandidate(row.id)
            this.db.exec('RELEASE mf_create_bookmark')
            const created = this.getBookmark(row.id)!
            this.onBookmarkWritten?.(created)
            return created
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_create_bookmark')
            this.db.exec('RELEASE mf_create_bookmark')
            throw err
        }
    },

    updateBookmark(this: Store, id: string, fields: Partial<BookmarkRow>): void {
        const before = this.getBookmark(id)
        // 隐藏行的 FK 锚点及生命周期仅由转换/恢复内核修改；普通后台更新不能移出锚点。
        const lifecycleCols = [
            'id',
            'materialized_at',
            'materialized_from_folder_id',
            'materialized_generation',
            'materialized_version_id',
        ]
        const keys = Object.keys(fields).filter(
            k =>
                !lifecycleCols.includes(k) &&
                !(before?.materialized_at && k === 'folder_id') &&
                fields[k as keyof BookmarkRow] !== undefined,
        )
        if (keys.length === 0) return
        const set = keys.map(k => `${k} = ?`).join(', ')
        const vals = keys.map(k => fields[k as keyof BookmarkRow] as string | number | null)
        this.db.prepare(`UPDATE bookmarks SET ${set} WHERE id = ?`).run(...vals, id)
        // A3-4 冲突检测信号：用户手动修改（标题/目录/状态/固定/私密）递增修订版本
        const manualCols = ['title', 'folder_id', 'status', 'pinned', 'is_private', 'url_raw', 'description']
        if (keys.some(k => manualCols.includes(k))) {
            this.db.prepare('UPDATE bookmarks SET content_revision = content_revision + 1 WHERE id = ?').run(id)
        }
        // 隐藏资料更新不得发活 upsert/move（会复活浏览器节点）；materialize 携带完整新修订。
        if (before?.materialized_at) {
            this.recordChange('bookmark', id, 'materialize', this.getBookmark(id)!)
            return
        }
        // D46 双向同步：同步相关字段的修改进变更日志（此前只 create/move/delete 有日志，
        // 改名/置顶不会传播到浏览器侧）。folder_id 变化记 move（与 moveBookmark 同形）。
        // D52：url_raw/description 编辑同样入日志（浏览器侧节点 URL/标题跟随）。
        if (keys.some(k => ['title', 'status', 'pinned', 'is_private', 'url_raw', 'description'].includes(k))) {
            const after = this.getBookmark(id)
            if (after) this.recordChange('bookmark', id, 'upsert', after)
        }
        if (keys.includes('folder_id') && fields.folder_id !== undefined) {
            const after = this.getBookmark(id)
            // D81 复核 R05：move 载荷带 content_revision 与 url_raw——移动本身递增修订，
            // 端侧若仍持旧修订提交后续编辑会假冲突（用户修改被回退）
            this.recordChange('bookmark', id, 'move', {
                from: null,
                to: String(fields.folder_id),
                url: after?.url_canonical,
                url_raw: after?.url_raw,
                title: after?.title,
                folder_id: String(fields.folder_id),
                content_revision: after?.content_revision ?? 0,
            })
        }
    },

    moveBookmark(this: Store, id: string, toFolderId: string): BookmarkRow | undefined {
        const before = this.getBookmark(id)
        if (!before || before.materialized_at) return undefined
        // D46：move 变更日志由 updateBookmark(folder_id) 统一记录，此处不再重复
        this.updateBookmark(id, { folder_id: toFolderId })
        // D97：移动不改变两侧成员计数（计数兜底抓不到），显式置脏新旧目录原型
        if (before.folder_id !== toFolderId) this.markPrototypesDirty([before.folder_id, toFolderId])
        return before
    },

    deleteBookmark(
        this: Store,
        id: string,
        opts: { skipMirrorRemoveForDevice?: string } = {},
    ): BookmarkRow | undefined {
        const before = this.getBookmark(id)
        if (!before) return undefined
        // D44 受控镜像删除 / D46：有浏览器身份映射（A2-1）的书签入队 remove 操作。
        // 服务端只排队；是否真的动浏览器节点由扩展端同步开关决定（默认关）。
        // skipMirrorRemoveForDevice：浏览器→库方向的删除不回程删发起方自己。
        // D81 §3-D-4（D80 Tier2-D）：已同步设备停发镜像 ops——删除由同步引擎 pull 收敛，
        // 镜像 remove 与引擎两套机制搬同一节点是回环/竞态病灶；mirrorGuard 时间窗随之退役。
        for (const ident of this.identitiesForApp(id)) {
            if (opts.skipMirrorRemoveForDevice && ident.device_id === opts.skipMirrorRemoveForDevice) continue
            if (this.deviceSyncEnabled(ident.device_id)) continue
            this.enqueueBrowserOpIdempotent({
                deviceId: ident.device_id,
                op: 'remove',
                browserBookmarkId: ident.browser_bookmark_id,
                payload: { url: before.url_canonical, title: before.title },
            })
        }
        this.db.prepare('DELETE FROM content_cache WHERE bookmark_id = ?').run(id)
        this.db.prepare('DELETE FROM bookmarks WHERE id = ?').run(id)
        this.recordChange('bookmark', id, 'delete', {
            url: before.url_canonical,
            title: before.title,
            folder_id: before.folder_id,
        })
        return before
    },

    /**
     * 清空全部已归档书签（D108 追加；用户显式发起——管理台「清空归档」按钮 + 强二次确认，
     * 红线③不受影响：自动/AI 永不调用）。逐条走 deleteBookmark 内核（浏览器镜像 remove 入队、
     * 变更日志、镜像开关与 skip 语义全部一致），快照行随书签一并移除（文件沿用既有孤儿现状）。
     */
    purgeArchived(this: Store): { deleted: number; freedSnapshots: number } {
        const rows = this.db
            .prepare(
                "SELECT id FROM bookmarks WHERE status = 'archived' AND archived_into IS NULL AND materialized_at IS NULL",
            )
            .all() as Array<{ id: string }>
        let deleted = 0
        let freedSnapshots = 0
        const freeSnap = this.db.prepare('DELETE FROM snapshot WHERE bookmark_id = ?')
        for (const { id } of rows) {
            this.deleteSnapshotIndexForBookmark(id)
            freedSnapshots += Number(freeSnap.run(id).changes)
            if (this.deleteBookmark(id)) deleted++
        }
        return { deleted, freedSnapshots }
    },

    /** D46 首次对齐：本设备全部身份映射 + 应用侧书签是否仍存在（孤儿映射=库已删，浏览器侧待清） */
    identitiesWithState(
        this: Store,
        deviceId: string,
    ): Array<{
        browser_bookmark_id: string
        app_bookmark_id: string
        app_exists: boolean
        materialized: number
        url_raw: string | null
        folder_id: string | null
    }> {
        return this.db
            .prepare(
                `SELECT i.browser_bookmark_id, i.app_bookmark_id,
              (b.id IS NOT NULL AND b.materialized_at IS NULL AND b.archived_into IS NULL) AS app_exists,
              CASE WHEN b.materialized_at IS NOT NULL THEN 1 ELSE 0 END AS materialized,
              b.url_raw,
              b.folder_id
       FROM bookmark_identity i LEFT JOIN bookmarks b ON b.id = i.app_bookmark_id
       WHERE i.device_id = ?`,
            )
            .all(deviceId) as unknown as Array<{
            browser_bookmark_id: string
            app_bookmark_id: string
            app_exists: boolean
            materialized: number
            url_raw: string | null
            folder_id: string | null
        }>
    },

    /**
     * D246：「失效」按目录取数时与检测同为子树。普通列表仍是直属。
     * 收口在列表与计数入口，避免路由各自展开。
     */
    invalidListFilter(this: Store, filter?: BookmarkListFilter): BookmarkListFilter | undefined {
        if (!filter?.folderId) return filter
        if (filter.status !== 'invalid' && filter.status !== 'suspect') return filter
        const { folderId, folderIds: _ignored, ...rest } = filter
        return { ...rest, folderIds: this.folderSubtreeIds(folderId) }
    },

    listBookmarks(this: Store, filter?: BookmarkListFilter): BookmarkRow[] {
        const { where, args, joined } = buildBookmarkFilter(this.invalidListFilter(filter))
        const limit = filter?.limit ?? 1000
        // 追加 id 保证分页稳定排序（同 added_at 时不错位）；A3-5：软归档书签不出现在常规列表
        const offset = filter?.offset ?? 0
        // D104：limit="all" 不拼 LIMIT/OFFSET——全库操作（整理/查重/合并）不允许静默窗口
        const page = filter?.limit === 'all' ? '' : ` LIMIT ${limit} OFFSET ${offset}`
        // D190 排序在 LIMIT 前完成。物化一次供 SQLite 建临时索引，避免逐行扫描 JSON。
        const ordered = filter?.browserOrder
        const prefix = ordered
            ? `WITH ranks AS MATERIALIZED (
            SELECT value AS app_id, key AS pos FROM json_each(
                (SELECT value FROM sync_meta WHERE key = 'browser_order'), '$.bookmarks')
        ) `
            : ''
        const rankJoin = ordered ? 'LEFT JOIN ranks ON ranks.app_id = b.id' : ''
        const rankOrder = ordered ? 'ranks.pos IS NULL, ranks.pos, ' : ''
        const pinOrder = filter?.recent ? '' : joined ? 'b.pinned DESC, ' : 'pinned DESC, '
        const sql = joined
            ? `SELECT b.* FROM bookmarks b ${rankJoin} ${where ? where + ' AND' : 'WHERE'} ${INVALID_BASE_WHERE} ORDER BY ${rankOrder}${pinOrder}b.added_at DESC, b.id${page}`
            : `SELECT b.* FROM bookmarks b ${rankJoin} ${where ? where + ' AND' : 'WHERE'} archived_into IS NULL AND materialized_at IS NULL ORDER BY ${rankOrder}${pinOrder}added_at DESC, id${page}`
        return this.db.prepare(prefix + sql).all(...args) as unknown as BookmarkRow[]
    },

    /** D135：与 listBookmarks 同一过滤构建器的 COUNT——页码分页的 total 不再全表取回 JS 数 */
    countBookmarksPage(this: Store, filter?: BookmarkListFilter): number {
        const { where, args, joined } = buildBookmarkFilter(this.invalidListFilter(filter))
        const sql = joined
            ? `SELECT COUNT(*) AS n FROM bookmarks b ${where ? where + ' AND' : 'WHERE'} ${INVALID_BASE_WHERE}`
            : `SELECT COUNT(*) AS n FROM bookmarks ${where ? where + ' AND' : 'WHERE'} archived_into IS NULL AND materialized_at IS NULL`
        const row = this.db.prepare(sql).get(...args) as { n: number }
        return Number(row.n)
    },

    /**
     * D127：手工批量移动 = 一次事务 + 一条可整批撤销的 organize_version。
     * 逐条 no-op/不存在跳过；目标目录必须存在。移入收纳盒 = 重新分类意图（D78），同事务标 pending。
     */
    batchMoveBookmarks(
        this: Store,
        ids: string[],
        toFolderId: string,
    ): { moved: number; versionId: string | null; movedIds: string[] } {
        const target = this.getFolder(toFolderId)
        if (!target) throw new Error('invalid_target_folder')
        const actions: unknown[] = []
        const movedIds: string[] = []
        this.db.exec('SAVEPOINT mf_batch_move')
        try {
            for (const id of [...new Set(ids)]) {
                const before = this.getBookmark(id)
                if (!before || before.folder_id === toFolderId || before.archived_into) continue
                this.storeMoveWithinBatch(id, toFolderId)
                if (target.is_system_inbox === 1) this.markInboxReentry(id)
                movedIds.push(id)
                actions.push({
                    type: 'move',
                    bookmarkId: id,
                    fromFolderId: before.folder_id,
                    toFolderId,
                    revisionAfter: this.getBookmark(id)?.content_revision ?? 1,
                })
            }
            const versionId =
                actions.length > 0 ? this.saveVersion(null, actions, { label: `批量移动 ${actions.length} 条` }) : null
            this.db.exec('RELEASE mf_batch_move')
            return { moved: actions.length, versionId, movedIds }
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_batch_move')
            this.db.exec('RELEASE mf_batch_move')
            throw err
        }
    },

    storeMoveWithinBatch(this: Store, id: string, toFolderId: string): void {
        this.moveBookmark(id, toFolderId)
    },

    /**
     * D148：全量重导前的库清空——删除类操作，只能由 /bookmarks/reset-library 在
     * runAsSyncDevice(发起设备) 包裹下调用：变更日志天然带发起设备标记、被其 pull 排除，
     * **删除永不镜像回发起用户的浏览器收藏夹**。
     * 清空范围：全部书签（含私密/已转资料/软归档，连带正文缓存与身份映射）、非系统目录、
     * 资料行、转换候选、收纳盒状态；发起设备残留待执行镜像操作置 cancelled（目标 id 已失效）。
     * 保留：收纳盒/锚点系统目录、设置、版本历史、操作日志、学习信号（按书签 JOIN，孤儿行无害）。
     */
    resetLibraryForReimport(
        this: Store,
        deviceId?: string,
    ): {
        bookmarks: number
        folders: number
        materials: number
        identities: number
    } {
        const report = { bookmarks: 0, folders: 0, materials: 0, identities: 0 }
        this.db.exec('SAVEPOINT mf_reset')
        try {
            if (deviceId) {
                this.db
                    .prepare(
                        "UPDATE pending_browser_ops SET status = 'cancelled', last_error = 'superseded_by_reset', updated_at = ? WHERE device_id = ? AND status = 'pending'",
                    )
                    .run(now(), deviceId)
            }
            report.materials = (this.db.prepare('SELECT COUNT(*) n FROM material').get() as { n: number }).n
            this.db.exec('DELETE FROM material')
            this.db.exec('DELETE FROM material_conversion_candidate')
            this.db.exec('DELETE FROM inbox_state')
            report.identities = (this.db.prepare('SELECT COUNT(*) n FROM bookmark_identity').get() as { n: number }).n
            // 批量清空：绝不逐条走 deleteBookmark——它对每条书签的每个设备身份都现 prepare
            // deviceSyncEnabled / enqueueBrowserOp（本库历史 244 设备 × 2078 书签 ≈ 数十万次同步
            // SQL 预编译，会占死事件循环、healthz 超时）。整库重建场景无需逐条镜像：发起设备已由
            // runAsSyncDevice 排除，其余设备靠每条一次 delete 变更 + 重导重建。
            // D148 事故补注：重导入的 ingest 写路径与双向同步 sync-apply 写路径会并发建同名目录，
            // 各自 ensurePath 看不见对方 → 顶级目录成对重复（本库曾现 A AI×2…）。故端点层强制
            // 调用设备先关同步（sync_gate），此处不再兜底。
            const bms = this.db.prepare('SELECT id, url_canonical, title, folder_id FROM bookmarks').all() as Array<{
                id: string
                url_canonical: string
                title: string
                folder_id: string
            }>
            for (const b of bms) {
                this.recordChange('bookmark', b.id, 'delete', {
                    url: b.url_canonical,
                    title: b.title,
                    folder_id: b.folder_id,
                })
            }
            report.bookmarks = bms.length
            this.db.exec('DELETE FROM bookmarks')
            this.db.exec('DELETE FROM content_cache')
            this.db.exec('DELETE FROM bookmark_identity')
            this.db.exec('DELETE FROM folder_identity')
            const doomedFolders = this.listFolders().filter(f => f.is_system_inbox !== 1)
            for (const f of doomedFolders) this.recordChange('folder', f.id, 'delete', { id: f.id, name: f.name })
            report.folders = doomedFolders.length
            if (doomedFolders.length) {
                const marks = doomedFolders.map(() => '?').join(',')
                this.db.prepare(`DELETE FROM folders WHERE id IN (${marks})`).run(...doomedFolders.map(f => f.id))
            }
            this.clearBrowserOrder()
            this.db.exec('RELEASE mf_reset')
            return report
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_reset')
            this.db.exec('RELEASE mf_reset')
            throw err
        }
    },

    /**
     * 关键词搜索。DEV-02：默认排除私密与软归档（所有读入口一致边界）；
     * includePrivate 仅限已鉴权管理面的显式开关（X-MF-Private），公开入口永不传入。
     * D175：%/_ 字面转义（ESCAPE）；空查询不返回全库。
     */
    search(this: Store, q: string, limit = 50, opts: { includePrivate?: boolean } = {}): BookmarkRow[] {
        const like = likeContainsPattern(q)
        if (!like) return []
        const esc = LIKE_ESCAPE_CHAR
        const privacyCond = opts.includePrivate ? '' : ' AND b.is_private = 0'
        return this.db
            .prepare(
                `SELECT DISTINCT b.* FROM bookmarks b
         LEFT JOIN content_cache c ON c.bookmark_id = b.id
         WHERE b.archived_into IS NULL AND b.materialized_at IS NULL${privacyCond} AND (b.title LIKE ? ESCAPE ? OR b.url_canonical LIKE ? ESCAPE ? OR IFNULL(b.description,'') LIKE ? ESCAPE ? OR IFNULL(c.l2_text,'') LIKE ? ESCAPE ?)
         LIMIT ?`,
            )
            .all(like, esc, like, esc, like, esc, like, esc, limit) as unknown as BookmarkRow[]
    },

    /** 「失效」页实时计数：与 listBookmarks({ status: "invalid" }) 同口径同范围（folderId = 该目录子树，D246） */
    countInvalid(this: Store, folderId?: string): { dead: number; suspect: number } {
        const ids = folderId ? this.folderSubtreeIds(folderId).slice(0, 500) : null
        const folderCond = ids ? ` AND b.folder_id IN (${ids.map(() => '?').join(',')})` : ''
        const row = this.db
            .prepare(
                `SELECT SUM(${INVALID_DEAD_COND}) AS dead
         FROM bookmarks b
         WHERE ${INVALID_BASE_WHERE}${folderCond}`,
            )
            .get(...(ids ?? [])) as { dead: number | null }
        return { dead: row.dead ?? 0, suspect: 0 }
    },

    /** D246：当前范围内是否已有书签被检测过（含隐私拦截写下的 last_checked_at） */
    scopeLinkChecked(this: Store, folderId?: string): boolean {
        const ids = folderId ? this.folderSubtreeIds(folderId).slice(0, 500) : null
        const folderCond = ids ? ` AND folder_id IN (${ids.map(() => '?').join(',')})` : ''
        const row = this.db
            .prepare(
                `SELECT 1 AS n FROM bookmarks
         WHERE archived_into IS NULL AND materialized_at IS NULL AND last_checked_at IS NOT NULL${folderCond}
         LIMIT 1`,
            )
            .get(...(ids ?? [])) as { n: number } | undefined
        return Boolean(row)
    },

    /**
     * 一键归档范围内的全部确认失效书签（D108；用户显式点击，软归档可恢复）。按**当下库里的状态**取数，
     * 不依赖检测报告快照；逐条走 updateBookmark 内核（修订递增 + 变更日志，与单条归档完全一致），整体一个事务。
     */
    archiveDead(this: Store, folderId?: string): number {
        this.db.exec('BEGIN')
        try {
            const ids = folderId ? this.folderSubtreeIds(folderId).slice(0, 500) : null
            const folderCond = ids ? ` AND b.folder_id IN (${ids.map(() => '?').join(',')})` : ''
            const rows = this.db
                .prepare(
                    `SELECT b.id FROM bookmarks b WHERE ${INVALID_DEAD_COND} AND ${INVALID_BASE_WHERE}${folderCond} ORDER BY b.added_at DESC, b.id`,
                )
                .all(...(ids ?? [])) as Array<{ id: string }>
            for (const { id } of rows) this.updateBookmark(id, { status: 'archived' })
            this.db.exec('COMMIT')
            return rows.length
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
    },

    countBookmarks(this: Store): { total: number; dead: number; suspect: number } {
        const row = this.db
            .prepare(
                "SELECT COUNT(*) as total, SUM(status='dead') as dead FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL",
            )
            .get() as { total: number; dead: number | null }
        return { total: row.total, dead: row.dead ?? 0, suspect: 0 }
    },

    /** D73 迁移回灌：目录按导出原样直插（保留原 id；已存在跳过）。
     * D136：保留 sort/root/rev（此前 root 恒落 bar、rev 归零）；系统收纳盒唯一——第二个拒收 */
    insertImportedFolder(
        this: Store,
        f: {
            id: string
            parent_id: string | null
            name: string
            source?: string
            is_system_inbox?: number
            sort?: number
            root?: string
            rev?: number
        },
    ): 'inserted' | 'exists' | 'inbox_conflict' {
        if (this.getFolder(f.id)) return 'exists'
        if (f.is_system_inbox === 1 && this.inboxFolder()) return 'inbox_conflict'
        this.db
            .prepare(
                'INSERT OR IGNORE INTO folders (id, parent_id, name, sort, source, is_system_inbox, root, rev, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run(
                f.id,
                f.parent_id,
                f.name,
                f.sort ?? Date.now() % 1e9,
                f.source ?? 'imported',
                f.is_system_inbox ?? 0,
                f.root ?? 'bar',
                f.rev ?? 0,
                now(),
            )
        return 'inserted'
    },

    /** D73 迁移回灌：书签按导出原样直插（保留原 id/时间；主键或约束冲突 = 已存在，返回 false 由调用方计 skipped） */
    insertImportedBookmark(
        this: Store,
        b: {
            id: string
            folder_id: string
            url_raw: string
            url_canonical: string
            title: string
            description: string | null
            status: string
            favicon_url: string | null
            cover_url: string | null
            added_at: string
            last_checked_at: string | null
            pinned: number
            is_private: number
            created_at: string
            /** D136：生命周期列随导出原样回灌（此前丢失 → 软归档/已转资料书签复活、修订基线归零） */
            archived_into?: string | null
            materialized_at?: string | null
            materialized_from_folder_id?: string | null
            materialized_generation?: number
            materialized_version_id?: string | null
            content_revision?: number
            site_type?: string | null
            suspect_streak?: number
            last_fail_reason?: string | null
            url_key_version?: number
        },
    ): boolean {
        try {
            this.db
                .prepare(
                    `INSERT INTO bookmarks (id, folder_id, url_raw, url_canonical, title, description, status, favicon_url, cover_url, added_at, last_checked_at, pinned, is_private, created_at,
                     archived_into, materialized_at, materialized_from_folder_id, materialized_generation, materialized_version_id, content_revision, site_type, suspect_streak, last_fail_reason, url_key_version)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                )
                .run(
                    b.id,
                    b.folder_id,
                    b.url_raw,
                    b.url_canonical,
                    b.title,
                    b.description,
                    b.status,
                    b.favicon_url,
                    b.cover_url,
                    b.added_at,
                    b.last_checked_at,
                    b.pinned,
                    b.is_private,
                    b.created_at,
                    b.archived_into ?? null,
                    b.materialized_at ?? null,
                    b.materialized_from_folder_id ?? null,
                    b.materialized_generation ?? 0,
                    b.materialized_version_id ?? null,
                    b.content_revision ?? 1,
                    b.site_type ?? null,
                    b.suspect_streak ?? 0,
                    b.last_fail_reason ?? null,
                    b.url_key_version ?? 2,
                )
            this.onBookmarkWritten?.(b)
            return true
        } catch {
            return false
        }
    },

    /** D136：JSON 回灌补全——caches/materials/inbox_state 随导出回灌（只接受书签已存在的行）。
     * 封面文件不在导出载荷内：material 行恢复元数据与 cover_url，cover_path 留空（封面可经后续抓取补齐）。
     * organize_versions/sessions/preferences/privacy/providers 不在回灌范围（凭据绝不导出；
     * 版本/偏好跨库语义复杂），路由响应如实报 skipped_categories。 */
    restoreImportedExtras(
        this: Store,
        payload: {
            caches?: Array<Record<string, unknown>>
            materials?: Array<Record<string, unknown>>
            inbox?: Array<Record<string, unknown>>
        },
    ): { caches: number; materials: number; inbox: number } {
        let caches = 0
        let materials = 0
        let inbox = 0
        const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v))
        this.db.exec('BEGIN')
        try {
            for (const c of payload.caches ?? []) {
                const bid = str(c.bookmark_id)
                if (!bid || !this.getBookmark(bid)) continue
                this.db
                    .prepare(
                        `INSERT INTO content_cache (bookmark_id, l1_summary, l1_tags, keywords, l2_text, lang, fetched_via, fetched_at, fail_reason)
                         VALUES (?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(bookmark_id) DO UPDATE SET
                           l1_summary=excluded.l1_summary, l1_tags=excluded.l1_tags, keywords=excluded.keywords,
                           l2_text=excluded.l2_text, lang=excluded.lang, fetched_via=excluded.fetched_via,
                           fetched_at=excluded.fetched_at, fail_reason=excluded.fail_reason`,
                    )
                    .run(
                        bid,
                        str(c.l1_summary),
                        str(c.l1_tags),
                        str(c.keywords),
                        str(c.l2_text),
                        str(c.lang),
                        str(c.fetched_via),
                        str(c.fetched_at),
                        str(c.fail_reason),
                    )
                caches++
            }
            for (const m of payload.materials ?? []) {
                const id = str(m.id)
                const bid = str(m.bookmark_id)
                if (!id || !bid || !this.getBookmark(bid)) continue
                const res = this.db
                    .prepare(
                        `INSERT OR IGNORE INTO material (id, bookmark_id, type, status, cover_mime, cover_size, cover_url, meta, signals, created_at, updated_at, category)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                    )
                    .run(
                        id,
                        bid,
                        str(m.type) ?? 'article',
                        str(m.status) ?? 'active',
                        str(m.cover_mime),
                        Number(m.cover_size ?? 0),
                        str(m.cover_url),
                        str(m.meta) ?? '{}',
                        str(m.signals) ?? '[]',
                        str(m.created_at) ?? now(),
                        str(m.updated_at) ?? now(),
                        str(m.category),
                    )
                materials += Number(res.changes)
            }
            for (const s of payload.inbox ?? []) {
                const bid = str(s.bookmark_id)
                if (!bid || !this.getBookmark(bid)) continue
                this.db
                    .prepare(
                        `INSERT INTO inbox_state (bookmark_id, state, confidence, reason, attempts, updated_at, version_id, reviewed_at, convert_version_id)
                         VALUES (?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(bookmark_id) DO UPDATE SET
                           state=excluded.state, confidence=excluded.confidence, reason=excluded.reason,
                           attempts=excluded.attempts, updated_at=excluded.updated_at, version_id=excluded.version_id,
                           reviewed_at=excluded.reviewed_at, convert_version_id=excluded.convert_version_id`,
                    )
                    .run(
                        bid,
                        str(s.state) ?? 'pending',
                        s.confidence === undefined || s.confidence === null ? null : Number(s.confidence),
                        str(s.reason),
                        Number(s.attempts ?? 0),
                        str(s.updated_at) ?? now(),
                        str(s.version_id),
                        str(s.reviewed_at),
                        str(s.convert_version_id),
                    )
                inbox++
            }
            this.db.exec('COMMIT')
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
        return { caches, materials, inbox }
    },

    // ---------- domain_cache ----------
    lookupDomain(this: Store, domain: string): string | undefined {
        const row = this.db.prepare('SELECT category FROM domain_cache WHERE domain = ?').get(domain) as
            | { category: string }
            | undefined
        return row?.category
    },

    bumpDomain(this: Store, domain: string, category: string): void {
        // D153：冲突时必须覆盖 category——旧实现只累加 hits，规则修订后缓存永远纠正不过来
        this.db
            .prepare(
                'INSERT INTO domain_cache (domain, category, hits, updated_at) VALUES (?,?,1,?) ' +
                    'ON CONFLICT(domain) DO UPDATE SET category = excluded.category, hits = hits + 1, updated_at = excluded.updated_at',
            )
            .run(domain, category, now())
    },

    /** D153：丢弃已失效的域名偏好（缓存目录被删除/改名时清行，下次按规则重新判定） */
    forgetDomain(this: Store, domain: string): void {
        this.db.prepare('DELETE FROM domain_cache WHERE domain = ?').run(domain)
    },

    // ---------- D29 最常访问（应用内点击计数） ----------
    recordBookmarkClick(this: Store, bookmarkId: string): void {
        this.db
            .prepare(
                'INSERT INTO bookmark_click (bookmark_id, clicks, last_at) VALUES (?,1,?) ' +
                    'ON CONFLICT(bookmark_id) DO UPDATE SET clicks = clicks + 1, last_at = excluded.last_at',
            )
            .run(bookmarkId, now())
    },

    /** D136：按 id 批量取点击数（公开导航 home「常用」接真实计数；分块保护 SQL 变量上限） */
    bookmarkClickCounts(this: Store, bookmarkIds: string[]): Map<string, number> {
        const out = new Map<string, number>()
        const ids = [...new Set(bookmarkIds)]
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500)
            const rows = this.db
                .prepare(
                    `SELECT bookmark_id, clicks FROM bookmark_click WHERE bookmark_id IN (${chunk.map(() => '?').join(',')})`,
                )
                .all(...chunk) as Array<{ bookmark_id: string; clicks: number }>
            for (const r of rows) out.set(r.bookmark_id, r.clicks)
        }
        return out
    },

    topClickedBookmarks(
        this: Store,
        limit = 8,
    ): Array<{ id: string; title: string; url_canonical: string; favicon_url: string | null; clicks: number }> {
        return this.db
            .prepare(
                `SELECT b.id, b.title, b.url_canonical, b.favicon_url, c.clicks
         FROM bookmark_click c JOIN bookmarks b ON b.id = c.bookmark_id
         WHERE b.archived_into IS NULL AND b.materialized_at IS NULL AND b.is_private = 0 AND b.status != 'archived'
         ORDER BY c.clicks DESC, c.last_at DESC LIMIT ?`,
            )
            .all(limit) as Array<{
            id: string
            title: string
            url_canonical: string
            favicon_url: string | null
            clicks: number
        }>
    },

    /**
     * 新标签页磁贴数据源（D132）：有点击 → 最常访问；零点击冷启动 → 置顶 + 最近添加播种。
     * 修「磁贴为空 → 整区隐藏 → 永远无点击」的自引用死循环（真实库 bookmark_click 恒 0）。
     * basis 供前端诚实切换标签，不把最近添加冒充最常访问。可见性边界与 topClickedBookmarks 一致（DEV-02）。
     */
    ntpTiles(
        this: Store,
        limit = 8,
    ): {
        basis: 'clicks' | 'recent'
        items: Array<{ id: string; title: string; url_canonical: string; favicon_url: string | null; clicks: number }>
    } {
        const clicked = this.topClickedBookmarks(limit)
        if (clicked.length > 0) return { basis: 'clicks', items: clicked }
        const rows = this.db
            .prepare(
                `SELECT id, title, url_canonical, favicon_url FROM bookmarks
         WHERE archived_into IS NULL AND materialized_at IS NULL AND is_private = 0 AND status != 'archived'
         ORDER BY pinned DESC, added_at DESC, id LIMIT ?`,
            )
            .all(limit) as Array<{ id: string; title: string; url_canonical: string; favicon_url: string | null }>
        return { basis: 'recent', items: rows.map(r => ({ ...r, clicks: 0 })) }
    },

    getSiteFavicon(this: Store, host: string) {
        return this.db
            .prepare(
                `SELECT host, favicon_url, fail_reason, fetched_at, next_attempt_at
                 FROM site_favicon WHERE host = ?`,
            )
            .get(host.toLowerCase()) as
            | {
                  host: string
                  favicon_url: string | null
                  fail_reason: string | null
                  fetched_at: string | null
                  next_attempt_at: string | null
              }
            | undefined
    },

    upsertSiteFavicon(
        this: Store,
        input: {
            host: string
            faviconUrl?: string | null
            failReason?: string | null
            nextAttemptAt?: string | null
        },
    ): void {
        const ts = now()
        this.db
            .prepare(
                `INSERT INTO site_favicon (host, favicon_url, fail_reason, fetched_at, next_attempt_at)
                 VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT(host) DO UPDATE SET
                   favicon_url = excluded.favicon_url,
                   fail_reason = excluded.fail_reason,
                   fetched_at = excluded.fetched_at,
                   next_attempt_at = excluded.next_attempt_at`,
            )
            .run(
                input.host.toLowerCase(),
                input.faviconUrl ?? null,
                input.failReason ?? null,
                ts,
                input.nextAttemptAt ?? null,
            )
    },

    listFaviconBookmarks(this: Store) {
        return this.db
            .prepare(
                `SELECT id, url_canonical, url_raw, favicon_url, is_private
                 FROM bookmarks
                 WHERE archived_into IS NULL AND materialized_at IS NULL`,
            )
            .all() as Array<{
            id: string
            url_canonical: string
            url_raw: string
            favicon_url: string | null
            is_private: number
        }>
    },

    /** 图标回填不递增修订、不写变更日志，避免装饰更新触发同步风暴 */
    setBookmarkFavicon(this: Store, id: string, faviconUrl: string): void {
        this.db.prepare('UPDATE bookmarks SET favicon_url = ? WHERE id = ?').run(faviconUrl, id)
    },
}
