/**
 * D156 分类池膨胀治理：目录合并建议、同义体检批次、合并事务与使用频次分。
 *
 * 边界（设计文档 §1/§2.0）：
 *  - 合并**永不自动执行**——本模块只提供「建议读写 + 用户显式调用的合并事务」；
 *  - 判定只认名称归一相等（judgeFolderSynonym，确定性）；语义分只进 evidence 供人看；
 *  - 合并写 organize_version（可撤销），from 子树相对结构保留在 to 侧（同名子目录复用）。
 */
import { normalizeFolderName } from '@mf/shared'
import { newId, now } from '../connection'
import type { Store } from '../store'
import type { FolderMergeSuggestionRow, FolderRow } from './rows'

/** 体检候选：有书签、非系统盒、未检过（或已有建议待刷新）的目录（书签数在前端过滤重检） */
export interface SynonymPatrolCandidate {
    id: string
    name: string
    parent_id: string | null
    bookmark_count: number
    synonym_checked_at: string | null
    /** 上次体检时的书签数（PATROL_RECHECK_DELTA 判断 ±50% 变化） */
    checked_count: number | null
}

/** 两侧目录的可比较信号（patrol 组装后交 shared scoreFolderSynonym） */
export interface FolderSynonymSide {
    id: string
    name: string
    hosts: string[]
    bookmarkCount: number
    sampleTitles: string[]
}

/** 合并事务回执（route 层转成结构化 error/hint） */
export interface FolderMergeResult {
    movedBookmarks: number
    removedFolders: number
    versionId: string
    mergedFolderIds: string[]
}

