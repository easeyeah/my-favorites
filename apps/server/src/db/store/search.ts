/**
 * 统一检索数据面（D175）：快照正文索引台账 + 各来源候选查询。
 * SQL 只在此；排序/去重在 services/search。
 */
import { checkPrivacy, likeContainsPattern, LIKE_ESCAPE_CHAR } from '@mf/shared'
import { now } from '../connection'
import type { Store } from '../store'

export type SnapshotIndexStatus = 'pending' | 'ready' | 'failed' | 'skipped'

export interface SnapshotIndexRow {
    snapshot_id: string
    generation: string
    bookmark_id: string
    status: SnapshotIndexStatus
    body_text: string | null
    body_chars: number
    fail_reason: string | null
    attempts: number
    source_size: number | null
    source_path: string | null
    indexed_at: string | null
    updated_at: string
}

export interface SearchCandidateRow {
    kind: 'bookmark' | 'snapshot'
    source_id: string
    bookmark_id: string | null
    material_id: string | null
    folder_id: string | null
    snapshot_id: string | null
    title: string
    url: string | null
    canonical: string
    category?: string | null
    description: string | null
    summary: string | null
    body: string | null
    is_private: number
    materialized: number
    sort_at: string
}

// 与查看器共用 checkPrivacy。每次同步读取仅装载一次当前帐号规则，禁止跨 await 复用。
export function snapshotScope(store: Store, id?: string) {
    const stats = { pending: 0, ready: 0, failed: 0, skipped: 0 }
    const ids: string[] = []
    const reasons = new Set<string>()
    const rows = store.db
        .prepare(
            `SELECT s.id,b.url_canonical,b.is_private,i.status,i.fail_reason
        FROM snapshot s JOIN bookmarks b ON b.id=s.bookmark_id
        LEFT JOIN snapshot_text_index i ON i.snapshot_id=s.id AND i.bookmark_id=s.bookmark_id
          AND i.source_path=s.path AND i.source_size=s.size
        WHERE b.archived_into IS NULL AND NOT EXISTS (SELECT 1 FROM pending_snapshot_deletions d WHERE d.id=s.id)
        ${id === undefined ? '' : 'AND s.id=?'}`,
        )
        .iterate(...(id === undefined ? [] : [id]))
    let rules: ReturnType<Store['privacyRules']> | undefined
    for (const r of rows) {
        rules ??= store.privacyRules()
        if (
            !checkPrivacy('snapshot', String(r.url_canonical), rules, { isPrivateBookmark: r.is_private === 1 }).allowed
        )
            continue
        if (r.status === 'failed' || r.status === 'skipped') {
            // 只下发已知分类，旧版本错误信息可能带有文件路径。
            reasons.add(
                r.fail_reason === 'no_html_part'
                    ? '没有 HTML 正文'
                    : r.fail_reason === 'empty_text'
                      ? '正文为空'
                      : r.fail_reason === 'read_error'
                        ? '文件无法读取'
                        : r.fail_reason === 'size_changed'
                          ? '文件大小已变化'
                          : '解析失败',
            )
        }
        ids.push(String(r.id))
        stats[(r.status ?? 'pending') as SnapshotIndexStatus]++
    }
    return { ids, stats, reasons: [...reasons] }
}

