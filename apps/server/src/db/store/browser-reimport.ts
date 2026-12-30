/** D151：只在独立表暂存；完整上传、备份成功后，一个同步事务替换正式库。 */
import { createHash } from 'node:crypto'
import {
    BROWSER_REIMPORT_IDLE_MS,
    canonicalizeUrl,
    ingestRequest,
    type BrowserReimportCounts,
    type BrowserReimportItem,
    type BrowserReimportReport,
    type BrowserReimportScope,
    type BrowserReimportState,
    type BrowserReimportTask,
} from '@mf/shared'
import { newId, now, type Db } from '../connection'
import { BrowserReimportError, runAsReimportCommit } from '../reimport-guard'
import { runAsSyncDevice } from '../tenancy'
import type { Store } from '../store'
import { createImportedFolderSourceValidator } from './folders'

export interface ReimportCreateInput {
    deviceId: string
    scope: BrowserReimportScope
    total: number
    revision: string
    clientKey: string
}

interface ReimportTaskRow {
    id: string
    client_key: string
    device_id: string
    scope: BrowserReimportScope
    state: BrowserReimportState
    total: number
    received: number
    before_json: string
    revision: string
    backup_file: string | null
    backup_created_at: string | null
    report_json: string | null
    error_code: string | null
    error_hint: string | null
    created_at: string
    updated_at: string
    expires_at: string
}

interface ReimportBatchRow {
    offset: number
    payload: string
    fingerprint: string
    item_count: number
}

function taskFromRow(row: ReimportTaskRow): BrowserReimportTask {
    return {
        id: row.id,
        clientKey: row.client_key,
        deviceId: row.device_id,
        scope: row.scope,
        state: row.state,
        total: row.total,
        received: row.received,
        before: JSON.parse(row.before_json) as BrowserReimportCounts,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at,
        backup: row.backup_file
            ? { filename: row.backup_file, createdAt: row.backup_created_at ?? row.updated_at }
            : null,
        report: row.report_json ? (JSON.parse(row.report_json) as BrowserReimportReport) : null,
        error: row.error_code ? { code: row.error_code, hint: row.error_hint ?? row.error_code } : null,
    }
}

function taskRow(db: Db, id: string): ReimportTaskRow {
    const row = db.prepare('SELECT * FROM browser_reimport_task WHERE id = ?').get(id) as ReimportTaskRow | undefined
    if (!row) throw new BrowserReimportError('task_not_found', '找不到这次重新导入，请重新读取浏览器书签。', 404)
    return row
}

/** 只清失联上传；committing 必须由同步提交、失败处理或首次连接恢复终结，不能靠 TTL 放行。 */
function expireUploads(db: Db, at: string): void {
    const expired = db
        .prepare(
            `UPDATE browser_reimport_task
             SET state = 'expired', updated_at = ?, error_code = 'expired', error_hint = '上传已超过 30 分钟未活动，原书签库未改变，请重新导入。'
             WHERE state = 'uploading' AND expires_at <= ? RETURNING id`,
        )
        .all(at, at) as Array<{ id: string }>
    if (expired.length === 0) return
    const clear = db.prepare('DELETE FROM browser_reimport_batch WHERE task_id = ?')
    for (const row of expired) clear.run(row.id)
}

const fingerprint = (payload: string): string => createHash('sha256').update(payload).digest('hex')

