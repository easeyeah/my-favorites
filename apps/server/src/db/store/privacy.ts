import { rmSync } from 'node:fs'
import { now } from '../connection'
import type { Store } from '../store'

export const privacyMethods = {
    // ---------- privacy ----------
    privacyPatterns(this: Store): string[] {
        return (
            this.db.prepare('SELECT pattern FROM privacy_domain').all() as unknown as Array<{
                pattern: string
            }>
        ).map(r => r.pattern)
    },

    addPrivacyPattern(this: Store, pattern: string): void {
        this.db.prepare('INSERT OR IGNORE INTO privacy_domain (pattern, builtin) VALUES (?, 0)').run(pattern)
        this.bumpPrivacyRevision()
    },

    removePrivacyPattern(this: Store, pattern: string): void {
        // 内置项不可删（AGENTS.md 红线 2：用户可增不可删）
        this.db.prepare('DELETE FROM privacy_domain WHERE pattern = ? AND builtin = 0').run(pattern)
        this.bumpPrivacyRevision()
    },

    /** 隐私规则修订版本：每次变更 +1（A1-1，扩展端同步失效检测） */
    privacyRevision(this: Store): number {
        const row = this.db.prepare("SELECT value FROM settings WHERE key = 'privacy_rules_revision'").get() as
            { value: string } | undefined
        return row ? Number(row.value) : 0
    },

    bumpPrivacyRevision(this: Store): void {
        this.setSetting('privacy_rules_revision', String(this.privacyRevision() + 1))
    },

    /** A1-1 统一策略规则视图（服务端纵深校验与 /privacy/rules 下发共用） */
    privacyRules(this: Store): { patterns: string[]; revision: number } {
        return { patterns: this.privacyPatterns(), revision: this.privacyRevision() }
    },

    /**
     * A1-5 隐私规则变化后的存量清理（DEV-03 修订）：
     *  - 覆盖软归档书签（listBookmarks 默认排除 archived_into，此处独立分页查询全量）；
     *  - 游标分页扫描，不静默截断；
     *  - 文件删除失败写入 pending_snapshot_deletions 台账（不"删索引即成功"），
     *    下次清理/重启重试；
     *  - 仅清理派生内容，永不删除原书签（红线 3）。
     */
    purgeContentForPrivacyRules(this: Store, isPrivacy: (url: string) => boolean): {
        bookmarks: number
        snapshots: number
        failedFileDeletions: number
    } {
        let bookmarks = 0
        let snapshots = 0
        let failedFileDeletions = 0
        const PAGE = 500
        let lastId = ''
        for (;;) {
            const rows = this.db
                .prepare('SELECT id, url_canonical, is_private FROM bookmarks WHERE id > ? ORDER BY id LIMIT ?')
                .all(lastId, PAGE) as unknown as Array<{
                id: string
                url_canonical: string
                is_private: number
            }>
            if (rows.length === 0) break
            for (const bm of rows) {
                lastId = bm.id
                if (!isPrivacy(bm.url_canonical) && bm.is_private === 0) continue
                // D91：待识别的授权正文也是派生内容，必须与缓存同步清理并终止旧入口任务。
                this.setMaterialCandidateState(bm.id, 'cancelled', 'privacy_rules_changed')
                const cache = this.getCache(bm.id)
                if (cache) {
                    this.db
                        .prepare(
                            "UPDATE content_cache SET l1_summary = NULL, l1_tags = '[]', keywords = '[]', l2_text = NULL, embedding = NULL, fail_reason = 'privacy_rules_changed' WHERE bookmark_id = ?",
                        )
                        .run(bm.id)
                    bookmarks++
                }
                // 关联快照删除（文件 + 索引）；文件删除失败 → 台账，索引一并保留待重试
                const snaps = this.db
                    .prepare('SELECT id, path FROM snapshot WHERE bookmark_id = ?')
                    .all(bm.id) as unknown as Array<{ id: string; path: string }>
                for (const s of snaps) {
                    try {
                        rmSync(s.path, { force: true })
                        // force: true 时文件缺失不抛错——直接删索引
                        this.db.prepare('DELETE FROM snapshot WHERE id = ?').run(s.id)
                        this.deleteSnapshotIndex(s.id)
                        snapshots++
                    } catch {
                        // 真实删除失败（权限/占用）：保留索引 + 记台账，可重试可观测
                        // 正文索引仍清掉，避免隐私清理后可被检索
                        this.deleteSnapshotIndex(s.id)
                        this.db
                            .prepare(
                                'INSERT OR REPLACE INTO pending_snapshot_deletions (id, path, reason, attempted_at) VALUES (?,?,?,?)',
                            )
                            .run(s.id, s.path, 'privacy_purge_failed', now())
                        failedFileDeletions++
                    }
                }
            }
        }
        // 重试历史台账（本次可能已能删除：如权限恢复）
        failedFileDeletions += this.retryPendingSnapshotDeletions()
        return { bookmarks, snapshots, failedFileDeletions }
    },

    /** 重试台账中失败的快照文件删除；成功项移除台账与索引 */
    retryPendingSnapshotDeletions(this: Store): number {
        const pending = this.db.prepare('SELECT id, path FROM pending_snapshot_deletions').all() as unknown as Array<{
            id: string
            path: string
        }>
        let done = 0
        for (const p of pending) {
            try {
                rmSync(p.path, { force: true })
                this.db.prepare('DELETE FROM snapshot WHERE id = ?').run(p.id)
                this.deleteSnapshotIndex(p.id)
                this.db.prepare('DELETE FROM pending_snapshot_deletions WHERE id = ?').run(p.id)
                done++
            } catch {
                // 仍失败：保留台账
            }
        }
        return done
    },
}
