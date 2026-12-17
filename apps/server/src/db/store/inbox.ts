import { now } from '../connection'
import type { Store } from '../store'

export const inboxMethods = {
    // ---------- 收纳盒条目状态机（原型 06） ----------
    upsertInboxState(this: Store, 
        bookmarkId: string,
        state: string,
        confidence?: number | null,
        reason?: string | null,
        attempts?: number,
    ): void {
        this.db
            .prepare(
                'INSERT INTO inbox_state (bookmark_id, state, confidence, reason, attempts, updated_at) VALUES (?,?,?,?,?,?) ' +
                    'ON CONFLICT(bookmark_id) DO UPDATE SET state=excluded.state, confidence=excluded.confidence, reason=excluded.reason, ' +
                    'attempts=excluded.attempts, updated_at=excluded.updated_at, ' +
                    // D78：重回收纳盒（pending）= 新一轮生命周期 → 清复核标记，归位后重新自检（D77）
                    "reviewed_at = CASE WHEN excluded.state = 'pending' THEN NULL ELSE inbox_state.reviewed_at END",
            )
            .run(bookmarkId, state, confidence ?? null, reason ?? null, attempts ?? 0, now())
    },

    getInboxState(this: Store, bookmarkId: string):
        | {
              state: string
              confidence: number | null
              reason: string | null
              attempts: number
              reviewed_at: string | null
          }
        | undefined {
        return this.db
            .prepare('SELECT state, confidence, reason, attempts, reviewed_at FROM inbox_state WHERE bookmark_id = ?')
            .get(bookmarkId) as
            | {
                  state: string
                  confidence: number | null
                  reason: string | null
                  attempts: number
                  reviewed_at: string | null
              }
            | undefined
    },

    /** D77：分类自检候选——自动归位（placed）且未复核；手动归位会 clearInboxState → 天然排除。
     *  排除私密/软归档；新归位优先（updated_at DESC） */
    classificationReviewCandidates(this: Store, limit: number): string[] {
        const rows = this.db
            .prepare(
                `SELECT s.bookmark_id FROM inbox_state s JOIN bookmarks b ON b.id = s.bookmark_id
         WHERE s.state = 'placed' AND s.reviewed_at IS NULL AND b.is_private = 0 AND b.archived_into IS NULL AND b.materialized_at IS NULL
         ORDER BY s.updated_at DESC LIMIT ?`,
            )
            .all(limit) as Array<{ bookmark_id: string }>
        return rows.map(r => r.bookmark_id)
    },

    /** D77：复核终结标记（kept/moved 都算）——一次性，防 LLM 非确定性振荡 */
    markClassificationReviewed(this: Store, bookmarkId: string): void {
        this.db.prepare('UPDATE inbox_state SET reviewed_at = ? WHERE bookmark_id = ?').run(now(), bookmarkId)
    },

    clearInboxState(this: Store, bookmarkId: string): void {
        this.db.prepare('DELETE FROM inbox_state WHERE bookmark_id = ?').run(bookmarkId)
        this.setMaterialCandidateState(bookmarkId, 'cancelled', 'manual_intent')
    },

    /**
     * D78 汇聚点：书签已在收纳盒内，标记为待归位并登记资料候选（管理台移入 / 浏览器再投递 / 批量移动共用）。
     * 调用方负责先把条目移入盒内；本方法不校验目标目录，避免与 move 事务分叉。
     */
    markInboxReentry(this: Store, bookmarkId: string): void {
        this.upsertInboxState(bookmarkId, 'pending', null, null, 0)
        this.registerMaterialCandidate(bookmarkId, true)
    },

    setInboxStateVersion(this: Store, bookmarkId: string, versionId: string): void {
        this.db.prepare('UPDATE inbox_state SET version_id = ? WHERE bookmark_id = ?').run(versionId, bookmarkId)
    },

    /** D91：记录/清除本条的转资料版本（去向行「撤销」直达转换版本；恢复时清除） */
    setInboxConvertVersion(this: Store, bookmarkId: string, versionId: string | null): void {
        this.db
            .prepare('UPDATE inbox_state SET convert_version_id = ? WHERE bookmark_id = ?')
            .run(versionId, bookmarkId)
    },

    /** 收纳盒面板「已自动归位」区：最近 placed 条目（已移出箱，含撤销入口的版本）。
     *  D91：转资料条目（materialized_at 非空）仍在去向历史中，去向显示「资料库」。 */
    countInboxRecentPlaced(this: Store): number {
        return (
            this.db
                .prepare(
                    `SELECT COUNT(*) AS total FROM inbox_state s JOIN bookmarks b ON b.id = s.bookmark_id
      WHERE s.state = 'placed' AND b.archived_into IS NULL`,
                )
                .get() as { total: number }
        ).total
    },

    listInboxRecentPlaced(this: Store, 
        limit = 10,
        offset = 0,
    ): Array<{
        bookmark_id: string
        title: string
        url_canonical: string
        reason: string | null
        updated_at: string
        version_id: string | null
        folder_name: string | null
        materialized: number
        convert_version_id: string | null
    }> {
        // D54：带归位目标目录名（用户的核心问题「它去哪了」）
        return this.db
            .prepare(
                `SELECT s.bookmark_id, b.title, b.url_canonical, s.reason, s.updated_at, s.version_id,
                f.name AS folder_name,
                IFNULL(b.materialized_at, '') <> '' AS materialized,
                s.convert_version_id
         FROM inbox_state s
         JOIN bookmarks b ON b.id = s.bookmark_id
         LEFT JOIN folders f ON f.id = b.folder_id
         WHERE s.state = 'placed' AND b.archived_into IS NULL
         ORDER BY s.updated_at DESC, s.bookmark_id DESC LIMIT ? OFFSET ?`,
            )
            .all(limit, offset) as Array<{
            bookmark_id: string
            title: string
            url_canonical: string
            reason: string | null
            updated_at: string
            version_id: string | null
            folder_name: string | null
            materialized: number
            convert_version_id: string | null
        }>
    },

    /** 收纳盒面板数据：箱内书签 + 状态（无状态行默认 pending） */
    listInboxWithState(this: Store): Array<{
        id: string
        title: string
        url_canonical: string
        added_at: string
        is_private: number
        state: string
        confidence: number | null
        reason: string | null
        attempts: number
    }> {
        const inbox = this.inboxFolder()
        if (!inbox) return []
        const rows = this.db
            .prepare(
                `SELECT b.id, b.title, b.url_canonical, b.added_at, b.is_private,
                COALESCE(s.state, 'pending') AS state, s.confidence, s.reason, COALESCE(s.attempts, 0) AS attempts
         FROM bookmarks b LEFT JOIN inbox_state s ON s.bookmark_id = b.id
         WHERE b.folder_id = ? AND b.archived_into IS NULL AND b.materialized_at IS NULL
         ORDER BY b.added_at DESC LIMIT 200`,
            )
            .all(inbox.id) as Array<{
            id: string
            title: string
            url_canonical: string
            added_at: string
            is_private: number
            state: string
            confidence: number | null
            reason: string | null
            attempts: number
        }>
        return rows
    },

    /** 隐私域名本地记忆规则（不走 AI，按域名自动归位）：prefs JSON domain→folderId */
    getDomainPlaceRules(this: Store): Record<string, string> {
        return (this.getPref('domain_place_rules') as Record<string, string>) ?? {}
    },

    setDomainPlaceRule(this: Store, domain: string, folderId: string | null): void {
        const rules = this.getDomainPlaceRules()
        if (folderId === null) delete rules[domain]
        else rules[domain] = folderId
        this.setPref('domain_place_rules', rules)
    },

    /** 整理偏好记忆（原型 12）：用户可查看/删除的规则，注入整理 LLM system prompt */
    getOrganizeRules(this: Store): string[] {
        return (this.getPref('organize_rules') as string[]) ?? []
    },

    setOrganizeRules(this: Store, rules: string[]): void {
        this.setPref('organize_rules', rules)
    },

    addOrganizeRule(this: Store, rule: string): void {
        const rules = this.getOrganizeRules()
        if (!rules.includes(rule)) rules.push(rule)
        this.setOrganizeRules(rules)
    },
}
