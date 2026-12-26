import { newId, now } from '../connection'
import { type BookmarkRow, type OrganizeTaskScope, type OrganizeTaskRow, type OrganizeTaskItemRow } from './rows'
import type { Store } from '../store'
import { enrichActionDisplay } from './organize-display'

const TASK_COLUMNS = new Set([
    'scope',
    'excluded_inbox',
    'preview',
    'sample_seed',
    'skip_convert',
    'review_ok',
    'review_wrong',
    'status',
    'phase',
    'phase_note',
    'mode',
    'total',
    'moved',
    'converted',
    'new_materials',
    'reused_materials',
    'unchanged',
    'skipped',
    'failed',
    'protected_count',
    'excluded_archived',
    'planned_new_folders',
    'created_folders',
    'reused_folders',
    'planned_categories',
    'new_categories',
    'reused_categories',
    'plan_json',
    'error',
    'lease',
    'lease_at',
    'revision',
    'can_continue',
    'continue_expires_at',
    'undo_status',
    'undo_scope',
    'undo_cursor',
    'undo_restored',
    'undo_kept',
    'undo_categories',
    'undo_folders',
    'started_at',
    'phase_at',
    'finished_at',
    'checkpoint_json',
    'vision_json',
    'structure_json',
    'tree_fingerprint',
])

const TASK_ITEM_COLUMNS = new Set([
    'kind',
    'material_type',
    'evidence_ref',
    'decision',
    'reason',
    'plan_decision',
    'plan_target_key',
    'plan_category',
    'plan_material_type',
    'plan_reason',
    'from_path',
    'to_path',
    'category_before',
    'material_before',
    'attempts',
    'batch',
    'version_id',
    'retryable',
    'updated_at',
])

