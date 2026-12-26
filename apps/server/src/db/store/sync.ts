import { isBrowserPermanentFolderId } from '@mf/shared'
import { now } from '../connection'
import { currentSyncDevice, currentUserId } from '../tenancy'
import { type FolderRow } from './rows'
import type { Store } from '../store'

export const syncMethods = {
    // ---------- idempotency ----------
    getIdempotent(this: Store, key: string): unknown | undefined {
        const row = this.db.prepare('SELECT result FROM idempotency WHERE key = ?').get(key) as
            { result: string } | undefined
        return row ? JSON.parse(row.result) : undefined
    },

    saveIdempotent(this: Store, key: string, result: unknown): void {
        this.db
            .prepare('INSERT INTO idempotency (key, result, created_at) VALUES (?,?,?)')
            .run(key, JSON.stringify(result), now())
    },

    // ---------- events ----------
    recordEvents(this: Store, events: Array<{ name: string; props?: unknown }>): number {
        const ins = this.db.prepare('INSERT INTO events (name, props, created_at) VALUES (?,?,?)')
        for (const e of events) {
            ins.run(e.name, JSON.stringify(e.props ?? {}), now())
        }
        return events.length
    },

    countEvents(this: Store, name?: string): number {
        const row = name
            ? (this.db.prepare('SELECT COUNT(*) as c FROM events WHERE name = ?').get(name) as { c: number })
            : (this.db.prepare('SELECT COUNT(*) as c FROM events').get() as { c: number })
        return row.c
    },

    /** D135：一次 GROUP BY 取多事件计数（此前 /analytics/summary 11 个名字各发一条 COUNT 全表扫描） */
    countEventsGrouped(this: Store, names: string[]): Record<string, number> {
        const out: Record<string, number> = Object.fromEntries(names.map(n => [n, 0]))
        if (names.length === 0) return out
        const rows = this.db
            .prepare(
                `SELECT name, COUNT(*) as c FROM events WHERE name IN (${names.map(() => '?').join(',')}) GROUP BY name`,
            )
            .all(...names) as Array<{ name: string; c: number }>
        for (const r of rows) out[r.name] = r.c
        return out
    },

    // ---------- nav（完整实现在文件尾部 nav 区块；此处保留旧签名兼容） ----------

    // ==================== A2：设备身份映射 / 待执行操作 / 软归档 ====================

    // ---------- 设备（A2-1） ----------
    ensureDevice(this: Store, deviceId: string, label?: string): void {
        this.db
            .prepare(
                "INSERT INTO device (device_id, label, created_at, last_seen_at) VALUES (?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET last_seen_at = excluded.last_seen_at, label = COALESCE(NULLIF(excluded.label, ''), label)",
            )
            .run(deviceId, label ?? null, now(), now())
    },

    /** A2-1 核心映射：device_id + browser_bookmark_id ↔ app_bookmark_id（幂等 upsert） */
    upsertIdentity(this: Store, input: { deviceId: string; browserBookmarkId: string; appBookmarkId: string }): void {
        this.db
            .prepare(
                `INSERT INTO bookmark_identity (device_id, browser_bookmark_id, app_bookmark_id, mapped_at)
         VALUES (?,?,?,?)
         ON CONFLICT(device_id, browser_bookmark_id) DO UPDATE SET app_bookmark_id = excluded.app_bookmark_id, mapped_at = excluded.mapped_at`,
            )
            .run(input.deviceId, input.browserBookmarkId, input.appBookmarkId, now())
    },

    /** 按浏览器节点 ID 找应用库书签 ID（收件箱事件入口的映射查询） */
    findAppBookmarkId(this: Store, deviceId: string, browserBookmarkId: string): string | undefined {
        const row = this.db
            .prepare('SELECT app_bookmark_id FROM bookmark_identity WHERE device_id = ? AND browser_bookmark_id = ?')
            .get(deviceId, browserBookmarkId) as { app_bookmark_id: string } | undefined
        return row?.app_bookmark_id
    },

    identitiesForApp(this: Store, appBookmarkId: string): Array<{ device_id: string; browser_bookmark_id: string }> {
        return this.db
            .prepare('SELECT device_id, browser_bookmark_id FROM bookmark_identity WHERE app_bookmark_id = ?')
            .all(appBookmarkId) as unknown as Array<{ device_id: string; browser_bookmark_id: string }>
    },

    /** D81 §3-D-5：节点退出同步范围（URL 变非 http）→ 解绑身份，库条目保留 */
    unbindIdentity(this: Store, deviceId: string, browserBookmarkId: string): void {
        this.db
            .prepare('DELETE FROM bookmark_identity WHERE device_id = ? AND browser_bookmark_id = ?')
            .run(deviceId, browserBookmarkId)
    },

    // ---------- D81 §3-A：目录稳定身份（folder_identity，迁移 v15） ----------
    /** 路径名仅作初次导入匹配；绑定后按 ID 同步——改名/搬家/同名族不再分叉 */
    upsertFolderIdentity(this: Store, input: {
        deviceId: string
        browserFolderId: string
        appFolderId: string
        replaceFromAppFolderId?: string
        liveBrowserFolderIds?: string[]
    }): void {
        if (isBrowserPermanentFolderId(input.browserFolderId)) throw new Error('folder_identity_permanent_root')
        const current = this.resolveBoundFolderId(input.deviceId, input.browserFolderId)
        if (current === input.appFolderId) return // 旧别名的原样重放不改绑；分离由显式操作逐个完成。
        if (current && current !== input.replaceFromAppFolderId) throw new Error('folder_identity_changed')
        // 只有设备完整目录快照能证明旧 ID 已死亡；不按时间、过滤后的子树或单次读取失败猜测。
        if (
            Array.isArray(input.liveBrowserFolderIds) &&
            input.liveBrowserFolderIds.every(id => typeof id === 'string')
        ) {
            const live = new Set(input.liveBrowserFolderIds)
            if (!live.has(input.browserFolderId)) throw new Error('folder_identity_snapshot_stale')
            const old = this.db
                .prepare('SELECT browser_folder_id FROM folder_identity WHERE device_id = ? AND app_folder_id = ?')
                .all(input.deviceId, input.appFolderId) as Array<{ browser_folder_id: string }>
            for (const i of old)
                if (!live.has(i.browser_folder_id)) this.deleteFolderIdentity(input.deviceId, i.browser_folder_id)
        }
        const occupied = this.db
            .prepare(
                'SELECT 1 FROM folder_identity WHERE device_id = ? AND app_folder_id = ? AND browser_folder_id != ? LIMIT 1',
            )
            .get(input.deviceId, input.appFolderId, input.browserFolderId)
        if (occupied) throw new Error('folder_identity_occupied')
        this.db
            .prepare(
                `INSERT INTO folder_identity (device_id, browser_folder_id, app_folder_id, mapped_at)
         VALUES (?,?,?,?)
         ON CONFLICT(device_id, browser_folder_id) DO UPDATE SET app_folder_id = excluded.app_folder_id, mapped_at = excluded.mapped_at`,
            )
            .run(input.deviceId, input.browserFolderId, input.appFolderId, now())
    },

    findAppFolderId(this: Store, deviceId: string, browserFolderId: string): string | undefined {
        const row = this.db
            .prepare('SELECT app_folder_id FROM folder_identity WHERE device_id = ? AND browser_folder_id = ?')
            .get(deviceId, browserFolderId) as { app_folder_id: string } | undefined
        return row?.app_folder_id
    },

    folderIdentities(this: Store, 
        deviceId: string,
    ): Array<{ browser_folder_id: string; app_folder_id: string; app_exists: boolean }> {
        return this.db
            .prepare(
                `SELECT i.browser_folder_id, i.app_folder_id,
                (SELECT COUNT(*) FROM folders f WHERE f.id = i.app_folder_id) > 0 AS app_exists
         FROM folder_identity i WHERE i.device_id = ?`,
            )
            .all(deviceId) as unknown as Array<{
            browser_folder_id: string
            app_folder_id: string
            app_exists: boolean
        }>
    },

    /** 目录删除时清身份映射（树删逐目录调用） */
    deleteFolderIdentitiesForApp(this: Store, appFolderId: string): void {
        this.db.prepare('DELETE FROM folder_identity WHERE app_folder_id = ?').run(appFolderId)
    },

    /** 单条目录身份删除（身份指向已不存在的目录 = 陈旧映射，绑定时清理后退路径解析） */
    deleteFolderIdentity(this: Store, deviceId: string, browserFolderId: string): void {
        this.db
            .prepare('DELETE FROM folder_identity WHERE device_id = ? AND browser_folder_id = ?')
            .run(deviceId, browserFolderId)
    },

    /**
     * D81 复核 R03：按浏览器目录 id 解析**仍然有效**的稳定身份。
     * 命中且库目录存在 → 返回 appFolderId（调用方必须以它为目标，不得被路径回退改写）；
     * 命中但库目录已不存在 → 清掉陈旧身份返回 undefined（调用方退路径解析）。
     */
    resolveBoundFolderId(this: Store, deviceId: string, browserFolderId: string): string | undefined {
        const appFolderId = this.findAppFolderId(deviceId, browserFolderId)
        if (!appFolderId) return undefined
        if (this.getFolder(appFolderId)) return appFolderId
        this.deleteFolderIdentity(deviceId, browserFolderId)
        return undefined
    },

    // ---------- D81 §3-D-4：已同步设备停发镜像 ops（D80 Tier2-D） ----------
    setDeviceSyncEnabled(this: Store, deviceId: string, enabled: boolean): void {
        this.ensureDevice(deviceId)
        this.db.prepare('UPDATE device SET sync_enabled = ? WHERE device_id = ?').run(enabled ? 1 : 0, deviceId)
    },

    deviceSyncEnabled(this: Store, deviceId: string): boolean {
        const row = this.db.prepare('SELECT sync_enabled FROM device WHERE device_id = ?').get(deviceId) as
            { sync_enabled: number } | undefined
        return row?.sync_enabled === 1
    },

    /** D237：MCP library_status 报告已登记设备及同步开关，不暴露身份映射 */
    listDevices(this: Store): Array<{
        device_id: string
        label: string | null
        sync_enabled: number
        last_seen_at: string | null
        created_at: string
    }> {
        return this.db
            .prepare(
                'SELECT device_id, label, sync_enabled, last_seen_at, created_at FROM device ORDER BY last_seen_at DESC, created_at DESC',
            )
            .all() as unknown as Array<{
            device_id: string
            label: string | null
            sync_enabled: number
            last_seen_at: string | null
            created_at: string
        }>
    },

    // ---------- 浏览器待执行操作（A2-3/A2-4 镜像模式 D20：持久队列，不与 DB 事务共用） ----------
    enqueueBrowserOp(this: Store, input: {
        deviceId: string
        /** move=归位镜像；remove=D44 受控镜像删除；reorder=D45 按管理台顺序重排浏览器文件夹 */
        op: 'move' | 'create' | 'remove' | 'reorder'
        browserBookmarkId?: string | null
        targetBrowserParentId?: string | null
        payload?: unknown
    }): number {
        // D81 §3-D-4（D80 Tier2-D）：已同步设备停发一切镜像 ops——浏览器写入由同步引擎
        // 单一执行器负责（pull 收敛 + 收纳盒残留收敛），镜像队列与引擎双写是竞态病灶。
        if (this.deviceSyncEnabled(input.deviceId)) return 0
        const r = this.db
            .prepare(
                `INSERT INTO pending_browser_ops
           (device_id, op, browser_bookmark_id, target_browser_parent_id, payload, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
            )
            .run(
                input.deviceId,
                input.op,
                input.browserBookmarkId ?? null,
                input.targetBrowserParentId ?? null,
                JSON.stringify(input.payload ?? null),
                now(),
                now(),
            )
        return Number(r.lastInsertRowid)
    },

    /** 幂等入队：同 device+op+bookmark+target 的 pending 操作不重复入队（A2 验收：重复事件不产生重复任务） */
    enqueueBrowserOpIdempotent(this: Store, input: Parameters<Store['enqueueBrowserOp']>[0]): number | null {
        const dup = this.db
            .prepare(
                `SELECT id FROM pending_browser_ops
         WHERE device_id = ? AND op = ? AND IFNULL(browser_bookmark_id,'') = IFNULL(?,'')
           AND IFNULL(target_browser_parent_id,'') = IFNULL(?,'') AND status = 'pending'`,
            )
            .get(input.deviceId, input.op, input.browserBookmarkId ?? null, input.targetBrowserParentId ?? null) as
            { id: number } | undefined
        if (dup) return null
        return this.enqueueBrowserOp(input)
    },

    pendingBrowserOps(this: Store, deviceId?: string): Array<{
        id: number
        device_id: string
        op: string
        browser_bookmark_id: string | null
        target_browser_parent_id: string | null
        payload: unknown
        attempts: number
    }> {
        const rows = (deviceId
            ? this.db
                  .prepare("SELECT * FROM pending_browser_ops WHERE status = 'pending' AND device_id = ? ORDER BY id")
                  .all(deviceId)
            : this.db
                  .prepare("SELECT * FROM pending_browser_ops WHERE status = 'pending' ORDER BY id")
                  .all()) as unknown as Array<{
            id: number
            device_id: string
            op: string
            browser_bookmark_id: string | null
            target_browser_parent_id: string | null
            payload: string | null
            attempts: number
        }>
        return rows.map(r => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null }))
    },

    /** 回执终结：仅对 pending 生效；返回是否命中（防乱序/重复回执误终结已执行操作） */
    completeBrowserOp(this: Store, id: number, status: 'done' | 'failed' | 'cancelled', lastError?: string): boolean {
        const r = this.db
            .prepare(
                "UPDATE pending_browser_ops SET status = ?, last_error = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending'",
            )
            .run(status, lastError ?? null, now(), id)
        return Number(r.changes) > 0
    },

    /**
     * DEV-08/09 撤销补偿：撤销移动时取消同节点的待执行旧移动（避免旧操作晚到覆盖撤销）。
     * 已执行（done）的操作不在此取消——补偿由 rollback 的反向移动承载。
     */
    cancelPendingBrowserOps(
        this: Store,
        deviceId: string,
        browserBookmarkId: string,
        targetFolderName?: string,
        targetFolderId?: string,
    ): number {
        const keepLegacy = targetFolderName ? `mf-folder:${targetFolderName}` : null
        const keepCurrent = targetFolderId ? `app-folder:${targetFolderId}` : null
        const r = this.db
            .prepare(
                `UPDATE pending_browser_ops SET status = 'cancelled', last_error = 'superseded_by_undo', updated_at = ?
         WHERE device_id = ? AND browser_bookmark_id = ? AND status = 'pending' AND op = 'move'
           AND (? IS NULL OR (target_browser_parent_id != ? AND (? IS NULL OR target_browser_parent_id != ?)))`,
            )
            .run(
                now(),
                deviceId,
                browserBookmarkId,
                keepLegacy,
                keepLegacy,
                keepCurrent,
                keepCurrent,
            )
        return Number(r.changes)
    },

    /** D45：重排操作以「最新顺序快照」为准——重新排队前先终结该设备+目录的旧 pending reorder */
    cancelPendingReorderOps(this: Store, deviceId: string, targetBrowserParentId: string): number {
        const r = this.db
            .prepare(
                `UPDATE pending_browser_ops SET status = 'cancelled', last_error = 'superseded_by_requeue', updated_at = ?
         WHERE device_id = ? AND op = 'reorder' AND target_browser_parent_id = ? AND status = 'pending'`,
            )
            .run(now(), deviceId, targetBrowserParentId)
        return Number(r.changes)
    },

    bumpBrowserOpAttempt(this: Store, id: number, error: string): void {
        this.db
            .prepare(
                'UPDATE pending_browser_ops SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?',
            )
            .run(error.slice(0, 300), now(), id)
    },

    recordChange(this: Store, entity: string, entityId: string, op: string, payload: unknown, device?: string): void {
        const dev = device ?? currentSyncDevice() ?? null
        this.db
            .prepare('INSERT INTO changes (entity, entity_id, op, payload, device, created_at) VALUES (?,?,?,?,?,?)')
            .run(entity, entityId, op, JSON.stringify(payload ?? null), dev, now())
        try {
            // D67：附带变更所属用户（请求上下文解析），SSE 按用户过滤（自建恒 self，全量照旧）
            this.onRecorded?.({ entity, entity_id: entityId, op, device: dev, user: currentUserId() })
        } catch {
            /* 广播失败不影响主路径；SSE 客户端靠兜底告警自愈 */
        }
    },

    /** 拉取 device 之外、cursor 之后的变更（M1 上限 500 条/次，游标续传） */
    pullChanges(this: Store, 
        cursor: number,
        device: string | null,
        limit = 500,
    ): {
        items: Array<{
            id: number
            entity: string
            entity_id: string
            op: string
            payload: unknown
            device: string | null
        }>
        cursor: number
    } {
        const rows = this.db
            .prepare(`SELECT * FROM changes WHERE id > ? AND IFNULL(device,'') != ? ORDER BY id LIMIT ${limit}`)
            .all(cursor, device ?? '') as unknown as Array<{
            id: number
            entity: string
            entity_id: string
            op: string
            payload: string | null
            device: string | null
        }>
        return {
            items: rows.map(r => ({ ...r, payload: r.payload ? JSON.parse(r.payload) : null })),
            cursor: rows.length > 0 ? rows[rows.length - 1]!.id : cursor,
        }
    },

    maxChangeId(this: Store): number {
        const row = this.db.prepare('SELECT MAX(id) as m FROM changes').get() as { m: number | null }
        return row.m ?? 0
    },

    // ---------- D81 §3-C：快照水位 + 库代际 + 过期恢复协议 ----------
    /** 日志保留边界（changes 最小 id；空日志 null）——pull 据此判定游标缺口 */
    minChangeId(this: Store): number | null {
        const row = this.db.prepare('SELECT MIN(id) as m FROM changes').get() as { m: number | null }
        return row.m ?? null
    },

    // D190 只存应用 ID 的遍历顺序。单条替换，避免两类顺序来自不同设备。
    saveBrowserOrder(this: Store, folders: string[], bookmarks: string[]): boolean {
        const result = this.db.prepare(`
            INSERT INTO sync_meta(key, value) VALUES ('browser_order', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value
        `).run(JSON.stringify({ folders, bookmarks }))
        return result.changes !== 0
    },

    readBrowserOrder(this: Store): { folders: string[]; bookmarks: string[] } | null {
        const row = this.db.prepare("SELECT value FROM sync_meta WHERE key = 'browser_order'").get() as
            | { value: string }
            | undefined
        if (!row?.value) return null
        try {
            const parsed = JSON.parse(row.value) as { folders?: unknown; bookmarks?: unknown }
            const folders = Array.isArray(parsed.folders) ? parsed.folders.filter((id): id is string => typeof id === 'string') : []
            const bookmarks = Array.isArray(parsed.bookmarks)
                ? parsed.bookmarks.filter((id): id is string => typeof id === 'string')
                : []
            return { folders, bookmarks }
        } catch {
            return null
        }
    },

    /** 导入批次按遍历顺序追加尚未入列的目录和书签；已有顺序保持不动，避免补入冲掉收藏夹位置。 */
    rememberImportedBrowserOrder(this: Store, folders: string[], bookmarks: string[]): boolean {
        const current = this.readBrowserOrder() ?? { folders: [], bookmarks: [] }
        const nextFolders = [...current.folders]
        const nextBookmarks = [...current.bookmarks]
        const seenFolders = new Set(nextFolders)
        const seenBookmarks = new Set(nextBookmarks)
        for (const id of folders) {
            if (!id || seenFolders.has(id)) continue
            seenFolders.add(id)
            nextFolders.push(id)
        }
        for (const id of bookmarks) {
            if (!id || seenBookmarks.has(id)) continue
            seenBookmarks.add(id)
            nextBookmarks.push(id)
        }
        if (nextFolders.length === current.folders.length && nextBookmarks.length === current.bookmarks.length) return false
        return this.saveBrowserOrder(nextFolders, nextBookmarks)
    },

    clearBrowserOrder(this: Store): void {
        this.db.prepare("DELETE FROM sync_meta WHERE key = 'browser_order'").run()
    },

    /** 库代际标识（迁移 v15 生成）：DB 恢复/替换后与设备存储的代际不符 → reset_required */
    syncGeneration(this: Store): string {
        const row = this.db.prepare("SELECT value FROM sync_meta WHERE key = 'generation'").get() as
            { value: string } | undefined
        return row?.value ?? ''
    },

    /**
     * 一致性快照（评审 §3-C）：读事务内取水位 + 全量目录/书签——WAL 下读事务是一致性视图，
     * 水位与数据同边界；快照完成后设备只拉水位之后的变更（期间写入 id > watermark，下轮 pull 接住）。
     * 书签仅同步必需字段（不含正文/快照，隐私面不变）。
     */
    syncSnapshot(this: Store): {
        folders: FolderRow[]
        bookmarks: Array<{
            id: string
            folder_id: string
            title: string
            url_raw: string
            url_canonical: string
            pinned: number
            status: string
            content_revision: number
        }>
        watermark: number
        generation: string
        minAvailableId: number | null
    } {
        this.db.exec('BEGIN')
        try {
            const watermark = this.maxChangeId()
            const folders = this.listFolders()
            const bookmarks = this.db
                .prepare(
                    'SELECT id, folder_id, title, url_raw, url_canonical, pinned, status, IFNULL(content_revision,0) AS content_revision FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL',
                )
                .all() as unknown as Array<{
                id: string
                folder_id: string
                title: string
                url_raw: string
                url_canonical: string
                pinned: number
                status: string
                content_revision: number
            }>
            const generation = this.syncGeneration()
            const minAvailableId = this.minChangeId()
            this.db.exec('COMMIT')
            return { folders, bookmarks, watermark, generation, minAvailableId }
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
    },

    // ---------- D81 §3-D-2：操作回执（opId 幂等，事务内数据修改+日志+回执） ----------
    opReceipt(this: Store, opId: string): unknown | null {
        const row = this.db.prepare('SELECT result FROM sync_op_receipt WHERE op_id = ?').get(opId) as
            { result: string } | undefined
        return row ? JSON.parse(row.result) : null
    },

    saveOpReceipt(this: Store, opId: string, deviceId: string, result: unknown): void {
        this.db
            .prepare('INSERT OR REPLACE INTO sync_op_receipt (op_id, device_id, result, created_at) VALUES (?,?,?,?)')
            .run(opId, deviceId, JSON.stringify(result ?? null), now())
    },
}
