import { now } from '../connection'
import { type BookmarkRow } from './rows'
import type { Store } from '../store'

export const contentMethods = {
    /** D52：URL 编辑后正文缓存作废（快照是历史资产，保留） */
    clearCache(this: Store, bookmarkId: string): void {
        this.db.prepare('DELETE FROM content_cache WHERE bookmark_id = ?').run(bookmarkId)
    },

    // ---------- content_cache ----------
    /** D168：l2_text 被新提取替换时，旧 l2_clean_text（AI 提纯版）描述的是旧正文——同语句作废，防「重提取后查看仍显示旧提纯」 */
    upsertCache(this: Store, input: {
        bookmarkId: string
        l1Summary?: string | null
        l1Tags?: string[]
        keywords?: string[]
        l2Text?: string | null
        lang?: string | null
        fetchedVia: string
        failReason?: string | null
    }): void {
        this.db
            .prepare(
                'INSERT INTO content_cache (bookmark_id, l1_summary, l1_tags, keywords, l2_text, lang, fetched_via, fetched_at, fail_reason) VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(bookmark_id) DO UPDATE SET l1_summary=COALESCE(excluded.l1_summary, l1_summary), l1_tags=COALESCE(excluded.l1_tags, l1_tags), keywords=COALESCE(excluded.keywords, keywords), l2_text=COALESCE(excluded.l2_text, l2_text), lang=COALESCE(excluded.lang, lang), fetched_via=excluded.fetched_via, fetched_at=excluded.fetched_at, fail_reason=excluded.fail_reason, l2_clean_text=CASE WHEN excluded.l2_text IS NOT NULL AND excluded.l2_text IS NOT l2_text THEN NULL ELSE l2_clean_text END',
            )
            .run(
                input.bookmarkId,
                input.l1Summary ?? null,
                JSON.stringify(input.l1Tags ?? []),
                JSON.stringify(input.keywords ?? []),
                input.l2Text ?? null,
                input.lang ?? null,
                input.fetchedVia,
                now(),
                input.failReason ?? null,
            )
    },

    getCache(this: Store, bookmarkId: string): Record<string, unknown> | undefined {
        const row = this.db.prepare('SELECT * FROM content_cache WHERE bookmark_id = ?').get(bookmarkId) as
            Record<string, unknown> | undefined
        if (row) {
            row.l1_tags = JSON.parse((row.l1_tags as string) ?? '[]')
            row.keywords = JSON.parse((row.keywords as string) ?? '[]')
        }
        return row
    },

    /**
     * v19 资料判定落库：AI 内容判定结果随正文指纹持久化——四条入库通道共用同一份判定，
     * 正文未变（指纹一致）不再重问模型，杜绝「这轮留书签、下轮转资料」的结论翻转。
     * 只在指纹匹配时返回（正文已变更 → 视为未判定）。
     */
    getPageVerdict(this: Store, bookmarkId: string, fingerprint: string): 'content' | 'entry' | null {
        const row = this.db
            .prepare('SELECT page_kind, page_kind_fingerprint FROM content_cache WHERE bookmark_id = ?')
            .get(bookmarkId) as { page_kind?: string; page_kind_fingerprint?: string } | undefined
        if (!row || row.page_kind_fingerprint !== fingerprint) return null
        return row.page_kind === 'content' || row.page_kind === 'entry' ? row.page_kind : null
    },

    /** 判定写回（正文缓存行不存在时跳过——没有正文的判定无从复用）；正文重捕获后指纹失配自动失效。 */
    setPageVerdict(this: Store, 
        bookmarkId: string,
        fingerprint: string,
        kind: 'content' | 'entry',
        confidence: number,
        via: string,
        reason?: string | null,
    ): void {
        this.db
            .prepare(
                `UPDATE content_cache SET page_kind = ?, page_kind_fingerprint = ?, page_kind_confidence = ?,
         page_kind_at = ?, page_kind_via = ?, page_kind_reason = ? WHERE bookmark_id = ?`,
            )
            .run(kind, fingerprint, confidence, now(), via, reason ?? null, bookmarkId)
    },

    // ==================== D97 嵌入与目录原型（独立于 content_cache：99% 书签无缓存行） ====================

    setBookmarkEmbedding(this: Store, bookmarkId: string, vec: number[], fingerprint: string, model: string): void {
        this.db
            .prepare(
                `INSERT INTO bookmark_embedding (bookmark_id, vec, input_fingerprint, model, fail_reason, updated_at)
         VALUES (?,?,?,?,NULL,?) ON CONFLICT(bookmark_id) DO UPDATE SET
         vec=excluded.vec, input_fingerprint=excluded.input_fingerprint, model=excluded.model,
         fail_reason=NULL, updated_at=excluded.updated_at`,
            )
            .run(bookmarkId, JSON.stringify(vec), fingerprint, model, now())
    },

    setBookmarkEmbeddingFail(this: Store, bookmarkId: string, reason: string): void {
        this.db
            .prepare(
                `INSERT INTO bookmark_embedding (bookmark_id, vec, input_fingerprint, model, fail_reason, updated_at)
         VALUES (?, '[]', '', '', ?, ?) ON CONFLICT(bookmark_id) DO UPDATE SET
         fail_reason=excluded.fail_reason, updated_at=excluded.updated_at`,
            )
            .run(bookmarkId, reason.slice(0, 160), now())
    },

    getBookmarkEmbedding(this: Store, bookmarkId: string): { vec: number[]; fingerprint: string; model: string } | undefined {
        const row = this.db
            .prepare('SELECT vec, input_fingerprint, model FROM bookmark_embedding WHERE bookmark_id = ?')
            .get(bookmarkId) as { vec: string; input_fingerprint: string; model: string } | undefined
        if (!row || !row.input_fingerprint) return undefined
        try {
            return { vec: JSON.parse(row.vec) as number[], fingerprint: row.input_fingerprint, model: row.model }
        } catch {
            return undefined
        }
    },

    /** D135：批量取向量（learning 预测/候选发现此前逐行查 = N+1）；口径与单条一致（无指纹/坏 JSON 跳过） */
    getBookmarkEmbeddings(
        this: Store,
        bookmarkIds: string[],
    ): Map<string, { vec: number[]; fingerprint: string; model: string }> {
        const out = new Map<string, { vec: number[]; fingerprint: string; model: string }>()
        const ids = [...new Set(bookmarkIds)]
        // 分块保护 SQL 变量上限（与 listBookmarks folderIds 同口径 500）
        for (let i = 0; i < ids.length; i += 500) {
            const chunk = ids.slice(i, i + 500)
            const rows = this.db
                .prepare(
                    `SELECT bookmark_id, vec, input_fingerprint, model FROM bookmark_embedding
           WHERE bookmark_id IN (${chunk.map(() => '?').join(',')})`,
                )
                .all(...chunk) as Array<{ bookmark_id: string; vec: string; input_fingerprint: string; model: string }>
            for (const r of rows) {
                if (!r.input_fingerprint) continue
                try {
                    out.set(r.bookmark_id, {
                        vec: JSON.parse(r.vec) as number[],
                        fingerprint: r.input_fingerprint,
                        model: r.model,
                    })
                } catch {
                    /* 坏 JSON 与单条口径一致：跳过 */
                }
            }
        }
        return out
    },

    /**
     * D124 语义闸原型采样：非私密 / 未转资料 / 未归档 / 已成功嵌入的条目，按 id 稳定排序取前 N。
     * 抽样而非全库：2000+ 行 × 1024 维 JSON 解析太重；稳定排序保证同一库多次取样一致（阈值可复现）。
     */
    embeddedBookmarksSample(this: Store, limit: number): Array<{ id: string; title: string; url_canonical: string; vec: number[] }> {
        const rows = this.db
            .prepare(
                `SELECT b.id, b.title, b.url_canonical, be.vec
         FROM bookmarks b JOIN bookmark_embedding be ON be.bookmark_id = b.id
         WHERE b.is_private = 0 AND b.materialized_at IS NULL AND b.archived_into IS NULL
           AND b.status != 'archived' AND be.input_fingerprint <> '' AND be.vec <> '[]'
         ORDER BY b.id LIMIT ?`,
            )
            .all(limit) as unknown as Array<{ id: string; title: string; url_canonical: string; vec: string }>
        const out: Array<{ id: string; title: string; url_canonical: string; vec: number[] }> = []
        for (const r of rows) {
            try {
                const vec = JSON.parse(r.vec) as number[]
                if (Array.isArray(vec) && vec.length > 0)
                    out.push({ id: r.id, title: r.title, url_canonical: r.url_canonical, vec })
            } catch {
                // 坏向量跳过（不当作证据，也不中断整轮）
            }
        }
        return out
    },

    /** D124 语义覆盖率（同一口径的分子/分母，供体检页如实展示） */
    countEmbeddedBookmarks(this: Store): { embedded: number; eligible: number } {
        const row = this.db
            .prepare(
                `SELECT
           SUM(CASE WHEN be.input_fingerprint <> '' AND be.vec <> '[]' THEN 1 ELSE 0 END) AS embedded,
           COUNT(*) AS eligible
         FROM bookmarks b LEFT JOIN bookmark_embedding be ON be.bookmark_id = b.id
         WHERE b.is_private = 0 AND b.materialized_at IS NULL AND b.archived_into IS NULL
           AND b.status != 'archived'`,
            )
            .get() as { embedded: number | null; eligible: number } | undefined
        return { embedded: Number(row?.embedded ?? 0), eligible: Number(row?.eligible ?? 0) }
    },

    /** 候选：非私密/未转资料/未归档书签 + 现有嵌入指纹（JS 侧比对失配/缺失），上限放大给调用方过滤 */
    /** 候选（D97 涓流防饿死序）：缺失嵌入优先 → 失败重试次之 → 嵌入时间最老优先（轮转，
     *  保证窗口永远装得下积压最老的条目）；同组内新收藏优先。上限放大给调用方过滤。 */
    embeddingCandidates(this: Store, limit: number): Array<{
        id: string
        title: string
        description: string | null
        excerpt: string | null
        fingerprint: string | null
    }> {
        return this.db
            .prepare(
                `SELECT b.id, b.title, b.description, substr(COALESCE(cc.l2_text,''),1,600) AS excerpt,
                be.input_fingerprint AS fingerprint
         FROM bookmarks b
         LEFT JOIN content_cache cc ON cc.bookmark_id = b.id
         LEFT JOIN bookmark_embedding be ON be.bookmark_id = b.id
         WHERE b.is_private = 0 AND b.materialized_at IS NULL AND b.archived_into IS NULL
           AND b.status != 'archived'
         ORDER BY (be.bookmark_id IS NULL) DESC, (IFNULL(be.fail_reason,'') <> '') DESC, be.updated_at ASC, b.created_at DESC, b.id LIMIT ?`,
            )
            .all(limit) as unknown as Array<{
            id: string
            title: string
            description: string | null
            excerpt: string | null
            fingerprint: string | null
        }>
    },

    /** 原型置脏（占位行 vec='[]'，重算前不会被消费——消费侧按 member_count>0 过滤） */
    markPrototypesDirty(this: Store, folderIds: Array<string | null | undefined>): void {
        const ids = [...new Set(folderIds.filter((x): x is string => typeof x === 'string'))]
        for (const folderId of ids) {
            this.db
                .prepare(
                    `INSERT INTO folder_prototype (folder_id, vec, member_count, dirty, model, updated_at)
           VALUES (?, '[]', 0, 1, '', ?) ON CONFLICT(folder_id) DO UPDATE SET dirty=1, updated_at=excluded.updated_at`,
                )
                .run(folderId, now())
        }
    },

    getDirtyPrototypeFolders(this: Store, limit: number): string[] {
        return (
            this.db.prepare('SELECT folder_id FROM folder_prototype WHERE dirty = 1 LIMIT ?').all(limit) as Array<{
                folder_id: string
            }>
        ).map(r => r.folder_id)
    },

    setPrototype(this: Store, folderId: string, vec: number[], memberCount: number, model: string): void {
        this.db
            .prepare(
                `INSERT INTO folder_prototype (folder_id, vec, member_count, dirty, model, updated_at)
         VALUES (?,?,?,0,?,?) ON CONFLICT(folder_id) DO UPDATE SET
         vec=excluded.vec, member_count=excluded.member_count, dirty=0, model=excluded.model,
         updated_at=excluded.updated_at`,
            )
            .run(folderId, JSON.stringify(vec), memberCount, model, now())
    },

    /**
     * D97 二阶段 偏好记忆：被用户撤销的自动移动（reverted 版本里的 move 动作）
     * → 按目标目录取负例（标题 + 撤销时的现向量）。向量为 null 的条目（私密未嵌入等）
     * 由消费侧过滤。scanLimit 限扫描的版本数防全表膨胀。
     */
    undonePlacementExamples(this: Store, 
        folderId: string,
        scanLimit = 200,
        cap = 50,
    ): Array<{ bookmarkId: string; title: string | null; vec: number[] | null }> {
        const versions = this.db
            .prepare(
                'SELECT actions FROM organize_version WHERE reverted = 1 AND actions LIKE \'%"type":"move"%\'' +
                    ' ORDER BY created_at DESC LIMIT ?',
            )
            .all(scanLimit) as Array<{ actions: string }>
        const ids: string[] = []
        const seen = new Set<string>()
        outer: for (const v of versions) {
            try {
                const actions = JSON.parse(v.actions) as Array<{
                    type?: string
                    bookmarkId?: string
                    toFolderId?: string
                }>
                for (const a of actions) {
                    if (
                        a &&
                        a.type === 'move' &&
                        a.bookmarkId &&
                        a.toFolderId === folderId &&
                        !seen.has(a.bookmarkId)
                    ) {
                        seen.add(a.bookmarkId)
                        ids.push(a.bookmarkId)
                        if (ids.length >= cap) break outer
                    }
                }
            } catch {
                // 损坏版本跳过
            }
        }
        const out: Array<{ bookmarkId: string; title: string | null; vec: number[] | null }> = []
        for (const id of ids) {
            const bm = this.getBookmark(id)
            if (!bm || bm.is_private === 1) continue
            const emb = this.getBookmarkEmbedding(id)
            out.push({ bookmarkId: id, title: bm.title, vec: emb?.vec ?? null })
        }
        return out
    },

    /** 全量原型（排除系统收纳盒；私密收藏 exclusion 与成员门槛由消费侧按语义决定） */
    getFolderPrototypes(this: Store): Array<{ folderId: string; name: string; path: string; vec: number[]; memberCount: number }> {
        const rows = this.db
            .prepare(
                `WITH RECURSIVE fp(id, path) AS (
           SELECT id, name FROM folders WHERE parent_id IS NULL
           UNION ALL
           SELECT f.id, fp.path || ' / ' || f.name FROM folders f JOIN fp ON f.parent_id = fp.id
         )
         SELECT fp2.folder_id, f.name, fp.path, fp2.vec, fp2.member_count
         FROM folder_prototype fp2
         JOIN folders f ON f.id = fp2.folder_id
         JOIN fp ON fp.id = f.id
         WHERE f.is_system_inbox != 1 AND fp2.member_count > 0`,
            )
            .all() as unknown as Array<{
            folder_id: string
            name: string
            path: string
            vec: string
            member_count: number
        }>
        return rows.flatMap(r => {
            try {
                const vec = JSON.parse(r.vec) as number[]
                if (!Array.isArray(vec) || vec.length === 0) return []
                return [{ folderId: r.folder_id, name: r.name, path: r.path, vec, memberCount: r.member_count }]
            } catch {
                return []
            }
        })
    },

    /** 目录成员向量（原型质心输入）：排除私密/已转资料/软归档 */
    getPrototypeMemberVectors(this: Store, folderId: string): number[][] {
        const rows = this.db
            .prepare(
                `SELECT be.vec FROM bookmark_embedding be
         JOIN bookmarks b ON b.id = be.bookmark_id
         WHERE b.folder_id = ? AND b.is_private = 0
           AND b.materialized_at IS NULL AND b.archived_into IS NULL AND b.status != 'archived'`,
            )
            .all(folderId) as unknown as Array<{ vec: string }>
        return rows.flatMap(r => {
            try {
                const vec = JSON.parse(r.vec) as number[]
                return Array.isArray(vec) && vec.length > 0 ? [vec] : []
            } catch {
                return []
            }
        })
    },

    bookmarksMissingContent(this: Store, limit = 20): BookmarkRow[] {
        return this.db
            .prepare(
                `SELECT b.* FROM bookmarks b LEFT JOIN content_cache c ON c.bookmark_id = b.id
         WHERE c.bookmark_id IS NULL AND b.status = 'normal' AND b.archived_into IS NULL AND b.materialized_at IS NULL LIMIT ?`,
            )
            .all(limit) as unknown as BookmarkRow[]
    },

    /**
     * D63 摘要补扫候选：有正文（≥40 字，与 maybeSummarize 同阈值）但缺 L1 摘要。
     * 可重试 = 无失败原因（fire-and-forget 丢失）或 llm_unavailable / stale_policy_discarded
     * （当时不可用/过期丢弃，重跑安全——引擎内仍有现行策略判定兜底）；privacy_* 拒绝不重试。
     */
    bookmarksMissingSummary(this: Store, limit = 5): BookmarkRow[] {
        return this.db
            .prepare(
                `SELECT b.* FROM bookmarks b JOIN content_cache cc ON cc.bookmark_id = b.id
         WHERE b.archived_into IS NULL AND b.is_private = 0
           AND (b.materialized_at IS NULL OR EXISTS (SELECT 1 FROM material m WHERE m.bookmark_id = b.id AND m.status = 'active'))
           AND LENGTH(IFNULL(cc.l2_text,'')) >= 40
           AND IFNULL(cc.l1_summary,'') = ''
           AND (cc.fail_reason IS NULL OR cc.fail_reason NOT LIKE 'privacy_%')
         ORDER BY b.added_at DESC LIMIT ?`,
            )
            .all(limit) as unknown as BookmarkRow[]
    },
}