export const organizeMethods = {
    // ---------- organize versions（DEV-08：apply/undo 双版本历史） ----------
    saveVersion(this: Store, 
        sessionId: string | null,
        actions: unknown[],
        opts: {
            kind?: 'apply' | 'undo'
            revertsVersionId?: string | null
            label?: string | null
            /** D92：目录整理任务关联——一次任务的多批版本可聚合展示与整次撤销 */
            taskId?: string | null
            taskBatch?: number | null
        } = {},
    ): string {
        const id = newId()
        // D173：写入期幂等快照标题/路径/依据——汇聚点在 saveVersion，各写入方零感知
        const enriched = actions.map(a => enrichActionDisplay(this, a))
        this.db
            .prepare(
                'INSERT INTO organize_version (id, session_id, actions, created_at, reverted, kind, reverts_version_id, label, task_id, task_batch) VALUES (?,?,?,?,0,?,?,?,?,?)',
            )
            .run(
                id,
                sessionId,
                JSON.stringify(enriched),
                now(),
                opts.kind ?? 'apply',
                opts.revertsVersionId ?? null,
                opts.label ?? null,
                opts.taskId ?? null,
                opts.taskBatch ?? null,
            )
        return id
    },

    getVersion(this: Store, id: string):
        | {
              id: string
              actions: unknown[]
              reverted: number
              session_id: string | null
              kind: string
              reverts_version_id: string | null
              label: string | null
              task_id: string | null
              task_batch: number | null
              created_at: string
          }
        | undefined {
        const row = this.db.prepare('SELECT * FROM organize_version WHERE id = ?').get(id) as
            | {
                  id: string
                  actions: string
                  reverted: number
                  session_id: string | null
                  kind: string
                  reverts_version_id: string | null
                  label: string | null
                  task_id: string | null
                  task_batch: number | null
                  created_at: string
              }
            | undefined
        if (!row) return undefined
        return { ...row, actions: JSON.parse(row.actions) as unknown[] }
    },

    /** DEV-08 apply 幂等：同一会话已提交的版本（崩溃后重试返回原结果，不产生第二份版本） */
    getVersionBySession(this: Store, sessionId: string): { id: string; actions: unknown[]; reverted: number } | undefined {
        const row = this.db
            .prepare(
                "SELECT * FROM organize_version WHERE session_id = ? AND kind = 'apply' ORDER BY created_at DESC LIMIT 1",
            )
            .get(sessionId) as { id: string; actions: string; reverted: number } | undefined
        if (!row) return undefined
        return { id: row.id, actions: JSON.parse(row.actions) as unknown[], reverted: row.reverted }
    },

    markReverted(this: Store, id: string): void {
        this.db.prepare('UPDATE organize_version SET reverted = 1 WHERE id = ?').run(id)
    },

    /** 列出会话/撤销历史（DEV-14 前置；刷新后仍可查看）。D91：带 label（material_convert）；D92：带任务关联 */
    countVersions(this: Store): number {
        return (this.db.prepare('SELECT COUNT(*) AS total FROM organize_version').get() as { total: number }).total
    },

    listVersions(this: Store, 
        limit = 50,
        offset = 0,
    ): Array<{
        id: string
        session_id: string | null
        kind: string
        reverted: number
        created_at: string
        actionCount: number
        label: string | null
        task_id: string | null
        task_batch: number | null
        /** D173：供路由投影摘要；不下发到客户端 */
        actions: unknown[]
    }> {
        const rows = this.db
            .prepare(
                'SELECT id, session_id, kind, reverted, created_at, actions, label, task_id, task_batch FROM organize_version ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
            )
            .all(limit, offset) as unknown as Array<{
            id: string
            session_id: string | null
            kind: string
            reverted: number
            created_at: string
            actions: string
            label: string | null
            task_id: string | null
            task_batch: number | null
        }>
        return rows.map(r => {
            const actions = JSON.parse(r.actions) as unknown[]
            return {
                id: r.id,
                session_id: r.session_id,
                kind: r.kind,
                reverted: r.reverted,
                created_at: r.created_at,
                actionCount: actions.length,
                label: r.label ?? null,
                task_id: r.task_id ?? null,
                task_batch: r.task_batch ?? null,
                actions,
            }
        })
    },

    // ---------- D92 目录整理任务（organize_task / organize_task_item） ----------

    /** 目录子树内全部有效书签（软归档/已转资料排除）——任务范围快照用；递归 CTE 去重，目录成环时自然终止 */
    subtreeBookmarks(this: Store, rootFolderId: string): BookmarkRow[] {
        return this.db
            .prepare(
                `WITH RECURSIVE sub(id) AS (
           SELECT ?
           UNION
           SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
         )
         SELECT b.* FROM bookmarks b
         WHERE b.folder_id IN (SELECT id FROM sub) AND b.archived_into IS NULL AND b.materialized_at IS NULL
         ORDER BY b.added_at DESC, b.id`,
            )
            .all(rootFolderId) as unknown as BookmarkRow[]
    },

    /** D110 整库整理的范围快照：全部有效书签（已转资料 / 软归档除外），排除指定目录子树（收纳盒、私人收藏） */
    libraryBookmarks(this: Store, excludeFolderIds: string[]): BookmarkRow[] {
        const exclude = [...new Set(excludeFolderIds)]
        const notIn = exclude.length > 0 ? ` AND folder_id NOT IN (${exclude.map(() => '?').join(',')})` : ''
        return this.db
            .prepare(
                `SELECT * FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL${notIn} ORDER BY added_at DESC, id`,
            )
            .all(...exclude) as unknown as BookmarkRow[]
    },

    /** 指定目录内的有效书签数（整库范围说明用：收纳盒里还有多少条待归位） */
    countActiveBookmarksIn(this: Store, folderIds: string[]): number {
        if (folderIds.length === 0) return 0
        return (
            this.db
                .prepare(
                    `SELECT COUNT(*) AS c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL
           AND folder_id IN (${folderIds.map(() => '?').join(',')})`,
                )
                .get(...folderIds) as { c: number }
        ).c
    },

    /** D129：目录完整路径快照（信号保留删除后可解释的当时归属）。 */
    folderPath(this: Store, folderId: string): string[] {
        const path: string[] = []
        let cur = this.getFolder(folderId)
        const seen = new Set<string>()
        while (cur && !seen.has(cur.id)) {
            seen.add(cur.id)
            path.unshift(cur.name)
            cur = cur.parent_id ? this.getFolder(cur.parent_id) : undefined
        }
        return path
    },

    /** 目录自根起的深度（根级 = 1；不存在返回 0） */
    folderDepth(this: Store, folderId: string): number {
        let depth = 0
        let cur = this.getFolder(folderId)
        const seen = new Set<string>()
        while (cur && !seen.has(cur.id)) {
            depth += 1
            seen.add(cur.id)
            cur = cur.parent_id ? this.getFolder(cur.parent_id) : undefined
        }
        return depth
    },

    getOrganizeTask(this: Store, id: string): OrganizeTaskRow | undefined {
        return this.db.prepare('SELECT * FROM organize_task WHERE id = ?').get(id) as OrganizeTaskRow | undefined
    },

    findOrganizeTaskByRequest(this: Store, requestId: string): OrganizeTaskRow | undefined {
        return this.db.prepare('SELECT * FROM organize_task WHERE request_id = ?').get(requestId) as
            OrganizeTaskRow | undefined
    },

    /** 账号级准入：进行中的整理任务或进行中的撤销（二者共用同一执行槽） */
    activeOrganizeTask(this: Store): OrganizeTaskRow | undefined {
        return this.db
            .prepare(
                `SELECT * FROM organize_task
         WHERE status IN ('queued','running','stopping') OR undo_status IN ('pending','running')
         ORDER BY created_at DESC LIMIT 1`,
            )
            .get() as OrganizeTaskRow | undefined
    },

    /** 启动/定时恢复：进程重启或 worker 异常退出后仍挂在活动态的任务 */
    interruptibleOrganizeTasks(this: Store): OrganizeTaskRow[] {
        return this.db
            .prepare(
                `SELECT * FROM organize_task
         WHERE status IN ('queued','running','stopping') OR undo_status IN ('pending','running')
         ORDER BY created_at`,
            )
            .all() as unknown as OrganizeTaskRow[]
    },

    countOrganizeTasks(this: Store): number {
        return (this.db.prepare('SELECT COUNT(*) AS total FROM organize_task').get() as { total: number }).total
    },

    listOrganizeTasks(this: Store, limit = 10, offset = 0): OrganizeTaskRow[] {
        return this.db
            .prepare('SELECT * FROM organize_task ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
            .all(limit, offset) as unknown as OrganizeTaskRow[]
    },

    updateOrganizeTask(this: Store, id: string, fields: Record<string, unknown>): void {
        const keys = Object.keys(fields).filter(k => TASK_COLUMNS.has(k))
        if (keys.length === 0) return
        this.db
            .prepare(`UPDATE organize_task SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
            .run(...(keys.map(k => fields[k] as string | number | null) as Array<string | number | null>), id)
    },

    /** 任务状态推进：revision 单调递增（轮询/SSE 门铃据此判断有无变化），可同时刷新阶段时间 */
    bumpOrganizeTask(this: Store, id: string, fields: Record<string, unknown> = {}, touchPhase = true): void {
        const keys = Object.keys(fields).filter(k => TASK_COLUMNS.has(k))
        const sets = ['revision = revision + 1', ...(touchPhase ? ['phase_at = ?'] : []), ...keys.map(k => `${k} = ?`)]
        this.db
            .prepare(`UPDATE organize_task SET ${sets.join(', ')} WHERE id = ?`)
            .run(
                ...(touchPhase ? [now()] : []),
                ...(keys.map(k => fields[k] as string | number | null) as Array<string | number | null>),
                id,
            )
    },

    /** 已形成规划但尚未提交的条目数（规划阶段进度） */
    countOrganizeTaskPlanned(this: Store, taskId: string): number {
        return (
            this.db
                .prepare(
                    "SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'remaining' AND plan_decision IS NOT NULL",
                )
                .get(taskId) as { c: number }
        ).c
    },

    /** 已移动条目的落点节点 key（D94：据此统计有多少条移出了来源目录） */
    organizeTaskMovedTargetKeys(this: Store, taskId: string): string[] {
        return (
            this.db
                .prepare(
                    "SELECT plan_target_key AS k FROM organize_task_item WHERE task_id = ? AND decision = 'moved' AND plan_target_key IS NOT NULL",
                )
                .all(taskId) as Array<{ k: string }>
        ).map(r => r.k)
    },

    /** 任务视图用：已落库的书签目录 / 资料分类承接数（只聚合，不加载明细） */
    organizeTaskTargetCounts(this: Store, taskId: string): { folders: Map<string, number>; categories: Map<string, number> } {
        const folders = new Map<string, number>()
        for (const r of this.db
            .prepare(
                "SELECT plan_target_key AS k, COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'moved' AND plan_target_key IS NOT NULL GROUP BY plan_target_key",
            )
            .all(taskId) as Array<{ k: string; c: number }>)
            folders.set(r.k, r.c)
        const categories = new Map<string, number>()
        for (const r of this.db
            .prepare(
                "SELECT plan_category AS k, COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'converted' AND plan_category IS NOT NULL GROUP BY plan_category",
            )
            .all(taskId) as Array<{ k: string; c: number }>)
            categories.set(r.k, r.c)
        return { folders, categories }
    },

    /** 新建任务 + 范围快照（同事务）：固定总数，此后新收藏不混入本任务 */
    createOrganizeTask(this: Store, task: OrganizeTaskRow, items: OrganizeTaskItemRow[]): void {
        this.db.exec('SAVEPOINT mf_organize_task_create')
        try {
            const { id, ...rest } = task
            const taskCols = Object.keys(rest)
            this.db
                .prepare(
                    `INSERT INTO organize_task (id, ${taskCols.join(', ')}) VALUES (?, ${taskCols.map(() => '?').join(', ')})`,
                )
                .run(
                    id,
                    ...(taskCols.map(c => rest[c as keyof typeof rest] as string | number | null) as Array<
                        string | number | null
                    >),
                )
            const ins = this.db.prepare(
                `INSERT INTO organize_task_item (id, task_id, bookmark_id, seq, title, base_folder_id, base_revision, privacy_revision,
          kind, material_type, evidence_ref, decision, reason, plan_decision, plan_target_key, plan_category, plan_material_type,
          plan_reason, from_path, to_path, category_before, material_before, attempts, batch, version_id, retryable, updated_at,
          verdict, verdict_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            for (const it of items) {
                ins.run(
                    it.id,
                    it.task_id,
                    it.bookmark_id,
                    it.seq,
                    it.title,
                    it.base_folder_id,
                    it.base_revision,
                    it.privacy_revision,
                    it.kind,
                    it.material_type,
                    it.evidence_ref,
                    it.decision,
                    it.reason,
                    it.plan_decision,
                    it.plan_target_key,
                    it.plan_category,
                    it.plan_material_type,
                    it.plan_reason,
                    it.from_path,
                    it.to_path,
                    it.category_before,
                    it.material_before,
                    it.attempts,
                    it.batch,
                    it.version_id,
                    it.retryable,
                    it.updated_at,
                    it.verdict,
                    it.verdict_at,
                )
            }
            this.db.exec('RELEASE mf_organize_task_create')
        } catch (err) {
            this.db.exec('ROLLBACK TO mf_organize_task_create')
            this.db.exec('RELEASE mf_organize_task_create')
            throw err
        }
    },

    /** 任务项分页。decisions 为空 = 全部；分页前总数由 countOrganizeTaskItems 给出 */
    listOrganizeTaskItems(this: Store, 
        taskId: string,
        opts: { decisions?: string[]; limit?: number; offset?: number; recent?: boolean } = {},
    ): OrganizeTaskItemRow[] {
        const limit = Math.min(200, Math.max(1, opts.limit ?? 10))
        const offset = Math.max(0, opts.offset ?? 0)
        const order = opts.recent ? 'updated_at DESC, seq DESC' : 'seq ASC'
        if (!opts.decisions || opts.decisions.length === 0) {
            return this.db
                .prepare(`SELECT * FROM organize_task_item WHERE task_id = ? ORDER BY ${order} LIMIT ? OFFSET ?`)
                .all(taskId, limit, offset) as unknown as OrganizeTaskItemRow[]
        }
        const marks = opts.decisions.map(() => '?').join(',')
        return this.db
            .prepare(
                `SELECT * FROM organize_task_item WHERE task_id = ? AND decision IN (${marks}) ORDER BY ${order} LIMIT ? OFFSET ?`,
            )
            .all(taskId, ...opts.decisions, limit, offset) as unknown as OrganizeTaskItemRow[]
    },

    countOrganizeTaskItems(this: Store, taskId: string, decisions?: string[]): number {
        if (!decisions || decisions.length === 0) {
            return (
                this.db.prepare('SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ?').get(taskId) as {
                    c: number
                }
            ).c
        }
        const marks = decisions.map(() => '?').join(',')
        return (
            this.db
                .prepare(`SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision IN (${marks})`)
                .get(taskId, ...decisions) as { c: number }
        ).c
    },

    updateOrganizeTaskItem(this: Store, id: string, fields: Record<string, unknown>): void {
        const keys = Object.keys(fields).filter(k => TASK_ITEM_COLUMNS.has(k))
        if (keys.length === 0) return
        this.db
            .prepare(`UPDATE organize_task_item SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
            .run(...(keys.map(k => fields[k] as string | number | null) as Array<string | number | null>), id)
    },

    getOrganizeTaskItemByBookmark(this: Store, taskId: string, bookmarkId: string): OrganizeTaskItemRow | undefined {
        return this.db
            .prepare('SELECT * FROM organize_task_item WHERE task_id = ? AND bookmark_id = ?')
            .get(taskId, bookmarkId) as OrganizeTaskItemRow | undefined
    },

    /** 运行器取任务项（不分页；决策集合为内部枚举，空数组 = 全部） */
    organizeTaskItemsByDecision(this: Store, taskId: string, decisions: string[]): OrganizeTaskItemRow[] {
        if (decisions.length === 0) {
            return this.db
                .prepare('SELECT * FROM organize_task_item WHERE task_id = ? ORDER BY seq')
                .all(taskId) as unknown as OrganizeTaskItemRow[]
        }
        const marks = decisions.map(() => '?').join(',')
        return this.db
            .prepare(`SELECT * FROM organize_task_item WHERE task_id = ? AND decision IN (${marks}) ORDER BY seq`)
            .all(taskId, ...decisions) as unknown as OrganizeTaskItemRow[]
    },

    getOrganizeTaskItem(this: Store, id: string): OrganizeTaskItemRow | undefined {
        return this.db.prepare('SELECT * FROM organize_task_item WHERE id = ?').get(id) as
            OrganizeTaskItemRow | undefined
    },

    // ---------- 整理预览（待评估） ----------

    /** 最近一份待评估预览（树底状态行 / 入口按钮 / 整理记录置顶用；review 不占执行槽，同账号可能有多份不同范围） */
    latestReviewOrganizeTask(this: Store): OrganizeTaskRow | undefined {
        return this.db
            .prepare("SELECT * FROM organize_task WHERE status = 'review' ORDER BY created_at DESC, id DESC LIMIT 1")
            .get() as OrganizeTaskRow | undefined
    },

    /** 同一范围已有待评估预览（新预览取代旧预览用；范围 = scope + folder_id，整库 folder_id 为空串） */
    reviewOrganizeTaskForScope(this: Store, scope: OrganizeTaskScope, folderId: string): OrganizeTaskRow | undefined {
        return this.db
            .prepare(
                "SELECT * FROM organize_task WHERE status = 'review' AND scope = ? AND folder_id = ? ORDER BY created_at DESC LIMIT 1",
            )
            .get(scope, folderId) as OrganizeTaskRow | undefined
    },

    /** 待评估态的方案构成：按 plan_decision 聚合（任务视图 proposed 字段与整理记录「拟调整 N / M」的单一来源） */
    organizeTaskProposedCounts(this: Store, taskId: string): {
        move: number
        convert: number
        keep: number
        skip: number
        fail: number
    } {
        const out = { move: 0, convert: 0, keep: 0, skip: 0, fail: 0 }
        for (const r of this.db
            .prepare(
                `SELECT plan_decision AS d, COUNT(*) AS c FROM organize_task_item
         WHERE task_id = ? AND decision = 'remaining' AND plan_decision IS NOT NULL GROUP BY plan_decision`,
            )
            .all(taskId) as Array<{ d: string; c: number }>) {
            if (r.d === 'move') out.move += r.c
            else if (r.d === 'convert') out.convert += r.c
            else if (r.d === 'keep') out.keep += r.c
            else if (r.d === 'skip') out.skip += r.c
            else if (r.d === 'fail') out.fail += r.c
        }
        return out
    },

    /** 写评估标记（仅待评估态由服务层校验）；verdict null = 撤销标记 */
    setOrganizeTaskItemVerdict(this: Store, id: string, verdict: 0 | 1 | null): void {
        this.db
            .prepare('UPDATE organize_task_item SET verdict = ?, verdict_at = ? WHERE id = ?')
            .run(verdict, verdict === null ? null : now(), id)
    },

    /** 抽检计数（写标记后重算回填任务行——计数口径唯一来源是明细行，与 moved/unchanged 同纪律） */
    organizeTaskVerdictCounts(this: Store, taskId: string): { ok: number; wrong: number } {
        const rows = this.db
            .prepare(
                'SELECT verdict, COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND verdict IS NOT NULL GROUP BY verdict',
            )
            .all(taskId) as Array<{ verdict: number; c: number }>
        const out = { ok: 0, wrong: 0 }
        for (const r of rows) {
            if (r.verdict === 1) out.ok += r.c
            else if (r.verdict === 0) out.wrong += r.c
        }
        return out
    },

    /** 各目录的有效书签数（预览树「现在」一列的单一来源：软归档 / 已转资料排除，与任务范围快照同口径） */
    bookmarkCountsByFolder(this: Store): Map<string, number> {
        const out = new Map<string, number>()
        for (const r of this.db
            .prepare(
                'SELECT folder_id AS f, COUNT(*) AS c FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL GROUP BY folder_id',
            )
            .all() as Array<{ f: string; c: number }>) {
            out.set(r.f, r.c)
        }
        return out
    },

    /** 一次任务的全部批次版本（提交顺序；撤销按其逆序） */
    taskVersions(this: Store, taskId: string): Array<{ id: string; batch: number | null; reverted: number }> {
        return this.db
            .prepare(
                'SELECT id, task_batch, reverted FROM organize_version WHERE task_id = ? ORDER BY created_at, rowid',
            )
            .all(taskId) as unknown as Array<{ id: string; batch: number | null; reverted: number }>
    },

    /** 按分类结果聚合计数（任务计数器的唯一来源——每次提交后由明细行重算，不做增量加减） */
    organizeTaskCounters(this: Store, taskId: string): {
        moved: number
        converted: number
        newMaterials: number
        reusedMaterials: number
        unchanged: number
        skipped: number
        failed: number
        remaining: number
        /** unchanged 中「证据不足」的条目数 */
        insufficient: number
        /** D95：unchanged 中「同类太少，未单独建目录」的条目数 */
        tooFew: number
        /** D110：unchanged 中因目录数量达上限而保留原位的条目数（顶级上限 / 整库新建上限） */
        capped: number
    } {
        const rows = this.db
            .prepare(
                `SELECT decision, IFNULL(material_before,'') AS mb, COUNT(*) AS c FROM organize_task_item
         WHERE task_id = ? GROUP BY decision, mb`,
            )
            .all(taskId) as Array<{ decision: string; mb: string; c: number }>
        const out = {
            moved: 0,
            converted: 0,
            newMaterials: 0,
            reusedMaterials: 0,
            unchanged: 0,
            skipped: 0,
            failed: 0,
            remaining: 0,
            insufficient: 0,
            tooFew: 0,
            capped: 0,
        }
        for (const r of rows) {
            if (r.decision === 'moved') out.moved += r.c
            else if (r.decision === 'converted') {
                out.converted += r.c
                if (r.mb === 'active') out.reusedMaterials += r.c
                else out.newMaterials += r.c
            } else if (r.decision === 'keep') out.unchanged += r.c
            else if (r.decision === 'skip') out.skipped += r.c
            else if (r.decision === 'fail') out.failed += r.c
            else out.remaining += r.c
        }
        // 证据不足单独计：AI 模式下属于「需要说明的问题」，不是「位置本来就好」
        out.insufficient = (
            this.db
                .prepare(
                    "SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'keep' AND reason = 'insufficient_evidence'",
                )
                .get(taskId) as { c: number }
        ).c
        // D95：同类太少、不值得单独建目录而保留原位的条目
        out.tooFew = (
            this.db
                .prepare(
                    "SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'keep' AND reason = 'too_few_to_group'",
                )
                .get(taskId) as { c: number }
        ).c
        // D110：目录数量达上限（顶级目录上限 / 整库新建目录上限）而保留原位的条目
        out.capped = (
            this.db
                .prepare(
                    "SELECT COUNT(*) AS c FROM organize_task_item WHERE task_id = ? AND decision = 'keep' AND reason IN ('new_roots_capped', 'new_folders_capped')",
                )
                .get(taskId) as { c: number }
        ).c
        return out
    },

    /**
     * D92 明细保留：终态任务 30 天 / 每库最近 20 次之外先原子禁用「继续」，再裁剪逐条明细与计划。
     * 版本事实不裁剪——历史版本的撤销入口不因明细过期失效。
     * 整理预览（v24）：review 超过同口径 30 天自动转 discarded（preview_expired）；discarded 计入
     * 「最近 20 次」的裁剪口径，can_continue 落 0 后 plan_json 由下方语句清空（放弃后方案不再保留）。
     */
    pruneOrganizeTasks(this: Store): number {
        const terminal = "('stopped','completed','completed_with_issues','failed','discarded')"
        const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString()
        this.db
            .prepare(
                `UPDATE organize_task SET status = 'discarded', error = 'preview_expired', finished_at = ?, can_continue = 0,
           lease = NULL, lease_at = NULL
         WHERE status = 'review' AND created_at < ?`,
            )
            .run(now(), cutoff)
        this.db
            .prepare(
                `UPDATE organize_task SET can_continue = 0 WHERE can_continue = 1 AND status IN ${terminal} AND created_at < ?`,
            )
            .run(cutoff)
        this.db
            .prepare(
                `UPDATE organize_task SET can_continue = 0 WHERE can_continue = 1 AND status IN ${terminal}
           AND id IN (SELECT id FROM organize_task WHERE status IN ${terminal} ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET 20)`,
            )
            .run()
        this.db.prepare('UPDATE organize_task SET plan_json = NULL, checkpoint_json = NULL WHERE can_continue = 0').run()
        return Number(
            this.db
                .prepare(
                    'DELETE FROM organize_task_item WHERE task_id IN (SELECT id FROM organize_task WHERE can_continue = 0)',
                )
                .run().changes,
        )
    },

    // ---------- D137⑤-1：事务 mechanics + 内联 SQL 收口（D106：services 不写 SQL/手写事务） ----------
    /** 通用 SAVEPOINT 包裹：fn 成功 RELEASE，异常 ROLLBACK TO + RELEASE 后重抛（name 为内部常量字面量） */
    inSavepoint<T>(this: Store, name: string, fn: () => T): T {
        this.db.exec(`SAVEPOINT ${name}`)
        try {
            const r = fn()
            this.db.exec(`RELEASE ${name}`)
            return r
        } catch (err) {
            this.db.exec(`ROLLBACK TO ${name}`)
            this.db.exec(`RELEASE ${name}`)
            throw err
        }
    },

    /** 通用 BEGIN 事务包裹：fn 成功 COMMIT，异常 ROLLBACK 后重抛 */
    inTransaction<T>(this: Store, fn: () => T): T {
        this.db.exec('BEGIN')
        try {
            const r = fn()
            this.db.exec('COMMIT')
            return r
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
    },

    /** commitBatch 守卫读：任务状态/租约/撤销态（原 services 内联 SELECT 收口） */
    getOrganizeTaskGuard(
        this: Store,
        taskId: string,
    ): { status: string; lease: string | null; undo_status: string } | undefined {
        return this.db
            .prepare('SELECT status, lease, undo_status FROM organize_task WHERE id = ?')
            .get(taskId) as { status: string; lease: string | null; undo_status: string } | undefined
    },

    /** 整理任务明细版本回写（原 services 内联 UPDATE 收口） */
    setOrganizeTaskItemVersion(this: Store, itemId: string, versionId: string): void {
        this.db.prepare('UPDATE organize_task_item SET version_id = ? WHERE id = ?').run(versionId, itemId)
    },

    appendOrganizeTaskEvent(
        this: Store,
        taskId: string,
        phase: string,
        message: string,
        bookmarkId?: string | null,
    ): number {
        const row = this.db
            .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM organize_task_event WHERE task_id = ?')
            .get(taskId) as { seq: number }
        const seq = (row?.seq ?? 0) + 1
        this.db
            .prepare(
                'INSERT INTO organize_task_event (id, task_id, seq, phase, message, bookmark_id, created_at) VALUES (?,?,?,?,?,?,?)',
            )
            .run(newId(), taskId, seq, phase, message.slice(0, 240), bookmarkId ?? null, now())
        return seq
    },

    listOrganizeTaskEvents(
        this: Store,
        taskId: string,
        after = 0,
        limit = 200,
    ): Array<{ seq: number; phase: string; message: string; bookmark_id: string | null; created_at: string }> {
        return this.db
            .prepare(
                `SELECT seq, phase, message, bookmark_id, created_at
         FROM organize_task_event WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
            )
            .all(taskId, after, Math.min(500, Math.max(1, limit))) as Array<{
            seq: number
            phase: string
            message: string
            bookmark_id: string | null
            created_at: string
        }>
    },

    countOrganizeTaskEvents(this: Store, taskId: string): number {
        return (this.db.prepare('SELECT COUNT(*) AS n FROM organize_task_event WHERE task_id = ?').get(taskId) as { n: number })
            .n
    },
}