export const foldersSynonymMethods = {
    // ---------- D156 使用频次分（只用于候选排序，不碰任何置信阈值） ----------

    /**
     * 目录使用频次分：子树内 bookmark_click 点击次数（时间半衰，D132 数据源）
     * + 近 30 天 classification_signal 的接受权重（D129 已记录用户直接动作与接受的方案）。
     * 一次查询聚合（D135：防 N+1）；返回 Map<folderId, score>（含父目录的子树聚合由调用方按需累加——
     * 这里返回**直接**分，调用方用 folderSubtree 结构自行汇总，语义更透明）。
     */
    folderUsageScores(this: Store, halfLifeDays = 30): Map<string, number> {
        const out = new Map<string, number>()
        const halfLifeMs = halfLifeDays * 86400_000
        const ref = Date.now()
        // 点击：bookmark_click.last_at 与 clicks 聚到所属目录，按 last_at 做指数衰减
        const clickRows = this.db
            .prepare(
                `SELECT b.folder_id AS folder_id, c.clicks AS clicks, c.last_at AS last_at
         FROM bookmark_click c JOIN bookmarks b ON b.id = c.bookmark_id
         WHERE b.archived_into IS NULL AND b.materialized_at IS NULL AND b.is_private = 0`,
            )
            .all() as Array<{ folder_id: string; clicks: number; last_at: string | null }>
        for (const r of clickRows) {
            const at = r.last_at ? Date.parse(r.last_at) : NaN
            const decay = Number.isFinite(at) ? Math.pow(0.5, (ref - at) / halfLifeMs) : 0
            out.set(r.folder_id, (out.get(r.folder_id) ?? 0) + r.clicks * decay)
        }
        // 接受的整理信号：D129 classification_signal（to_folder_id + weight），近 30 天、未撤销
        // 表可能不存在（旧库未迁移到 v28）——退化为零，绝不因缺表失败（D62 失败可观测但不阻断）
        try {
            const signalRows = this.db
                .prepare(
                    `SELECT to_folder_id AS folder_id, SUM(weight) AS w FROM classification_signal
           WHERE reverted_at IS NULL AND to_folder_id IS NOT NULL
             AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days')
           GROUP BY to_folder_id`,
                )
                .all() as Array<{ folder_id: string; w: number }>
            for (const r of signalRows) out.set(r.folder_id, (out.get(r.folder_id) ?? 0) + r.w)
        } catch {
            /* 旧库无该表：频次分仅由点击构成 */
        }
        return out
    },

    // ---------- D156 同义体检（patrol 数据面） ----------

    /**
     * 体检候选批次：有效书签数 ≥ minBookmarks、非系统盒、且（未检过 / 假设 dirty）。
     * D156：浏览器收藏夹栏直建、管理台手动建、导入建一律走同一 funnel——来源无关。
     */
    synonymPatrolCandidates(this: Store, minBookmarks: number, limit: number): SynonymPatrolCandidate[] {
        return this.db
            .prepare(
                `SELECT f.id, f.name, f.parent_id, f.synonym_checked_at,
                (SELECT COUNT(*) FROM bookmarks b WHERE b.folder_id = f.id
                   AND b.archived_into IS NULL AND b.materialized_at IS NULL AND b.status != 'archived'
                   AND b.is_private = 0) AS bookmark_count,
                f.synonym_checked_count AS checked_count
         FROM folders f
         WHERE f.is_system_inbox != 1
         ORDER BY (f.synonym_checked_at IS NULL) DESC, f.synonym_checked_at ASC, f.name
         LIMIT ?`,
            )
            .all(limit) as unknown as SynonymPatrolCandidate[]
    },

    /**
     * 目录信号快照：主机名集合（去重）+ 有效书签数 + 样本标题（证据展示用）。
     * 主机名从 url_canonical 解析，排除私密与隐私域由调用方（patrol）负责——这里只出原始集合。
     */
    folderSynonymSide(this: Store, folderId: string, sampleLimit = 3): FolderSynonymSide | undefined {
        const folder = this.getFolder(folderId)
        if (!folder) return undefined
        const rows = this.db
            .prepare(
                `SELECT url_canonical, title FROM bookmarks
         WHERE folder_id = ? AND archived_into IS NULL AND materialized_at IS NULL
           AND status != 'archived' AND is_private = 0
         ORDER BY pinned DESC, added_at DESC`,
            )
            .all(folderId) as Array<{ url_canonical: string; title: string }>
        const hosts = new Set<string>()
        for (const r of rows) {
            try {
                hosts.add(new URL(r.url_canonical).hostname.replace(/^www\./, ''))
            } catch {
                /* 非 http(s) 或坏 URL：不参与主机维度 */
            }
        }
        return {
            id: folder.id,
            name: folder.name,
            hosts: [...hosts],
            bookmarkCount: rows.length,
            sampleTitles: rows.slice(0, sampleLimit).map(r => r.title).filter(Boolean),
        }
    },

    /** 标记目录已体检（幂等键 + 检时书签数，供 PATROL_RECHECK_DELTA 判断是否需重检） */
    markSynonymChecked(this: Store, folderIds: string[]): void {
        const stmt = this.db.prepare(
            `UPDATE folders SET synonym_checked_at = ?,
              synonym_checked_count = (SELECT COUNT(*) FROM bookmarks b WHERE b.folder_id = folders.id
                AND b.archived_into IS NULL AND b.materialized_at IS NULL AND b.status != 'archived'
                AND b.is_private = 0)
             WHERE id = ?`,
        )
        const ts = now()
        for (const id of new Set(folderIds)) stmt.run(ts, id)
    },

    /**
     * 候选对：同父兄弟 / 双方均顶级（同层口径——跨层级不比较，语义动机不同）。
     * 返回需要撤掉的旧 open 建议 id 由 upsert 内部处理。
     */
    listSynonymPairs(this: Store, candidateIds: string[]): Array<{ a: FolderRow; b: FolderRow }> {
        if (candidateIds.length < 2) return []
        const folders = this.listFolders().filter(f => candidateIds.includes(f.id))
        const byParent = new Map<string | null, FolderRow[]>()
        for (const f of folders) {
            const key = f.parent_id ?? null
            const arr = byParent.get(key) ?? []
            arr.push(f)
            byParent.set(key, arr)
        }
        const pairs: Array<{ a: FolderRow; b: FolderRow }> = []
        for (const group of byParent.values()) {
            for (let i = 0; i < group.length; i++) {
                for (let j = i + 1; j < group.length; j++) {
                    pairs.push({ a: group[i]!, b: group[j]! })
                }
            }
        }
        return pairs
    },

    /**
     * 写建议：from/to 归一为有序对（名称排序，防双向重复行）；
     * 同一对已 dismissed 则不复活；已 open 则刷新分数与证据。
     */
    upsertFolderMergeSuggestion(this: Store, input: {
        a: { id: string; name: string }
        b: { id: string; name: string }
        score: number
        method: string
        evidence: unknown
    }): void {
        // 归一：字典序小者为 from（「被合并方」的默认方向另由 usage 决定，这里只保证 pair 唯一）
        const [from, to] =
            normalizeFolderName(input.a.name) <= normalizeFolderName(input.b.name)
                ? [input.a, input.b]
                : [input.b, input.a]
        const existing = this.db
            .prepare(
                `SELECT id, status FROM folder_merge_suggestion
         WHERE from_folder_id = ? AND to_folder_id = ? AND status IN ('open','dismissed')`,
            )
            .get(from.id, to.id) as { id: string; status: string } | undefined
        if (existing) {
            if (existing.status === 'dismissed') return // 用户已忽略：不复活
            this.db
                .prepare(
                    `UPDATE folder_merge_suggestion SET score = ?, method = ?, evidence = ?, updated_at = ? WHERE id = ?`,
                )
                .run(input.score, input.method, JSON.stringify(input.evidence), now(), existing.id)
            return
        }
        this.db
            .prepare(
                `INSERT INTO folder_merge_suggestion
           (id, from_folder_id, to_folder_id, method, score, status, evidence, created_at, updated_at)
         VALUES (?,?,?,?,?,'open',?,?,?)`,
            )
            .run(newId(), from.id, to.id, input.method, input.score, JSON.stringify(input.evidence), now(), now())
    },

    /** 建议清单：open 优先，分数降序；两侧目录名/条数齐备（JOIN 取当前名，改名后展示即最新） */
    listFolderMergeSuggestions(this: Store): Array<
        FolderMergeSuggestionRow & { from_name: string; to_name: string; aCount: number; bCount: number }
    > {
        const rows = this.db
            .prepare(
                `SELECT s.*, ff.name AS from_name, tf.name AS to_name,
                (SELECT COUNT(*) FROM bookmarks b WHERE b.folder_id = s.from_folder_id
                   AND b.archived_into IS NULL AND b.materialized_at IS NULL AND b.status != 'archived') AS aCount,
                (SELECT COUNT(*) FROM bookmarks b WHERE b.folder_id = s.to_folder_id
                   AND b.archived_into IS NULL AND b.materialized_at IS NULL AND b.status != 'archived') AS bCount
         FROM folder_merge_suggestion s
         JOIN folders ff ON ff.id = s.from_folder_id
         JOIN folders tf ON tf.id = s.to_folder_id
         WHERE s.status = 'open'
         ORDER BY s.score DESC, s.created_at ASC`,
            )
            .all() as unknown as Array<
            FolderMergeSuggestionRow & { from_name: string; to_name: string; aCount: number; bCount: number }
        >
        return rows
    },

    /** 忽略建议（不复活） */
    dismissFolderMergeSuggestion(this: Store, id: string): boolean {
        const row = this.db.prepare('SELECT status FROM folder_merge_suggestion WHERE id = ?').get(id) as
            | { status: string }
            | undefined
        if (!row || row.status !== 'open') return false
        this.db
            .prepare(`UPDATE folder_merge_suggestion SET status = 'dismissed', updated_at = ? WHERE id = ?`)
            .run(now(), id)
        return true
    },

    /** 目录被删除/合并后，把引用它的 open 建议置 stale（不展示） */
    staleSynonymSuggestionsFor(this: Store, folderIds: string[]): void {
        const stmt = this.db.prepare(
            `UPDATE folder_merge_suggestion SET status = 'stale', updated_at = ?
       WHERE status = 'open' AND (from_folder_id = ? OR to_folder_id = ?)`,
        )
        const ts = now()
        for (const id of new Set(folderIds)) stmt.run(ts, id, id)
    },

    /** 全部 open 建议涉及的目录对（patrol 用于判断已检目录是否仍需重算） */
    openSynonymFolderIds(this: Store): string[] {
        const rows = this.db
            .prepare(`SELECT from_folder_id AS id FROM folder_merge_suggestion WHERE status = 'open'
         UNION SELECT to_folder_id FROM folder_merge_suggestion WHERE status = 'open'`)
            .all() as Array<{ id: string }>
        return rows.map(r => r.id)
    },

    /**
     * 合并事务（D156，原子）：from 子树书签 → to（相对路径保留，同名子目录 find-or-create 复用），
     * 然后子树删除；**同一事务内写 organize_version**（撤销=逆放 move + 复活目录，复用既有 rollback 内核）。
     *
     * actions 顺序 = [move…, pruneFolder…]——rollback 逆序遍历（数组末尾先处理），
     * 所以撤销时先 recreateFolder 复活目录树（父优先快照），再逆放 move 把书签移回。
     * 合并永不自动执行：本方法只被用户显式「合并」调用。
     */
    mergeFoldersAtomic(
        this: Store,
        fromId: string,
        toId: string,
        label: string,
        opts: { taskId?: string | null; taskBatch?: number | null } = {},
    ): { movedBookmarks: number; removedFolders: number; versionId: string } {
        const from = this.getFolder(fromId)
        const to = this.getFolder(toId)
        if (!from || !to) throw new Error('merge_folder_not_found')
        if (from.is_system_inbox === 1 || to.is_system_inbox === 1) throw new Error('merge_system_folder')
        if (fromId === toId) throw new Error('merge_same_folder')
        const db = this.db
        let movedBookmarks = 0
        db.exec('SAVEPOINT mf_merge_folders')
        try {
            // ① 快照 from 子树（父优先）——撤销时 recreateFolder 按此复活
            const tree = this.folderSubtreeIds(fromId)
                .map(id => this.getFolder(id))
                .filter((f): f is FolderRow => Boolean(f))
            const depthOf = (f: FolderRow): number => {
                let d = 0
                let cur: FolderRow | undefined = f
                const seen = new Set<string>()
                while (cur?.parent_id && !seen.has(cur.id)) {
                    seen.add(cur.id)
                    cur = this.getFolder(cur.parent_id)
                    d++
                }
                return d
            }
            tree.sort((a, b) => depthOf(a) - depthOf(b))
            // ② 书签移动：from 子树相对路径在 to 侧 find-or-create
            const created: Array<{ type: 'createFolder'; folderId: string; createdParentId: string; createdRoot: string }> = []
            const moves: Array<{ type: 'move'; bookmarkId: string; fromFolderId: string; toFolderId: string; revisionAfter: number }> = []
            const pathOf = (folderId: string): FolderRow[] => {
                const chain: FolderRow[] = []
                let cur: FolderRow | undefined = this.getFolder(folderId)
                const seen = new Set<string>()
                while (cur && !seen.has(cur.id)) {
                    seen.add(cur.id)
                    chain.unshift(cur)
                    cur = cur.parent_id ? this.getFolder(cur.parent_id) : undefined
                }
                return chain
            }
            const root = to.root === 'other' ? 'other' : 'bar'
            for (const folderId of tree.map(f => f.id)) {
                const chain = pathOf(folderId)
                const idx = chain.findIndex(f => f.id === fromId)
                const relNames = chain.slice(idx + 1).map(f => f.name)
                let targetId = toId
                for (const name of relNames) {
                    const existing = this.findFolderUnder(name, targetId, root)
                    const parent = targetId
                    targetId = existing?.id ?? this.createFolder(name, parent, 'user', false, root).id
                    if (!existing) created.push({ type: 'createFolder', folderId: targetId, createdParentId: parent, createdRoot: root })
                }
                const bms = db.prepare('SELECT id, folder_id, content_revision FROM bookmarks WHERE folder_id = ?').all(folderId) as Array<{
                    id: string
                    folder_id: string
                    content_revision: number
                }>
                for (const b of bms) {
                    this.moveBookmark(b.id, targetId)
                    moves.push({
                        type: 'move',
                        bookmarkId: b.id,
                        // 撤销目标 = 原目录（moveBookmark 之后取当前值作 revisionAfter，守卫用户改过的情况）
                        fromFolderId: b.folder_id,
                        toFolderId: targetId,
                        revisionAfter: this.getBookmark(b.id)?.content_revision ?? b.content_revision,
                    })
                    movedBookmarks++
                }
            }
            // ③ 子树删除（子优先；bookmarks 已全部移走）
            const acc = { folders: 0, bookmarks: 0 }
            this.deleteFolderTreeInner(fromId, {}, acc)
            this.staleSynonymSuggestionsFor([fromId, toId])
            // ④ 版本：actions = [move…, pruneFolder…]（逆序执行 → 先复活目录、再移回书签）
            const actions: unknown[] = [
                ...created,
                ...moves,
                ...tree.reverse().map(f => ({ type: 'pruneFolder', folder: { id: f.id, name: f.name, parent_id: f.parent_id, root: f.root, sort: f.sort, source: f.source } })),
            ]
            const versionId = this.saveVersion(null, actions, {
                kind: 'apply',
                label,
                taskId: opts.taskId ?? null,
                taskBatch: opts.taskBatch ?? null,
            })
            db.exec('RELEASE mf_merge_folders')
            return { movedBookmarks, removedFolders: acc.folders, versionId }
        } catch (err) {
            db.exec('ROLLBACK TO mf_merge_folders')
            db.exec('RELEASE mf_merge_folders')
            throw err
        }
    },
}