/** 覆盖、计数、载荷指纹与 schema 都重验；禁止 received 被误写成 total 就清空正式库。 */
function validateBatches(db: Db, task: ReimportTaskRow, visit?: (item: BrowserReimportItem) => void): void {
    let received = 0
    let validUrls = 0
    const validateSource = createImportedFolderSourceValidator(task.device_id)
    const batches = db
        .prepare(
            'SELECT offset, payload, fingerprint, item_count FROM browser_reimport_batch WHERE task_id = ? ORDER BY offset',
        )
        .iterate(task.id) as unknown as Iterable<ReimportBatchRow>
    for (const batch of batches) {
        if (batch.offset !== received || fingerprint(batch.payload) !== batch.fingerprint) {
            throw new BrowserReimportError('upload_incomplete', '暂存批次缺失或校验失败，原书签库未改变，请重新上传。')
        }
        let payload: unknown
        try {
            payload = JSON.parse(batch.payload)
        } catch {
            throw new BrowserReimportError('upload_incomplete', '暂存批次格式损坏，原书签库未改变，请重新上传。')
        }
        const parsed = ingestRequest.shape.items.safeParse(payload)
        if (!parsed.success || parsed.data.length !== batch.item_count || received + batch.item_count > task.total) {
            throw new BrowserReimportError('upload_incomplete', '暂存批次数量不一致，原书签库未改变，请重新上传。')
        }
        for (const item of parsed.data) {
            // 所有批次共用来源图校验；冲突在备份/清空前发现，提交时仍再验以防暂存损坏。
            validateSource(item)
            if (task.scope !== 'all' && item.root !== undefined && item.root !== task.scope) {
                throw new BrowserReimportError(
                    'folder_source_conflict',
                    '来源目录 root 与本次确认的浏览器范围不一致，请重新读取并确认。',
                )
            }
            if (canonicalizeUrl(item.url)) validUrls++
            visit?.(item)
        }
        received += batch.item_count
    }
    if (received !== task.total || received !== task.received) {
        throw new BrowserReimportError('upload_incomplete', '浏览器书签尚未全部上传，原书签库未改变，请继续上传。')
    }
    if (validUrls === 0) {
        throw new BrowserReimportError('empty_source', '来源里没有有效的 HTTP/HTTPS 书签，不能替换当前书签库。', 400)
    }
}

function assertBackupFilename(filename: string): void {
    if (!filename || filename === '.' || filename === '..' || /[/\\\0]/.test(filename)) {
        throw new BrowserReimportError('invalid_request', '服务器备份文件名无效，原书签库未改变。', 400)
    }
}