export const searchMethods = {
    snapshotIndexStats(this: Store) {
        return snapshotScope(this).stats
    },

    enqueueSnapshotIndex(this: Store, input: { snapshotId: string; bookmarkId: string; path: string; size: number }) {
        if (!snapshotScope(this, input.snapshotId).ids.length) return
        this.db
            .prepare(
                `INSERT OR IGNORE INTO snapshot_text_index
            (snapshot_id,bookmark_id,status,source_size,source_path,updated_at,generation)
            SELECT id,bookmark_id,'pending',size,path,?,hex(randomblob(16)) FROM snapshot
            WHERE id=? AND bookmark_id=? AND path=? AND size=?`,
            )
            .run(now(), input.snapshotId, input.bookmarkId, input.path, input.size)
    },

    listSnapshotsMissingIndex(this: Store, limit = 25) {
        return this.db
            .prepare(
                `SELECT s.id,s.bookmark_id,s.path,s.size FROM snapshot s
            LEFT JOIN snapshot_text_index i ON i.snapshot_id=s.id
            WHERE i.snapshot_id IS NULL AND s.id IN (SELECT value FROM json_each(?))
            ORDER BY s.created_at,s.id LIMIT ?`,
            )
            .all(JSON.stringify(snapshotScope(this).ids), limit) as Array<{
            id: string
            bookmark_id: string
            path: string
            size: number
        }>
    },

    pendingSnapshotIndexBatch(this: Store, limit = 5, maxAttempts = 5) {
        return this.db
            .prepare(
                `SELECT * FROM snapshot_text_index
          WHERE (status='pending' OR (status='failed' AND attempts<?))
            AND snapshot_id IN (SELECT value FROM json_each(?))
          ORDER BY updated_at,snapshot_id LIMIT ?`,
            )
            .all(maxAttempts, JSON.stringify(snapshotScope(this).ids), limit) as unknown as SnapshotIndexRow[]
    },

    retrySnapshotIndex(this: Store) {
        return Number(
            this.db
                .prepare(
                    `UPDATE snapshot_text_index SET status='pending',attempts=0,
            generation=hex(randomblob(16)),updated_at=?,fail_reason=NULL
            WHERE status IN ('failed','skipped') AND snapshot_id IN (SELECT value FROM json_each(?))`,
                )
                .run(now(), JSON.stringify(snapshotScope(this).ids)).changes,
        )
    },

    snapshotIndexCurrent(this: Store, row: SnapshotIndexRow) {
        if (!snapshotScope(this, row.snapshot_id).ids.length) return false
        return !!this.db
            .prepare(
                `SELECT 1 FROM snapshot s JOIN snapshot_text_index i ON s.id=i.snapshot_id
            WHERE s.id=? AND s.bookmark_id=? AND s.path=? AND s.size=? AND i.generation=?
              AND i.status IN ('pending','failed') AND i.attempts=?`,
            )
            .get(row.snapshot_id, row.bookmark_id, row.source_path, row.source_size, row.generation, row.attempts)
    },

    commitSnapshotIndex(
        this: Store,
        input: {
            row: SnapshotIndexRow
            status: 'ready' | 'failed' | 'skipped'
            bodyText?: string
            failReason?: string
        },
    ) {
        if (!this.snapshotIndexCurrent(input.row)) return false
        const ts = now()
        const body = input.status === 'ready' ? (input.bodyText ?? '') : null
        return !!this.db
            .prepare(
                `UPDATE snapshot_text_index SET status=?, body_text=?, body_chars=?,
            fail_reason=?,attempts=attempts+1,indexed_at=?,updated_at=? WHERE snapshot_id=? AND generation=?`,
            )
            .run(
                input.status,
                body,
                body?.length ?? 0,
                input.failReason ?? null,
                body ? ts : null,
                ts,
                input.row.snapshot_id,
                input.row.generation,
            ).changes
    },

    deleteSnapshotIndex(this: Store, snapshotId: string): void {
        this.db.prepare('DELETE FROM snapshot_text_index WHERE snapshot_id = ?').run(snapshotId)
    },

    /** 隐私清理等：按书签清索引行 */
    deleteSnapshotIndexForBookmark(this: Store, bookmarkId: string): void {
        this.db.prepare('DELETE FROM snapshot_text_index WHERE bookmark_id = ?').run(bookmarkId)
    },

    // 资料与书签读同一份缓存，单次 JOIN。逐行消费，避免把所有命中正文同时驻留内存。
    *searchUnifiedCandidates(this: Store, q: string, opts: SearchOptions): Generator<SearchCandidateRow> {
        const pattern = likeContainsPattern(q)
        if (!pattern) return
        const esc = LIKE_ESCAPE_CHAR
        const privacy = opts.includePrivate ? '' : ' AND b.is_private=0'
        const common = `b.folder_id,b.title,b.url_raw AS url,b.is_private,
            b.materialized_at IS NOT NULL AS materialized,m.id AS material_id,b.url_canonical AS canonical`
        const rows = this.db
            .prepare(
                `SELECT 'bookmark' AS kind,b.id AS source_id,b.id AS bookmark_id,
            ${common},NULL AS snapshot_id,b.description,cc.l1_summary AS summary,cc.l2_text AS body,
            m.category,b.added_at AS sort_at
            FROM bookmarks b LEFT JOIN content_cache cc ON cc.bookmark_id=b.id
            LEFT JOIN material m ON m.bookmark_id=b.id AND m.status='active'
            WHERE b.archived_into IS NULL ${privacy} AND (
                b.title LIKE ? ESCAPE ? OR b.url_raw LIKE ? ESCAPE ? OR b.url_canonical LIKE ? ESCAPE ?
                OR b.description LIKE ? ESCAPE ? OR cc.l1_summary LIKE ? ESCAPE ?
                OR cc.l2_text LIKE ? ESCAPE ? OR m.category LIKE ? ESCAPE ?
                OR b.folder_id IN (SELECT value FROM json_each(?))
                OR b.id IN (SELECT value FROM json_each(?)))`,
            )
            .iterate(
                pattern,
                esc,
                pattern,
                esc,
                pattern,
                esc,
                pattern,
                esc,
                pattern,
                esc,
                pattern,
                esc,
                pattern,
                esc,
                JSON.stringify(opts.folderIds),
                JSON.stringify(opts.semanticIds),
            )
        for (const row of rows) yield row as unknown as SearchCandidateRow
        if (!opts.snapshotIds.length) return
        const snaps = this.db
            .prepare(
                `SELECT 'snapshot' AS kind,i.snapshot_id AS source_id,i.snapshot_id,
            i.bookmark_id,${common},NULL AS description,NULL AS summary,i.body_text AS body,s.created_at AS sort_at
            FROM snapshot_text_index i JOIN snapshot s ON s.id=i.snapshot_id AND s.bookmark_id=i.bookmark_id
              AND i.source_path=s.path AND i.source_size=s.size
            JOIN bookmarks b ON b.id=s.bookmark_id
            LEFT JOIN material m ON m.bookmark_id=b.id AND m.status='active'
            WHERE i.status='ready' AND i.snapshot_id IN (SELECT value FROM json_each(?))
              AND i.body_text LIKE ? ESCAPE ?`,
            )
            .iterate(JSON.stringify(opts.snapshotIds), pattern, esc)
        for (const row of snaps) yield row as unknown as SearchCandidateRow
    },
}
export interface SearchOptions {
    includePrivate: boolean
    folderIds: string[]
    semanticIds: string[]
    snapshotIds: string[]
}
