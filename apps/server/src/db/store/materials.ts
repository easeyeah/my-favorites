import { INBOX_FOLDER_TITLE, isPrivacyDomain, isSiteHomepageUrl, likeContainsPattern, LIKE_ESCAPE_CHAR } from '@mf/shared'
import { newId, now } from '../connection'
import { type BookmarkRow, type MaterialConversionCandidate, type MaterialFilter } from './rows'
import type { Store } from '../store'

export const materialsMethods = {
    /** 新收纳盒入口登记；已恢复/已取消的条目不会被自动重新转换。 */
    registerMaterialCandidate(this: Store, bookmarkId: string, newEntry = false): void {
        const bm = this.getBookmark(bookmarkId)
        if (
            !bm ||
            bm.materialized_at ||
            (bm.materialized_generation ?? 0) > 0 ||
            this.getFolder(bm.folder_id)?.is_system_inbox !== 1
        )
            return
        const previous = this.getMaterialCandidate(bookmarkId)
        if (previous && !newEntry) return
        this.db
            .prepare(
                `INSERT INTO material_conversion_candidate
       (bookmark_id, entry_id, url_raw, content_revision, privacy_revision, updated_at)
       VALUES (?,?,?,?,?,?) ON CONFLICT(bookmark_id) DO UPDATE SET
       entry_id=excluded.entry_id, url_raw=excluded.url_raw, content_revision=excluded.content_revision,
       privacy_revision=excluded.privacy_revision, state='pending', authorized_text=NULL,
       evidence_kind=NULL, attempts=0, fail_reason=NULL, next_attempt_at=NULL, updated_at=excluded.updated_at`,
            )
            .run(bookmarkId, newId(), bm.url_raw, bm.content_revision ?? 1, this.privacyRevision(), now())
    },

    getMaterialCandidate(this: Store, bookmarkId: string): MaterialConversionCandidate | undefined {
        return this.db.prepare('SELECT * FROM material_conversion_candidate WHERE bookmark_id = ?').get(bookmarkId) as
            MaterialConversionCandidate | undefined
    },

    materialCandidateMatches(this: Store, cand: MaterialConversionCandidate): boolean {
        const bm = this.getBookmark(cand.bookmark_id)
        const current = this.getMaterialCandidate(cand.bookmark_id)
        return Boolean(
            bm &&
            current &&
            current.entry_id === cand.entry_id &&
            ['pending', 'retry', 'ready'].includes(current.state) &&
            !bm.materialized_at &&
            !bm.archived_into &&
            bm.status !== 'archived' &&
            bm.is_private !== 1 &&
            bm.url_raw === cand.url_raw &&
            (bm.content_revision ?? 1) === cand.content_revision &&
            this.privacyRevision() === cand.privacy_revision &&
            !isPrivacyDomain(bm.url_raw, { patterns: this.privacyPatterns() }),
        )
    },

    /** 仅自动归位/捕获元数据更新可重绑修订；用户移动/撤销通过 clearInboxState 永久取消资格。 */
    rebaseMaterialCandidate(this: Store, bookmarkId: string, previousRevision: number): void {
        const bm = this.getBookmark(bookmarkId)
        if (!bm) return
        this.db
            .prepare(
                `UPDATE material_conversion_candidate SET content_revision = ?, updated_at = ?
      WHERE bookmark_id = ? AND content_revision = ? AND state IN ('pending','retry') AND url_raw = ?`,
            )
            .run(bm.content_revision ?? 1, now(), bookmarkId, previousRevision, bm.url_raw)
    },

    authorizeMaterialCandidateText(this: Store, bookmarkId: string, text: string): void {
        const cand = this.getMaterialCandidate(bookmarkId)
        if (!cand || !this.materialCandidateMatches(cand)) return
        this.db
            .prepare(
                'UPDATE material_conversion_candidate SET authorized_text = ?, updated_at = ? WHERE bookmark_id = ?',
            )
            .run(text.slice(0, 20_000), now(), bookmarkId)
    },

    setMaterialCandidateState(this: Store, bookmarkId: string, state: string, reason: string | null = null, kind?: string): void {
        const retryAt = state === 'retry' ? new Date(Date.now() + 60_000).toISOString() : null
        this.db
            .prepare(
                `UPDATE material_conversion_candidate SET state = ?, fail_reason = ?, evidence_kind = ?,
      authorized_text = CASE WHEN ? IN ('done','cancelled') THEN NULL ELSE authorized_text END,
      next_attempt_at = ?, attempts = attempts + CASE WHEN ? = 'retry' THEN 1 ELSE 0 END, updated_at = ?
      WHERE bookmark_id = ?`,
            )
            .run(state, reason, kind ?? null, state, retryAt, state, now(), bookmarkId)
    },

    pendingMaterialCandidates(this: Store, limit = 10): MaterialConversionCandidate[] {
        return this.db
            .prepare(
                `SELECT * FROM material_conversion_candidate
      WHERE state IN ('pending','retry','ready') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
      ORDER BY updated_at, bookmark_id LIMIT ?`,
            )
            .all(now(), limit) as unknown as MaterialConversionCandidate[]
    },

    /** 短事务内：当前轮成功证据 + URL/实体/策略 CAS；隐藏行归唯一系统盒，避免普通目录树删级联毁资料。 */
    convertToMaterial(this: Store, 
        bookmarkId: string,
        undo?: { revision: number; generation: number; versionId: string },
    ): { folderId: string; anchored: boolean } | false {
        const bm = this.getBookmark(bookmarkId)
        if (
            !bm ||
            bm.archived_into ||
            bm.status === 'archived' ||
            bm.materialized_at ||
            bm.is_private === 1 ||
            isPrivacyDomain(bm.url_raw, { patterns: this.privacyPatterns() })
        )
            return false
        if (undo) {
            if (
                bm.content_revision !== undo.revision ||
                bm.materialized_generation !== undo.generation ||
                bm.materialized_version_id !== undo.versionId
            )
                return false
        } else {
            const cand = this.getMaterialCandidate(bookmarkId)
            if (
                !cand ||
                cand.state !== 'ready' ||
                !cand.evidence_kind ||
                !this.materialCandidateMatches(cand) ||
                (bm.materialized_generation ?? 0) > 0
            )
                return false
        }
        if (!this.getActiveMaterialByBookmark(bookmarkId)) return false
        // D101：转资料后书签处理策略——remove（默认）隐藏书签入锚点；keep 保留在原目录（双份并存）
        let anchored = false
        if (this.getMaterialBookmarkPolicy() === 'remove') {
            if (!this.anchorConvertedBookmark(bookmarkId)) return false
            anchored = true
        }
        this.setMaterialCandidateState(bookmarkId, 'done')
        return { folderId: bm.folder_id, anchored }
    },

    /**
     * D101：转资料后的书签隐藏（软移出）共享实现——此前只有收纳盒候选/整理任务两条路径各自内联，
     * 显式转资料/目录扫描/捕获物化的书签留在原地（不一致）。隐藏行归唯一系统盒（避免普通目录树
     * 删级联毁资料）；recordChange materialize 驱动浏览器收藏夹节点移除；收纳盒去向可见（D54）。
     * 调用方须已确认 active material 存在；与隐藏态互斥（materialized_at 未置位才执行）。
     */
    anchorConvertedBookmark(this: Store, bookmarkId: string): { folderId: string } | false {
        const bm = this.getBookmark(bookmarkId)
        if (
            !bm ||
            bm.archived_into ||
            bm.status === 'archived' ||
            bm.materialized_at ||
            bm.is_private === 1 ||
            isPrivacyDomain(bm.url_raw, { patterns: this.privacyPatterns() })
        )
            return false
        if (!this.getActiveMaterialByBookmark(bookmarkId)) return false
        const inbox = this.inboxFolder() ?? this.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        this.db
            .prepare(
                `UPDATE bookmarks SET materialized_at = ?, materialized_from_folder_id = folder_id,
      folder_id = ?, content_revision = content_revision + 1,
      materialized_generation = materialized_generation + 1, materialized_version_id = NULL WHERE id = ?`,
            )
            .run(now(), inbox.id, bookmarkId)
        this.upsertInboxState(bookmarkId, 'placed', null, '资料库', 0)
        this.recordChange('bookmark', bookmarkId, 'materialize', this.getBookmark(bookmarkId)!)
        return { folderId: bm.folder_id }
    },

    /** D101：转资料后书签处理策略（remove=默认，软移出隐藏；keep=保留在原目录，双份并存） */
    getMaterialBookmarkPolicy(this: Store): 'remove' | 'keep' {
        const v = this.getPref('material_bookmark_policy')
        return v === 'keep' ? 'keep' : 'remove'
    },

    /** 恢复仍保留资料；原普通目录不在则落「未整理」。恢复/撤销都取消自动转换资格。 */
    restoreMaterialBookmark(this: Store, 
        bookmarkId: string,
        expected?: { revision: number; generation: number; versionId: string },
    ): BookmarkRow | undefined {
        const bm = this.getBookmark(bookmarkId)
        if (!bm?.materialized_at) return undefined
        if (
            expected &&
            (bm.content_revision !== expected.revision ||
                bm.materialized_generation !== expected.generation ||
                bm.materialized_version_id !== expected.versionId)
        )
            return undefined
        const original = bm.materialized_from_folder_id ? this.getFolder(bm.materialized_from_folder_id) : undefined
        const target = original && !original.is_system_inbox ? original : this.ensurePath(['未整理'])
        this.db
            .prepare(
                `UPDATE bookmarks SET materialized_at = NULL, folder_id = ?,
      content_revision = content_revision + 1, materialized_version_id = NULL WHERE id = ?`,
            )
            .run(target.id, bookmarkId)
        this.setMaterialCandidateState(bookmarkId, 'cancelled', 'restored_by_user')
        this.setInboxConvertVersion(bookmarkId, null)
        this.markClassificationReviewed(bookmarkId)
        const after = this.getBookmark(bookmarkId)!
        this.recordChange('bookmark', bookmarkId, 'upsert', after)
        return after
    },

    setMaterialVersion(this: Store, bookmarkId: string, versionId: string): void {
        this.db.prepare('UPDATE bookmarks SET materialized_version_id = ? WHERE id = ?').run(versionId, bookmarkId)
        if (this.getBookmark(bookmarkId)?.materialized_at) this.setInboxConvertVersion(bookmarkId, versionId)
    },

    /**
     * D92 显式整理任务转资料：资格来自用户圈定的目录任务（不伪造收纳盒候选，也不借 undo 参数绕过）。
     * 调用方必须在同一短事务内已完成本轮内容证据校验；本方法内再查实体生命周期、隐私与资料状态。
     * 资料 + 分类 + 软移出必须同事务成立——任何一步不满足即返回 error，不留半转换。
     * 版本归属由调用方保存任务版本后经 setMaterialVersion 回填。
     */
    convertToMaterialFromTask(this: Store, 
        bookmarkId: string,
        input: { type: string; signals?: string[]; meta?: Record<string, unknown>; category: string[] },
    ):
        | {
              materialId: string
              materialCreated: boolean
              categoryBefore: string | null
              categorySourceBefore: string | null
              categoryRevisionAfter: number
              fromFolderId: string
          }
        | { error: 'bookmark_unavailable' | 'material_dismissed' | 'category_invalid' | 'home_entry' } {
        const bm = this.getBookmark(bookmarkId)
        if (
            !bm ||
            bm.archived_into ||
            bm.status === 'archived' ||
            bm.materialized_at ||
            bm.is_private === 1 ||
            isPrivacyDomain(bm.url_raw, { patterns: this.privacyPatterns() })
        ) {
            return { error: 'bookmark_unavailable' }
        }
        if (input.type === 'article' && isSiteHomepageUrl(bm.url_canonical || bm.url_raw)) {
            return { error: 'home_entry' }
        }
        const cleanCategory = input.category.map(s => s.trim()).filter(Boolean)
        if (
            cleanCategory.length === 0 ||
            cleanCategory.length > 2 ||
            cleanCategory.some(s => s.length > 20 || s.includes('/'))
        ) {
            return { error: 'category_invalid' }
        }
        const existing = this.db
            .prepare('SELECT id, status, category, category_source FROM material WHERE bookmark_id = ?')
            .get(bookmarkId) as
            { id: string; status: string; category: string | null; category_source: string | null } | undefined
        // 此前已移出资料库是用户的决定：不隐式复活，也不隐藏对应书签
        if (existing && existing.status !== 'active') return { error: 'material_dismissed' }
        const materialId =
            existing?.id ??
            this.upsertMaterial({ bookmarkId, type: input.type, signals: input.signals, meta: input.meta }).id
        if (!this.setMaterialCategory(materialId, cleanCategory, { source: 'organize_task' })) {
            return { error: 'category_invalid' }
        }
        // D101：策略闸——keep 时书签保留在原目录（不隐藏、不驱动浏览器侧变更）
        if (this.getMaterialBookmarkPolicy() === 'remove') {
            const inbox = this.inboxFolder() ?? this.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
            this.db
                .prepare(
                    `UPDATE bookmarks SET materialized_at = ?, materialized_from_folder_id = folder_id,
        folder_id = ?, content_revision = content_revision + 1,
        materialized_generation = materialized_generation + 1, materialized_version_id = NULL WHERE id = ?`,
                )
                .run(now(), inbox.id, bookmarkId)
            // 显式整理即用户意图：退出旧收纳盒自动归位/自检/转换候选资格
            this.clearInboxState(bookmarkId)
            this.recordChange('bookmark', bookmarkId, 'materialize', this.getBookmark(bookmarkId)!)
        } else {
            this.clearInboxState(bookmarkId)
        }
        return {
            materialId,
            materialCreated: !existing,
            categoryBefore: existing?.category ?? null,
            categorySourceBefore: existing?.category_source ?? null,
            categoryRevisionAfter: this.getMaterialCategoryState(materialId)!.category_revision,
            fromFolderId: bm.folder_id,
        }
    },

    // ---------- material（资料库，D61：正文/摘要引用 content_cache 不复制，封面文件在 DATA_DIR/materials/） ----------
    upsertMaterial(this: Store, input: { bookmarkId: string; type: string; signals?: string[]; meta?: Record<string, unknown> }): {
        id: string
        created: boolean
    } {
        const bm = this.getBookmark(input.bookmarkId)
        // 写库汇聚点：文章类资料不得把网站首页入库。视频/图片仍按 URL 形态处理。
        if (input.type === 'article' && bm && isSiteHomepageUrl(bm.url_canonical || bm.url_raw)) {
            throw new Error('home_entry')
        }
        const existing = this.db.prepare('SELECT id FROM material WHERE bookmark_id = ?').get(input.bookmarkId) as
            { id: string } | undefined
        if (existing) {
            // 已在库：刷新类型与信号（封面字段与创建时间保留；status 不动——dismissed 是用户的移出决定，防"复活"）
            this.db
                .prepare('UPDATE material SET type = ?, signals = ?, meta = ?, updated_at = ? WHERE id = ?')
                .run(
                    input.type,
                    JSON.stringify(input.signals ?? []),
                    JSON.stringify(input.meta ?? {}),
                    now(),
                    existing.id,
                )
            return { id: existing.id, created: false }
        }
        const id = newId()
        this.db
            .prepare(
                'INSERT INTO material (id, bookmark_id, type, status, meta, signals, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run(
                id,
                input.bookmarkId,
                input.type,
                'active',
                JSON.stringify(input.meta ?? {}),
                JSON.stringify(input.signals ?? []),
                now(),
                now(),
            )
        return { id, created: true }
    },

    /**
     * 资料库列表（JOIN 书签与内容缓存：标题/URL/目录/图标实时取自主数据，
     * 摘要取 L1，正文只取长度——全文走 /materials/:id 详情，列表不拖 20KB 正文）。
     * 默认排除私密书签（与 search/listBookmarks 同边界）；软归档书签的条目一并隐藏。
     */
    materialWhere(this: Store, filter: MaterialFilter): { conds: string[]; args: (string | number)[] } {
        const conds: string[] = ["m.status = 'active'", 'b.archived_into IS NULL']
        const args: (string | number)[] = []
        if (!filter.includePrivate) conds.push('b.is_private = 0')
        if (filter.uncategorized) {
            conds.push('m.category IS NULL')
        } else if (filter.category) {
            // 资料自有分类（D65）：点一级节点 = 其子树（前缀匹配），点二级 = 精确
            conds.push('(m.category = ? OR m.category LIKE ?)')
            args.push(filter.category, `${filter.category}/%`)
        }
        if (filter.type) {
            conds.push('m.type = ?')
            args.push(filter.type)
        }
        if (filter.folderId) {
            // 支持逗号分隔多目录（书签库联动场景保留；资料库自有分类走 category）
            const ids = filter.folderId
                .split(',')
                .map(s => s.trim())
                .filter(Boolean)
                .slice(0, 200)
            if (ids.length === 1) {
                conds.push('b.folder_id = ?')
                args.push(ids[0]!)
            } else if (ids.length > 1) {
                conds.push(`b.folder_id IN (${ids.map(() => '?').join(',')})`)
                args.push(...ids)
            }
        }
        if (filter.tag) {
            // 标签筛选：l1_tags 是 JSON 数组文本，以引号定界精确匹配数组元素（防子串误命中）
            const safe = filter.tag.replace(/["\\%]/g, '')
            if (safe) {
                conds.push("IFNULL(cc.l1_tags,'[]') LIKE ?")
                args.push(`%"${safe}"%`)
            }
        }
        if (filter.q) {
            const like = likeContainsPattern(filter.q)
            if (like) {
                const esc = LIKE_ESCAPE_CHAR
                conds.push(
                    "(b.title LIKE ? ESCAPE ? OR b.url_canonical LIKE ? ESCAPE ? OR IFNULL(cc.l1_summary,'') LIKE ? ESCAPE ? OR IFNULL(cc.l2_text,'') LIKE ? ESCAPE ? OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(cc.l1_tags) THEN cc.l1_tags ELSE '[]' END) tag WHERE tag.type = 'text' AND tag.value LIKE ? ESCAPE ?))",
                )
                args.push(like, esc, like, esc, like, esc, like, esc, like, esc)
            }
        }
        return { conds, args }
    },

    countFilteredMaterials(this: Store, filter: MaterialFilter): number {
        const { conds, args } = this.materialWhere(filter)
        return (
            this.db
                .prepare(
                    `SELECT COUNT(*) AS total FROM material m
      JOIN bookmarks b ON b.id = m.bookmark_id LEFT JOIN content_cache cc ON cc.bookmark_id = b.id
      WHERE ${conds.join(' AND ')}`,
                )
                .get(...args) as { total: number }
        ).total
    },

    listMaterials(this: Store, filter: MaterialFilter): Array<Record<string, unknown>> {
        const { conds, args } = this.materialWhere(filter)
        const limit = filter.limit ?? 10
        const offset = filter.offset ?? 0
        const sql = [
            'SELECT m.id, m.bookmark_id, m.type, m.category, m.cover_url, m.cover_mime, m.cover_size, m.meta, m.signals, m.created_at, m.updated_at,',
            "  b.title, b.url_canonical, b.url_raw, b.favicon_url, b.folder_id, b.added_at, IFNULL(b.materialized_at,'') <> '' AS materialized,",
            "  cc.l1_summary, cc.l1_tags, LENGTH(IFNULL(cc.l2_text,'')) AS l2_len,",
            '  (SELECT COUNT(*) FROM snapshot s WHERE s.bookmark_id = b.id) AS snapshot_count,',
            '  (SELECT name FROM folders f WHERE f.id = b.folder_id) AS folder_name',
            'FROM material m',
            'JOIN bookmarks b ON b.id = m.bookmark_id',
            'LEFT JOIN content_cache cc ON cc.bookmark_id = b.id',
            `WHERE ${conds.join(' AND ')}`,
            'ORDER BY m.created_at DESC, m.id DESC',
            `LIMIT ${limit} OFFSET ${offset}`,
        ].join(' ')
        const rows = this.db.prepare(sql).all(...args) as Array<Record<string, unknown>>
        for (const r of rows) {
            r.signals = JSON.parse((r.signals as string) ?? '[]')
            r.meta = JSON.parse((r.meta as string) ?? '{}')
            r.l1_tags = JSON.parse((r.l1_tags as string) ?? '[]')
            r.has_cover = r.cover_mime != null && (r.cover_size as number) > 0
            r.materialized = Number(r.materialized) === 1 ? 1 : 0
        }
        return rows
    },

    /**
     * 知识库导出批量取数（D158）：筛选与列表共用 materialWhere 单点；排序按分类分组
     * （zip 目录与 index 清单一致）。调用方分批拉取流式消费，本方法不做窗口上限
     * （D104：说不出的窗口就是 UX 缺陷）。
     */
    listMaterialsForExport(this: Store, filter: MaterialFilter, limit: number, offset: number): Array<Record<string, unknown>> {
        const { conds, args } = this.materialWhere(filter)
        const rows = this.db
            .prepare(
                [
                    'SELECT m.id, m.bookmark_id, m.type, m.category, m.created_at,',
                    'b.title, b.url_canonical, b.url_raw,',
                    'cc.l1_summary, cc.l1_tags, cc.l2_text, cc.l2_clean_text,',
                    '(SELECT COUNT(*) FROM snapshot s WHERE s.bookmark_id = b.id) AS snapshot_count',
                    'FROM material m',
                    'JOIN bookmarks b ON b.id = m.bookmark_id',
                    'LEFT JOIN content_cache cc ON cc.bookmark_id = b.id',
                    `WHERE ${conds.join(' AND ')}`,
                    'ORDER BY (m.category IS NULL), m.category, b.title, m.id',
                    `LIMIT ${limit} OFFSET ${offset}`,
                ].join(' '),
            )
            .all(...args) as Array<Record<string, unknown>>
        for (const r of rows) r.l1_tags = JSON.parse((r.l1_tags as string) ?? '[]')
        return rows
    },

    /** D162 正文提纯落库：写 content_cache.l2_clean_text（查看/导出渲染优先取提纯版） */
    setContentCleanText(this: Store, bookmarkId: string, text: string): void {
        this.db
            .prepare('UPDATE content_cache SET l2_clean_text = ? WHERE bookmark_id = ?')
            .run(text, bookmarkId)
    },

    /** 资料条目详情（含 l2 全文引用——阅读视图用）；不存在或已 dismiss 返回 undefined */
    getMaterial(this: Store, id: string): Record<string, unknown> | undefined {
        const row = this.db
            .prepare(
                [
                    "SELECT m.*, b.title, b.url_canonical, b.url_raw, b.favicon_url, b.folder_id, b.is_private, IFNULL(b.materialized_at,'') <> '' AS materialized,",
                    "  cc.l1_summary, cc.l1_tags, cc.l2_text, cc.l2_clean_text, LENGTH(IFNULL(cc.l2_text,'')) AS l2_len,",
                    '  (SELECT COUNT(*) FROM snapshot s WHERE s.bookmark_id = b.id) AS snapshot_count,',
                    '  (SELECT name FROM folders f WHERE f.id = b.folder_id) AS folder_name',
                    'FROM material m',
                    'JOIN bookmarks b ON b.id = m.bookmark_id',
                    'LEFT JOIN content_cache cc ON cc.bookmark_id = b.id',
                    "WHERE m.id = ? AND m.status = 'active' AND b.archived_into IS NULL",
                ].join(' '),
            )
            .get(id) as Record<string, unknown> | undefined
        if (row) {
            row.signals = JSON.parse((row.signals as string) ?? '[]')
            row.meta = JSON.parse((row.meta as string) ?? '{}')
            row.l1_tags = JSON.parse((row.l1_tags as string) ?? '[]')
            row.has_cover = row.cover_mime != null && (row.cover_size as number) > 0
            row.materialized = Number(row.materialized) === 1 ? 1 : 0
        }
        return row
    },

    /** 资料条目存在性（孤儿封面清理用：不看 status，行在即文件不清理） */
    materialExists(this: Store, id: string): boolean {
        return (this.db.prepare('SELECT 1 FROM material WHERE id = ?').get(id) as unknown) != null
    },

    /**
     * 资料库分面统计（D65 左侧面板）：AI 分类树计数（按 category 路径聚合）+ AI 标签频次榜。
     * 口径与列表一致（active + 非软归档 + 非私密，随 includePrivate）。
     * category 存储形态 = "一级/二级"；未分类（NULL）由前端用 counts.total - Σcategories 推导。
     */
    materialFacets(this: Store, includePrivate = false): {
        categories: Array<{ category: string; count: number }>
        tags: Array<{ tag: string; count: number }>
    } {
        const privacyCond = includePrivate ? '' : ' AND b.is_private = 0'
        const categories = this.db
            .prepare(
                [
                    'SELECT m.category AS category, COUNT(*) AS count',
                    'FROM material m JOIN bookmarks b ON b.id = m.bookmark_id',
                    "WHERE m.status = 'active' AND b.archived_into IS NULL AND m.category IS NOT NULL" + privacyCond,
                    'GROUP BY m.category ORDER BY COUNT(*) DESC',
                ].join(' '),
            )
            .all() as Array<{ category: string; count: number }>
        const tags = this.db
            .prepare(
                [
                    'SELECT je.value AS tag, COUNT(*) AS count',
                    'FROM material m JOIN bookmarks b ON b.id = m.bookmark_id JOIN content_cache cc ON cc.bookmark_id = b.id',
                    "JOIN json_each(CASE WHEN json_valid(IFNULL(cc.l1_tags,'[]')) THEN IFNULL(cc.l1_tags,'[]') ELSE '[]' END) je",
                    "WHERE m.status = 'active' AND b.archived_into IS NULL" + privacyCond,
                    'GROUP BY je.value ORDER BY COUNT(*) DESC LIMIT 500',
                ].join(' '),
            )
            .all() as Array<{ tag: string; count: number }>
        return { categories, tags }
    },

    /**
     * 写入 AI 分类路径（存储形态 "一级/二级"；空数组=清空为未分类）。
     * D92 分类 CAS：category_revision 随每次写入递增；来源优先级——迟到的摘要（D65）与分类回填
     * 不得覆盖显式整理任务/用户指定的分类，返回 false 表示本次未写入。
     */
    setMaterialCategory(this: Store, id: string, path: string[], opts: { source?: 'auto' | 'organize_task' } = {}): boolean {
        const source = opts.source ?? 'auto'
        if (source === 'auto') {
            const cur = this.db.prepare('SELECT category, category_source FROM material WHERE id = ?').get(id) as
                { category: string | null; category_source: string | null } | undefined
            if (!cur) return false
            if (
                cur.category !== null &&
                (cur.category_source === 'organize_task' || cur.category_source === 'manual')
            ) {
                return false
            }
        }
        const clean = path
            .map(s => s.trim().slice(0, 20))
            .filter(Boolean)
            .slice(0, 2)
        const category = clean.length > 0 ? clean.join('/') : null
        this.db
            .prepare(
                'UPDATE material SET category = ?, category_source = ?, category_revision = category_revision + 1, updated_at = ? WHERE id = ?',
            )
            .run(category, category === null ? null : source, now(), id)
        return true
    },

    /** D92：分类修订回读（撤销守卫：后续被改过分类的资料不再被整次撤销覆盖） */
    getMaterialCategoryState(this: Store, 
        id: string,
    ): { id: string; category: string | null; category_revision: number; category_source: string | null } | undefined {
        return this.db
            .prepare('SELECT id, category, category_revision, category_source FROM material WHERE id = ?')
            .get(id) as
            | { id: string; category: string | null; category_revision: number; category_source: string | null }
            | undefined
    },

    /** D92 撤销：分类回到任务写入前的值与来源；修订不符（用户或后续任务改过）则保留并返回 false */
    restoreMaterialCategory(this: Store, 
        id: string,
        before: { category: string | null; source: string | null },
        expectedRevision: number,
    ): boolean {
        const res = this.db
            .prepare(
                'UPDATE material SET category = ?, category_source = ?, category_revision = category_revision + 1, updated_at = ? WHERE id = ? AND category_revision = ?',
            )
            .run(before.category, before.source, now(), id, expectedRevision)
        return res.changes > 0
    },

    /** 待分类回灌候选：已有 L1 摘要（内容证据充分）但尚无分类的资料条目 */
    materialsMissingCategory(this: Store, limit = 5): Array<{ id: string; bookmark_id: string }> {
        return this.db
            .prepare(
                [
                    'SELECT m.id, m.bookmark_id FROM material m',
                    'JOIN bookmarks b ON b.id = m.bookmark_id JOIN content_cache cc ON cc.bookmark_id = b.id',
                    "WHERE m.status = 'active' AND m.category IS NULL AND IFNULL(cc.l1_summary,'') != '' AND b.is_private = 0",
                    'ORDER BY m.created_at DESC LIMIT ?',
                ].join(' '),
            )
            .all(limit) as Array<{ id: string; bookmark_id: string }>
    },

    /** 按书标记取资料条目（含 dismissed——封面回填对已移出条目照常写库，不展示） */
    getMaterialByBookmark(this: Store, bookmarkId: string): { id: string } | undefined {
        return this.db.prepare('SELECT id FROM material WHERE bookmark_id = ?').get(bookmarkId) as
            { id: string } | undefined
    },

    /** D89 目录资料扫描：确认物化是否生效（dismissed 不算——用户已移出不复活） */
    getActiveMaterialByBookmark(this: Store, bookmarkId: string): { id: string } | undefined {
        return this.db
            .prepare("SELECT id FROM material WHERE bookmark_id = ? AND status = 'active'")
            .get(bookmarkId) as { id: string } | undefined
    },

    /**
     * 资料库计数（按类型）。G（信息一致性）：口径与列表/分面一致——active + 非软归档，
     * 私密随 includePrivate（此前恒排私密，开「显示私密」时 chips 计数与列表行数对不上）；
     * MCP 等无请求头概念的调用方走缺省 false，边界不扩大。
     */
    countMaterials(this: Store, includePrivate = false): { total: number; article: number; video: number; image: number } {
        const privacyCond = includePrivate ? '' : ' AND b.is_private = 0'
        const row = this.db
            .prepare(
                [
                    'SELECT COUNT(*) AS total,',
                    "  SUM(m.type = 'article') AS article,",
                    "  SUM(m.type = 'video') AS video,",
                    "  SUM(m.type = 'image') AS image",
                    'FROM material m JOIN bookmarks b ON b.id = m.bookmark_id',
                    `WHERE m.status = 'active' AND b.archived_into IS NULL${privacyCond}`,
                ].join(' '),
            )
            .get() as { total: number; article: number | null; video: number | null; image: number | null }
        return {
            total: row.total,
            article: row.article ?? 0,
            video: row.video ?? 0,
            image: row.image ?? 0,
        }
    },

    /** 用户主动移出资料库（软删：书签本体不动，防 capture/crawl 复活；幂等——重复 dismiss 计 404） */
    dismissMaterial(this: Store, id: string): boolean {
        const res = this.db
            .prepare("UPDATE material SET status = 'dismissed', updated_at = ? WHERE id = ? AND status = 'active'")
            .run(now(), id)
        return res.changes > 0
    },

    /** D136：已移出清单（资料页恢复入口；标题来自书签本体，按移出时间倒序） */
    listDismissedMaterials(
        this: Store,
        limit = 100,
    ): Array<{
        id: string
        bookmark_id: string
        type: string
        category: string | null
        title: string
        url_raw: string
        updated_at: string
    }> {
        return this.db
            .prepare(
                `SELECT m.id, m.bookmark_id, m.type, m.category, b.title, b.url_raw, m.updated_at
         FROM material m JOIN bookmarks b ON b.id = m.bookmark_id
         WHERE m.status = 'dismissed' ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`,
            )
            .all(limit) as Array<{
            id: string
            bookmark_id: string
            type: string
            category: string | null
            title: string
            url_raw: string
            updated_at: string
        }>
    },

    /** D136：恢复已移出资料（dismissed → active，显式用户意图）；
     * remove 策略下书签重新隐藏入锚点（与转换同一单点，D101）；keep 策略书签不动。
     * 书签已被删除的 dismissed 行随 FK 级联消失，不存在悬空恢复。 */
    reinstateMaterial(this: Store, id: string): 'ok' | 'not_found' {
        // getMaterial 只回 active 行——dismissed 判定必须直查原行
        const existing = this.db
            .prepare('SELECT id, bookmark_id, status FROM material WHERE id = ?')
            .get(id) as { id: string; bookmark_id: string; status: string } | undefined
        if (!existing || existing.status !== 'dismissed') return 'not_found'
        const bookmarkId = existing.bookmark_id
        this.db.exec('BEGIN')
        try {
            const res = this.db
                .prepare("UPDATE material SET status = 'active', updated_at = ? WHERE id = ? AND status = 'dismissed'")
                .run(now(), id)
            if (res.changes === 0) {
                this.db.exec('ROLLBACK')
                return 'not_found'
            }
            if (this.getMaterialBookmarkPolicy() === 'remove') {
                this.anchorConvertedBookmark(bookmarkId)
            }
            this.db.exec('COMMIT')
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
        return 'ok'
    },

    /** 落盘封面信息（materials.ts 下载成功后回填） */
    setMaterialCover(this: Store, id: string, cover: { mime: string; size: number; url: string; relPath: string }): void {
        this.db
            .prepare(
                'UPDATE material SET cover_path = ?, cover_mime = ?, cover_size = ?, cover_url = ?, updated_at = ? WHERE id = ?',
            )
            .run(cover.relPath, cover.mime, cover.size, cover.url, now(), id)
    },

    /** 封面文件相对路径（DATA_DIR 相对），供路由层读文件 */
    getMaterialCoverPath(this: Store, id: string): { relPath: string; mime: string } | undefined {
        const row = this.db
            .prepare("SELECT cover_path, cover_mime FROM material WHERE id = ? AND status = 'active'")
            .get(id) as { cover_path: string | null; cover_mime: string | null } | undefined
        if (!row?.cover_path || !row.cover_mime) return undefined
        return { relPath: row.cover_path, mime: row.cover_mime }
    },

    /**
     * 移出资料库一步完成（D100 修订）：软删资料 + 隐藏态书签同事务恢复回原目录。
     * 封面相对路径在事务前读出随结果返回——文件由调用方在提交后删除
     * （文件系统与 DB 本就非同一事务；删除失败留孤儿文件，启动清扫兜底，不回滚用户动作）。
     */
    dismissMaterialEntry(this: Store, 
        id: string,
    ):
        | { status: 'ok'; restoredBookmark: boolean; coverRelPath: string | null }
        | { status: 'not_found' | 'restore_conflict' } {
        const existing = this.getMaterial(id)
        if (!existing) return { status: 'not_found' }
        const bookmarkId = String(existing.bookmark_id)
        const wasMaterialized = Boolean(this.getBookmark(bookmarkId)?.materialized_at)
        const coverRelPath = this.getMaterialCoverPath(id)?.relPath ?? null
        this.db.exec('BEGIN')
        try {
            if (wasMaterialized && !this.restoreMaterialBookmark(bookmarkId)) {
                this.db.exec('ROLLBACK')
                return { status: 'restore_conflict' }
            }
            if (!this.dismissMaterial(id)) {
                this.db.exec('ROLLBACK')
                return { status: 'not_found' }
            }
            this.db.exec('COMMIT')
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
        return { status: 'ok', restoredBookmark: wasMaterialized, coverRelPath }
    },

    /** D91 恢复为书签：隐藏态书签回原目录（restoreMaterialBookmark 内已清 inbox 转资料版本），单事务 */
    restoreMaterialEntry(this: Store, bookmarkId: string): 'ok' | 'already_bookmark' {
        this.db.exec('BEGIN')
        try {
            if (!this.restoreMaterialBookmark(bookmarkId)) {
                this.db.exec('ROLLBACK')
                return 'already_bookmark'
            }
            this.db.exec('COMMIT')
        } catch (err) {
            this.db.exec('ROLLBACK')
            throw err
        }
        return 'ok'
    },

    /** 清空封面引用（文件删除后调用） */
    clearMaterialCover(this: Store, id: string): void {
        this.db
            .prepare(
                'UPDATE material SET cover_path = NULL, cover_mime = NULL, cover_size = NULL, updated_at = ? WHERE id = ?',
            )
            .run(now(), id)
    },
}