export const browserReimportMethods = {
    /** 全表口径，不走列表的私密/隐藏/归档过滤；目录只计真正会删除的非系统行。 */
    browserReimportInventory(this: Store): { counts: BrowserReimportCounts; revision: string } {
        return this.inSavepoint('mf_reimport_inventory', () => {
            const db = this.db
            const row = db
                .prepare(
                    `SELECT
                (SELECT COUNT(*) FROM bookmarks) AS bookmarks,
                (SELECT COUNT(*) FROM bookmarks WHERE is_private = 1) AS privateBookmarks,
                (SELECT COUNT(*) FROM folders WHERE is_system_inbox != 1) AS folders,
                (SELECT COUNT(*) FROM material) AS materials,
                (SELECT COALESCE(MAX(id), 0) FROM changes) AS changeId,
                (SELECT epoch FROM library_write_epoch WHERE singleton = 1) AS epoch`,
                )
                .get() as {
                bookmarks: number
                privateBookmarks: number
                folders: number
                materials: number
                changeId: number
                epoch: number
            }
            const counts: BrowserReimportCounts = {
                bookmarks: row.bookmarks,
                folders: row.folders,
                materials: row.materials,
                privateBookmarks: row.privateBookmarks,
            }
            const hash = createHash('sha256').update(JSON.stringify([row.changeId, row.epoch, counts]))
            // 除日志水位外也校验真实实体，覆盖不记 changes 的资料修改与直接数据修复；逐行散列不复制大库。
            for (const table of ['bookmarks', 'folders', 'material']) {
                hash.update(table)
                for (const entity of db.prepare(`SELECT * FROM ${table} ORDER BY id`).iterate()) {
                    hash.update(JSON.stringify(entity)).update('\n')
                }
            }
            return { counts, revision: hash.digest('hex') }
        })
    },

    getBrowserReimport(this: Store, id: string): BrowserReimportTask | null {
        return this.inSavepoint('mf_reimport_get', () => {
            const db = this.db
            expireUploads(db, now())
            const row = db.prepare('SELECT * FROM browser_reimport_task WHERE id = ?').get(id) as
                | ReimportTaskRow
                | undefined
            return row ? taskFromRow(row) : null
        })
    },

    activeBrowserReimport(this: Store): BrowserReimportTask | null {
        return this.inSavepoint('mf_reimport_active', () => {
            const db = this.db
            expireUploads(db, now())
            const row = db
                .prepare("SELECT * FROM browser_reimport_task WHERE state IN ('uploading','committing') LIMIT 1")
                .get() as ReimportTaskRow | undefined
            return row ? taskFromRow(row) : null
        })
    },

    latestBrowserReimport(this: Store, deviceId: string): BrowserReimportTask | null {
        return this.inSavepoint('mf_reimport_latest', () => {
            const db = this.db
            expireUploads(db, now())
            const row = db
                .prepare(
                    'SELECT * FROM browser_reimport_task WHERE device_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1',
                )
                .get(deviceId) as ReimportTaskRow | undefined
            return row ? taskFromRow(row) : null
        })
    },

    createBrowserReimport(this: Store, input: ReimportCreateInput): BrowserReimportTask {
        if (!Number.isSafeInteger(input.total) || input.total <= 0) {
            throw new BrowserReimportError('empty_source', '来源书签不能为空，请先读取浏览器书签。', 400)
        }
        if (!input.deviceId || !input.clientKey || !input.revision || !['all', 'bar', 'other'].includes(input.scope)) {
            throw new BrowserReimportError('invalid_request', '重新导入参数不完整，请重新读取并确认。', 400)
        }
        return this.inTransaction(() => {
            const db = this.db
            const at = now()
            expireUploads(db, at)
            const existing = db
                .prepare('SELECT * FROM browser_reimport_task WHERE client_key = ?')
                .get(input.clientKey) as ReimportTaskRow | undefined
            if (existing) {
                if (
                    existing.device_id !== input.deviceId ||
                    existing.scope !== input.scope ||
                    existing.total !== input.total ||
                    existing.revision !== input.revision
                ) {
                    throw new BrowserReimportError(
                        'idempotency_conflict',
                        '同一次重新导入的来源或确认信息已改变，请重新发起。',
                    )
                }
                return taskFromRow(existing)
            }
            if (db.prepare("SELECT 1 FROM browser_reimport_task WHERE state IN ('uploading','committing')").get()) {
                throw new BrowserReimportError('browser_reimport_active', '已有重新导入任务正在进行，请先完成或取消。')
            }
            if (this.activeOrganizeTask()) {
                throw new BrowserReimportError('organize_task_active', '整理或撤销任务尚未结束，请等待完成或先停止。')
            }
            if (db.prepare("SELECT 1 FROM link_check_task WHERE status IN ('running','stopping') LIMIT 1").get()) {
                throw new BrowserReimportError('link_check_task_active', '失效检测尚未结束，请等待完成或先停止。')
            }
            if (this.deviceSyncEnabled(input.deviceId)) {
                throw new BrowserReimportError('sync_enabled', '请先关闭并停稳浏览器双向同步，再重新导入。')
            }
            const inventory = this.browserReimportInventory()
            if (inventory.revision !== input.revision) {
                throw new BrowserReimportError('library_changed', '书签库在确认期间发生了变化，请重新预检并确认。')
            }
            this.ensureDevice(input.deviceId)
            const id = newId()
            db.prepare(
                `INSERT INTO browser_reimport_task
                (id, client_key, device_id, scope, state, total, received, before_json, revision, created_at, updated_at, expires_at)
                VALUES (?,?,?,?,'uploading',?,0,?,?,?,?,?)`,
            ).run(
                id,
                input.clientKey,
                input.deviceId,
                input.scope,
                input.total,
                JSON.stringify(inventory.counts),
                input.revision,
                at,
                at,
                new Date(Date.parse(at) + BROWSER_REIMPORT_IDLE_MS).toISOString(),
            )
            return taskFromRow(taskRow(db, id))
        })
    },

    stageBrowserReimport(this: Store, id: string, offset: number, items: BrowserReimportItem[]): BrowserReimportTask {
        const parsed = ingestRequest.shape.items.safeParse(items)
        if (!Number.isSafeInteger(offset) || offset < 0 || !parsed.success) {
            throw new BrowserReimportError('invalid_request', '上传批次格式无效，请重新读取浏览器书签。', 400)
        }
        const payload = JSON.stringify(parsed.data)
        const fp = fingerprint(payload)
        return this.inTransaction(() => {
            const db = this.db
            const at = now()
            expireUploads(db, at)
            const row = taskRow(db, id)
            if (row.state !== 'uploading') {
                throw new BrowserReimportError(
                    'invalid_state',
                    '这次重新导入已不再接受上传，请查看任务结果或重新发起。',
                )
            }
            const stored = db
                .prepare('SELECT fingerprint FROM browser_reimport_batch WHERE task_id = ? AND offset = ?')
                .get(id, offset) as { fingerprint: string } | undefined
            if (stored && stored.fingerprint !== fp) {
                throw new BrowserReimportError('batch_conflict', '同一上传位置的内容不一致，请取消本次任务并重新导入。')
            }
            if (!stored) {
                if (offset !== row.received) {
                    throw new BrowserReimportError('batch_gap', '上传位置与服务器进度不一致，请从已接收的位置继续。')
                }
                if (offset + parsed.data.length > row.total) {
                    throw new BrowserReimportError(
                        'upload_overflow',
                        '上传条数超出本次已确认的来源总数，请重新读取并确认。',
                    )
                }
                db.prepare(
                    'INSERT INTO browser_reimport_batch(task_id, offset, payload, fingerprint, item_count) VALUES (?,?,?,?,?)',
                ).run(id, offset, payload, fp, parsed.data.length)
                db.prepare('UPDATE browser_reimport_task SET received = received + ? WHERE id = ?').run(
                    parsed.data.length,
                    id,
                )
            }
            db.prepare('UPDATE browser_reimport_task SET updated_at = ?, expires_at = ? WHERE id = ?').run(
                at,
                new Date(Date.parse(at) + BROWSER_REIMPORT_IDLE_MS).toISOString(),
                id,
            )
            return taskFromRow(taskRow(db, id))
        })
    },

    cancelBrowserReimport(this: Store, id: string): BrowserReimportTask {
        return this.inTransaction(() => {
            const db = this.db
            expireUploads(db, now())
            const row = taskRow(db, id)
            if (row.state === 'cancelled' || row.state === 'failed' || row.state === 'expired') return taskFromRow(row)
            if (row.state !== 'uploading') {
                throw new BrowserReimportError(
                    'invalid_state',
                    '提交已开始或已完成，不能取消；请查看任务结果与服务器备份。',
                )
            }
            db.prepare("UPDATE browser_reimport_task SET state = 'cancelled', updated_at = ? WHERE id = ?").run(
                now(),
                id,
            )
            db.prepare('DELETE FROM browser_reimport_batch WHERE task_id = ?').run(id)
            return taskFromRow(taskRow(db, id))
        })
    },

    prepareBrowserReimportCommit(this: Store, id: string): BrowserReimportTask {
        return this.inTransaction(() => {
            const db = this.db
            expireUploads(db, now())
            const row = taskRow(db, id)
            if (row.state === 'completed') return taskFromRow(row)
            if (row.state !== 'uploading') {
                throw new BrowserReimportError('invalid_state', '这次重新导入不能再次提交，请查看任务状态或重新发起。')
            }
            if (row.received !== row.total) {
                throw new BrowserReimportError(
                    'upload_incomplete',
                    '浏览器书签尚未全部上传，原书签库未改变，请继续上传。',
                )
            }
            if (this.assertBookmarkCapacity) {
                const keys = new Set<string>()
                validateBatches(db, row, item => {
                    const key = canonicalizeUrl(item.url)?.canonical
                    if (key) keys.add(key)
                })
                this.assertBookmarkCapacity(keys.size, true)
            } else {
                validateBatches(db, row)
            }
            if (this.browserReimportInventory().revision !== row.revision) {
                throw new BrowserReimportError(
                    'library_changed',
                    '书签库在确认后发生了变化，原书签库未改变，请重新预检并确认。',
                )
            }
            db.prepare("UPDATE browser_reimport_task SET state = 'committing', updated_at = ? WHERE id = ?").run(
                now(),
                id,
            )
            return taskFromRow(taskRow(db, id))
        })
    },

    /** 服务层必须先持久化服务器备份；此方法内无 await、无 Pipeline、无模型或出站抓取。 */
    finishBrowserReimport(this: Store, id: string, backupFilename: string): BrowserReimportTask {
        const db = this.db
        return runAsReimportCommit(db, id, () =>
            this.inTransaction(() => {
                const task = taskRow(db, id)
                if (task.state === 'completed') return taskFromRow(task)
                if (task.state !== 'committing') {
                    throw new BrowserReimportError('invalid_state', '任务尚未准备提交，原书签库未改变。')
                }
                assertBackupFilename(backupFilename)
                validateBatches(db, task)
                if (this.browserReimportInventory().revision !== task.revision) {
                    throw new BrowserReimportError(
                        'library_changed',
                        '书签库在确认后发生了变化，原书签库未改变，请重新预检并确认。',
                    )
                }
                const old = db.prepare('SELECT id, url_raw, url_canonical, is_private FROM bookmarks').all() as Array<{
                    id: string
                    url_raw: string
                    url_canonical: string
                    is_private: number
                }>
                const privateCanonicals = new Set<string>()
                const privateIds: string[] = []
                for (const bm of old) {
                    if (bm.is_private !== 1) continue
                    privateIds.push(bm.id)
                    privateCanonicals.add(bm.url_canonical)
                    const normalized = canonicalizeUrl(bm.url_raw)
                    if (normalized) privateCanonicals.add(normalized.canonical)
                }
                return runAsSyncDevice(task.device_id, () => {
                    const watermark = this.maxChangeId()
                    this.resetLibraryForReimport(task.device_id)
                    // reset 的旧 delete 载荷也标明私密；新 upsert 从首次 INSERT 起就是最终私密状态。
                    if (privateIds.length > 0) {
                        db.prepare(
                            `UPDATE changes SET payload = json_set(payload, '$.is_private', 1)
                        WHERE id > ? AND entity = 'bookmark' AND op = 'delete'
                          AND entity_id IN (SELECT value FROM json_each(?))`,
                        ).run(watermark, JSON.stringify(privateIds))
                    }
                    // snapshot 无 bookmark FK；旧元数据不能在新库继续挂着失效书签 ID（文件由既有孤儿清理处理）。
                    db.exec('DELETE FROM snapshot')
                    const seen = new Map<string, string>()
                    const orderFolders: string[] = []
                    const orderBookmarks: string[] = []
                    const report: BrowserReimportReport = {
                        imported: 0,
                        skippedDuplicate: 0,
                        skippedInvalid: 0,
                        folders: 0,
                        privateRestored: 0,
                    }
                    validateBatches(db, task, item => {
                        const canonical = canonicalizeUrl(item.url)
                        if (!canonical) {
                            report.skippedInvalid++
                            return
                        }
                        let bookmarkId = seen.get(canonical.canonical)
                        // 重复 URL 的另一来源目录仍是独立实体，目录身份也必须在本次事务内绑定。
                        // 老 other 任务仅靠 scope 可可靠恢复根；all 无元数据不推测，沿用默认 bar。
                        const folder =
                            !bookmarkId || item.browserFolderIds !== undefined
                                ? this.ensureImportedPath(
                                      { ...item, root: item.root ?? (task.scope === 'other' ? 'other' : undefined) },
                                      task.device_id,
                                  )
                                : undefined
                        if (bookmarkId) {
                            report.skippedDuplicate++
                        } else {
                            const isPrivate = privateCanonicals.has(canonical.canonical)
                            const bm = this.createBookmark({
                                folderId: folder!.id,
                                urlRaw: item.url,
                                urlCanonical: canonical.canonical,
                                title: item.title,
                                addedAt: item.addedAt,
                                batchCapacityChecked: true,
                                urlKeyVersion: canonical.rulesVersion,
                                isPrivate,
                            })
                            bookmarkId = bm.id
                            seen.set(canonical.canonical, bookmarkId)
                            report.imported++
                            if (isPrivate) report.privateRestored++
                        }
                        const folderId = folder?.id ?? this.getBookmark(bookmarkId)?.folder_id
                        const lineage: string[] = []
                        let current = folderId ? this.getFolder(folderId) : undefined
                        const walked = new Set<string>()
                        while (current && !walked.has(current.id)) {
                            walked.add(current.id)
                            if (current.is_system_inbox !== 1) lineage.push(current.id)
                            current = current.parent_id ? this.getFolder(current.parent_id) : undefined
                        }
                        for (const id of lineage.reverse()) orderFolders.push(id)
                        if (bookmarkId) orderBookmarks.push(bookmarkId)
                        // 跨批重复也回填身份：多个浏览器节点可以安全映射到同一规范 URL。
                        if (item.browserId)
                            this.upsertIdentity({
                                deviceId: task.device_id,
                                browserBookmarkId: item.browserId,
                                appBookmarkId: bookmarkId,
                            })
                    })
                    this.saveBrowserOrder([...new Set(orderFolders)], [...new Set(orderBookmarks)])
                    report.folders = Number(
                        db.prepare('SELECT COUNT(*) AS n FROM folders WHERE is_system_inbox != 1').get()!.n,
                    )
                    const at = now()
                    this.audit('data.reimport_from_browser', JSON.stringify(report), task.device_id)
                    // 重导明确不物化资料：一次性旧库回灌也不能在下一次启动时偷偷改变新来源。
                    this.setPref('materials_backfilled_v10', true)
                    db.prepare('UPDATE library_write_epoch SET epoch = epoch + 1 WHERE singleton = 1').run()
                    db.prepare(
                        `UPDATE browser_reimport_task SET state = 'completed', report_json = ?, backup_file = ?,
                    backup_created_at = ?, updated_at = ?, error_code = NULL, error_hint = NULL WHERE id = ?`,
                    ).run(JSON.stringify(report), backupFilename, at, at, id)
                    db.prepare('DELETE FROM browser_reimport_batch WHERE task_id = ?').run(id)
                    return taskFromRow(taskRow(db, id))
                })
            }),
        )
    },

    failBrowserReimport(
        this: Store,
        id: string,
        code: string,
        hint: string,
        backupFilename?: string,
    ): BrowserReimportTask {
        return this.inTransaction(() => {
            const db = this.db
            const task = taskRow(db, id)
            if (task.state === 'completed' || task.state === 'cancelled') return taskFromRow(task)
            if (backupFilename !== undefined) assertBackupFilename(backupFilename)
            const at = now()
            db.prepare(
                `UPDATE browser_reimport_task SET state = 'failed', error_code = ?, error_hint = ?, updated_at = ?,
                backup_file = COALESCE(?, backup_file), backup_created_at = CASE WHEN ? IS NOT NULL THEN ? ELSE backup_created_at END
                WHERE id = ?`,
            ).run(code, hint, at, backupFilename ?? null, backupFilename ?? null, at, id)
            db.prepare('DELETE FROM browser_reimport_batch WHERE task_id = ?').run(id)
            return taskFromRow(taskRow(db, id))
        })
    },

    /** 仅在连接首次纳入服务时调用；不能在每次查询时把另一正常请求的 committing 错判为中断。 */
    recoverBrowserReimports(this: Store, backups: Record<string, { filename: string; createdAt: string }> = {}): void {
        this.inTransaction(() => {
            const db = this.db
            const at = now()
            const interrupted = db
                .prepare("SELECT id FROM browser_reimport_task WHERE state = 'committing'")
                .all() as Array<{ id: string }>
            const recover = db.prepare(`UPDATE browser_reimport_task SET state = 'failed', error_code = 'interrupted',
                error_hint = '重新导入提交被中断，原书签库未改变，请重新发起；已完成的服务器备份仍保留。', updated_at = ?,
                backup_file = COALESCE(?, backup_file), backup_created_at = COALESCE(?, backup_created_at)
                WHERE id = ? AND state = 'committing'`)
            for (const task of interrupted) {
                // 文件存在性/属主目录由服务层核实；仓储只接受当前遗留任务的固定命名，不给别的任务改回执。
                const backup = backups[task.id]
                const owned =
                    backup?.filename === `pre-reimport-${task.id}.json` && Number.isFinite(Date.parse(backup.createdAt))
                recover.run(at, owned ? backup.filename : null, owned ? backup.createdAt : null, task.id)
            }
            expireUploads(db, at)
            db.exec(
                "DELETE FROM browser_reimport_batch WHERE task_id IN (SELECT id FROM browser_reimport_task WHERE state NOT IN ('uploading','committing'))",
            )
        })
    },
}
