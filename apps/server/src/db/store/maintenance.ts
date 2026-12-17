import { groupDuplicateBookmarks } from '../duplicates'
import { newId, now } from '../connection'
import { currentUserId } from '../tenancy'
import { type BookmarkRow, type LinkCheckTaskRow, type DuplicateSuggestion } from './rows'
import type { Store } from '../store'
import type { AuditMeta, AuditQuery, AuditRecord } from '../registry'

export const maintenanceMethods = {
    // ---------- 操作审计日志（D58；D214 范围/操作者/归属主体/实例） ----------
    /**
     * 记一条审计事件。红线：detail 是一行人类可读摘要，
     * 绝不落密码/token 原值或摘要/apiKey——调用方负责脱敏。
     * source = 客户端标识（IP 或 clientKey）。
     * D214 缺省 = personal（当前请求用户既是操作者也是归属主体）；需要实例/受限范围时显式传 meta。
     */
    audit(this: Store, kind: string, detail: string, source?: string | null, meta: AuditMeta = {}): void {
        const uid = currentUserId()
        this.db
            .prepare(
                `INSERT INTO audit_log
           (kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id)
         VALUES (?,?,?,?,?,?,?,?)`,
            )
            .run(
                kind,
                detail.slice(0, 300),
                source?.slice(0, 100) ?? null,
                now(),
                meta.scope ?? 'personal',
                meta.actorUserId === undefined ? uid : meta.actorUserId,
                meta.subjectUserId === undefined ? uid : meta.subjectUserId,
                meta.instanceId ?? this.auditInstanceId ?? null,
            )
    },

    queryAudit(this: Store, q: AuditQuery): AuditRecord[] {
        const clauses = [`scope IN (${q.scopes.map(() => '?').join(',')})`]
        const args: string[] = [...q.scopes]
        if (q.subjectUserId) {
            clauses.push('subject_user_id = ?')
            args.push(q.subjectUserId)
        }
        if (q.actorUserId) {
            clauses.push('actor_user_id = ?')
            args.push(q.actorUserId)
        }
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 25)), 2000)
        const offset = Math.max(0, Math.trunc(q.offset ?? 0))
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(...args, limit, offset) as unknown as AuditRecord[]
    },

    countAudit(this: Store, q: Pick<AuditQuery, 'scopes' | 'subjectUserId' | 'actorUserId'>): number {
        const clauses = [`scope IN (${q.scopes.map(() => '?').join(',')})`]
        const args: string[] = [...q.scopes]
        if (q.subjectUserId) {
            clauses.push('subject_user_id = ?')
            args.push(q.subjectUserId)
        }
        if (q.actorUserId) {
            clauses.push('actor_user_id = ?')
            args.push(q.actorUserId)
        }
        const row = this.db
            .prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE ${clauses.join(' AND ')}`)
            .get(...args) as { c: number }
        return row.c
    },

    getAuditById(this: Store, id: number): AuditRecord | undefined {
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log WHERE id = ?`,
            )
            .get(id) as AuditRecord | undefined
    },

    /** 兼容旧调用：按时间倒序返回（含全部范围；D214 起受控查询走 queryAudit/countAudit） */
    listAudit(this: Store, limit = 100): AuditRecord[] {
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?`,
            )
            .all(Math.min(Math.max(1, Math.trunc(limit)), 2000)) as unknown as AuditRecord[]
    },

    /**
     * 增长表保留裁剪（D58，NAS 单文件 SQLite 红线——三张只增不减的表此前无任何清理）：
     *  - changes：同步游标日志，保 14 天（设备长期离线漏拉由 D53 treesDiffer catch-up 全量对齐兜底，裁剪安全）；
     *  - events：产品埋点，保 90 天；
     *  - idempotency：导入幂等缓存，保 7 天；
     *  - audit_log：保最近 1000 条。
     *  - ai_usage_event：保最近 5000 条（D192）。
     * 幂等可重跑：调用点 = 启动一次 + startScheduler 每日一次。
     */
    pruneRetention(this: Store): {
        changes: number
        events: number
        idempotency: number
        audit: number
        rejects: number
        aiUsage: number
        analytics: {
            events: number
            placements: number
            searchSessions: number
            bookmarkOpens: number
            anonymousClicks: number
            rollups: number
        }
    } {
        const count = (sql: string, ...args: Array<string | number>): number => {
            const r = this.db.prepare(sql).run(...args)
            return Number(r.changes)
        }
        const daysAgo = (d: number): string => new Date(Date.now() - d * 86400_000).toISOString()
        // ai_usage 无自增 id：按 created_at 裁到保留窗口内最新 5000 条之外
        let aiUsage = 0
        try {
            const cut = this.db
                .prepare(
                    `SELECT created_at FROM ai_usage_event ORDER BY created_at DESC LIMIT 1 OFFSET 4999`,
                )
                .get() as { created_at: string } | undefined
            if (cut?.created_at) {
                aiUsage = count('DELETE FROM ai_usage_event WHERE created_at < ?', cut.created_at)
            }
        } catch {
            aiUsage = 0
        }
        // D213：分析原始事件 90 天（裁剪前先结算入日汇总）、关联键/会话到期清理、日汇总 13 个月
        const analytics = this.pruneAnalytics()
        return {
            changes: count('DELETE FROM changes WHERE created_at < ?', daysAgo(14)),
            events: count('DELETE FROM events WHERE created_at < ?', daysAgo(90)),
            idempotency: count('DELETE FROM idempotency WHERE created_at < ?', daysAgo(7)),
            // D123 拒收负缓存：90 天（与 events 同档）——超过窗口重发一次可接受，缓存不是事实源
            rejects: count('DELETE FROM llm_reject_cache WHERE created_at < ?', daysAgo(90)),
            audit: count('DELETE FROM audit_log WHERE id <= (SELECT MAX(id) - 1000 FROM audit_log)'),
            aiUsage,
            analytics,
        }
    },

    /** D81：操作回执保留裁剪（7 天，与 idempotency 同口径；opId 幂等窗口足够覆盖重试队列寿命） */
    pruneOpReceipts(this: Store): number {
        const cutoff = new Date(Date.now() - 7 * 86400_000).toISOString()
        return Number(this.db.prepare('DELETE FROM sync_op_receipt WHERE created_at < ?').run(cutoff).changes)
    },

    // ---------- 维护报告 ----------
    saveReport(this: Store, type: string, findings: unknown): string {
        const id = newId()
        this.db
            .prepare('INSERT INTO maintenance_report (id, type, findings, created_at) VALUES (?,?,?,?)')
            .run(id, type, JSON.stringify(findings), now())
        return id
    },

    latestReport(this: Store, type: string): { id: string; findings: unknown; created_at: string } | undefined {
        const row = this.db
            .prepare('SELECT * FROM maintenance_report WHERE type = ? ORDER BY created_at DESC LIMIT 1')
            .get(type) as { id: string; findings: string; created_at: string } | undefined
        return row ? { id: row.id, findings: JSON.parse(row.findings), created_at: row.created_at } : undefined
    },

    listReports(this: Store, type?: string): Array<{ id: string; type: string; created_at: string }> {
        const stmt = type
            ? this.db.prepare(
                  'SELECT id, type, created_at FROM maintenance_report WHERE type = ? ORDER BY created_at DESC LIMIT 50',
              )
            : this.db.prepare('SELECT id, type, created_at FROM maintenance_report ORDER BY created_at DESC LIMIT 50')
        return (type ? stmt.all(type) : stmt.all()) as unknown as Array<{
            id: string
            type: string
            created_at: string
        }>
    },

    /** 死链检测的候选：最久未检查的 N 条（跳过私密书签——隐私红线） */
    candidatesForLinkCheck(this: Store, limit: number): BookmarkRow[] {
        return this.db
            .prepare(
                `SELECT * FROM bookmarks WHERE status != 'archived' AND is_private = 0
         AND archived_into IS NULL AND materialized_at IS NULL
         ORDER BY IFNULL(last_checked_at, '1970') ASC LIMIT ${limit}`,
            )
            .all() as unknown as BookmarkRow[]
    },

    // ---------- D105 失效检测后台任务（link_check_task，每库单活动任务） ----------

    createLinkTask(this: Store, row: LinkCheckTaskRow): void {
        this.db
            .prepare(
                `INSERT INTO link_check_task
         (id, scope_folder_id, scope_label, status, total, checked, dead, suspect, normal, skipped,
          error, report_id, started_at, finished_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
                row.id,
                row.scope_folder_id,
                row.scope_label,
                row.status,
                row.total,
                row.checked,
                row.dead,
                row.suspect,
                row.normal,
                row.skipped,
                row.error,
                row.report_id,
                row.started_at,
                row.finished_at,
            )
    },

    getLinkTask(this: Store, id: string): LinkCheckTaskRow | null {
        return (
            (this.db.prepare('SELECT * FROM link_check_task WHERE id = ?').get(id) as LinkCheckTaskRow | undefined) ??
            null
        )
    },

    latestLinkTask(this: Store): LinkCheckTaskRow | null {
        return (
            (this.db.prepare('SELECT * FROM link_check_task ORDER BY started_at DESC, rowid DESC LIMIT 1').get() as
                LinkCheckTaskRow | undefined) ?? null
        )
    },

    updateLinkTask(this: Store, id: string, fields: Partial<LinkCheckTaskRow>): void {
        const keys = Object.keys(fields).filter(k => fields[k as keyof LinkCheckTaskRow] !== undefined)
        if (keys.length === 0) return
        // 计数列用自增写法（运行器逐条回填进度），其余字段参数化
        const counterCols = new Set(['total', 'checked', 'dead', 'suspect', 'normal', 'skipped'])
        const set: string[] = []
        const vals: (string | number | null)[] = []
        for (const k of keys) {
            if (counterCols.has(k)) {
                set.push(`${k} = ${k} + ?`)
                vals.push(fields[k as keyof LinkCheckTaskRow] as number)
            } else {
                set.push(`${k} = ?`)
                vals.push(fields[k as keyof LinkCheckTaskRow] as string | null)
            }
        }
        this.db.prepare(`UPDATE link_check_task SET ${set.join(', ')} WHERE id = ?`).run(...vals, id)
    },

    /** 范围内候选计数（与 pendingLinkCheckBatch 同口径：非私密/未归档/未转资料） */
    countLinkCheckScope(this: Store, scopeFolderIds: string[] | null): number {
        const conds = `status != 'archived' AND is_private = 0 AND archived_into IS NULL AND materialized_at IS NULL`
        if (scopeFolderIds === null) {
            return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM bookmarks WHERE ${conds}`).get()?.n ?? 0)
        }
        if (scopeFolderIds.length === 0) return 0
        // 极端子树截断同 listBookmarks（>500 目录截断保护 SQL 变量上限，超出分支本轮不进范围）
        const ids = scopeFolderIds.slice(0, 500)
        if (scopeFolderIds.length > 500)
            console.warn(`[linkCheck] scope folderIds truncated 500/${scopeFolderIds.length}`)
        return Number(
            this.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM bookmarks WHERE ${conds} AND folder_id IN (${ids.map(() => '?').join(',')})`,
                )
                .get(...ids)?.n ?? 0,
        )
    },

    /**
     * 任务待检批次：范围内、本轮未检过（last_checked_at < started_at）、最久未检优先。
     * 判据由落库的 last_checked_at 派生而非内存快照——进程重启后同一判据天然续跑（D105）。
     */
    pendingLinkCheckBatch(this: Store, scopeFolderIds: string[] | null, startedAt: string, limit: number): BookmarkRow[] {
        const conds = `status != 'archived' AND is_private = 0 AND archived_into IS NULL AND materialized_at IS NULL
       AND (last_checked_at IS NULL OR last_checked_at < ?)`
        if (scopeFolderIds !== null && scopeFolderIds.length === 0) return []
        const args: (string | number)[] = [startedAt]
        let sql = `SELECT * FROM bookmarks WHERE ${conds}`
        if (scopeFolderIds !== null) {
            const ids = scopeFolderIds.slice(0, 500)
            if (scopeFolderIds.length > 500)
                console.warn(`[linkCheck] scope folderIds truncated 500/${scopeFolderIds.length}`)
            sql += ` AND folder_id IN (${ids.map(() => '?').join(',')})`
            args.push(...ids)
        }
        sql += ` ORDER BY IFNULL(last_checked_at, '1970') ASC LIMIT ${limit}`
        return this.db.prepare(sql).all(...args) as unknown as BookmarkRow[]
    },

    /** 本轮已检的最近条目（进度明细回放；内存环清空后由此还原——重启后续看的进度来源） */
    recentLinkChecks(this: Store, scopeFolderIds: string[] | null, startedAt: string, limit: number): BookmarkRow[] {
        const conds = `last_checked_at IS NOT NULL AND last_checked_at >= ? AND is_private = 0`
        if (scopeFolderIds !== null && scopeFolderIds.length === 0) return []
        const args: (string | number)[] = [startedAt]
        let sql = `SELECT * FROM bookmarks WHERE ${conds}`
        if (scopeFolderIds !== null) {
            const ids = scopeFolderIds.slice(0, 500)
            sql += ` AND folder_id IN (${ids.map(() => '?').join(',')})`
            args.push(...ids)
        }
        sql += ` ORDER BY last_checked_at DESC LIMIT ${limit}`
        return this.db.prepare(sql).all(...args) as unknown as BookmarkRow[]
    },

    /** 查重候选：同域同名分组（跳过私密）
     *  D104：全库无截断——本方法是「重复页签报告 + 合并全部执行」共同消费的唯一口径，
     *  任何窗口常数（曾 10000）都会让更大的库静默漏组（D103 的彻底化，用户拍板去掉全部扫描窗口）。 */
    duplicateGroups(this: Store): Array<{ key: string; items: BookmarkRow[] }> {
        const all = this.db
            .prepare(
                'SELECT * FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL AND is_private = 0',
            )
            .all() as unknown as BookmarkRow[]
        return groupDuplicateBookmarks(all)
    },

    /**
     * 重复书签建议清单——「重复页签实时视图」「合并全部执行」共用的唯一组装口径（D109）。
     * 每组保留收藏最早的一条（信息最全）；同毫秒平局按 id 字典序稳定决胜（A3-2）。
     * 页签标为「保留」的那条必须就是合并后留下的那条：此前报告侧与执行侧各自排序一遍（平局规则还不一样），
     * 且报告是落库快照——没有入口重新生成，页签停在 12 天前，合并后纹丝不动。
     */
    duplicateSuggestions(this: Store): DuplicateSuggestion[] {
        return this.duplicateGroups().map(g => {
            const sorted = [...g.items].sort((a, b) => a.added_at.localeCompare(b.added_at) || a.id.localeCompare(b.id))
            const keep = sorted[0]!
            return {
                key: g.key,
                keep: keep.id,
                title: keep.title,
                dupes: sorted.slice(1).map(d => d.id),
                items: sorted.map(b => ({
                    id: b.id,
                    title: b.title,
                    url: b.url_canonical,
                    added_at: b.added_at,
                    isKeep: b.id === keep.id,
                })),
            }
        })
    },

    /** 体检：久未检查/久未访问统计 */
    staleStats(this: Store, daysThreshold = 365): { stale: number; oldestCheck: string | null } {
        const threshold = new Date(Date.now() - daysThreshold * 86_400_000).toISOString()
        const row = this.db
            .prepare(
                'SELECT COUNT(*) as c, MIN(added_at) as o FROM bookmarks WHERE added_at < ? AND is_private = 0 AND archived_into IS NULL AND materialized_at IS NULL',
            )
            .get(threshold) as { c: number; o: string | null }
        return { stale: row.c, oldestCheck: row.o }
    },

    /** 归档建议清单（原型 14）：久收藏未归档非置顶——只建议不执行（红线③） */
    archiveCandidates(this: Store, 
        days = 730,
        limit = 50,
    ): Array<{
        id: string
        title: string
        url_canonical: string
        folder_id: string
        added_at: string
        hasSnapshot: boolean
    }> {
        const cutoff = new Date(Date.now() - days * 86_400_000).toISOString()
        const rows = this.db
            .prepare(
                `SELECT id, title, url_canonical, folder_id, added_at,
                (id IN (SELECT bookmark_id FROM snapshot)) AS has_snapshot
         FROM bookmarks
         WHERE status = 'normal' AND pinned = 0 AND archived_into IS NULL AND materialized_at IS NULL AND is_private = 0 AND added_at < ?
         ORDER BY added_at LIMIT ?`,
            )
            .all(cutoff, limit) as Array<{
            id: string
            title: string
            url_canonical: string
            folder_id: string
            added_at: string
            has_snapshot: number
        }>
        return rows.map(r => ({ ...r, hasSnapshot: r.has_snapshot === 1 }))
    },
}
