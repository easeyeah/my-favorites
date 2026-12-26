import { newId, now } from '../connection'
import type { Store } from '../store'

export const sensitiveMethods = {
    /** D121 主题结论缓存：按指纹批量取（指纹 = TOPIC_CACHE_VERSION+标题+URL+模型+规则 的 sha256） */
    getTopicVerdictCache(this: Store, 
        fingerprints: string[],
        model: string,
    ): Map<string, { use: string; topic: string; subtopic: string; confidence: number }> {
        const out = new Map<string, { use: string; topic: string; subtopic: string; confidence: number }>()
        const stmt = this.db.prepare(
            'SELECT fingerprint, use, topic, subtopic, confidence FROM topic_verdict_cache WHERE model = ? AND fingerprint = ?',
        )
        for (const fp of fingerprints) {
            const row = stmt.get(model, fp) as
                { fingerprint: string; use: string; topic: string; subtopic: string; confidence: number } | undefined
            if (row) out.set(fp, { use: row.use, topic: row.topic, subtopic: row.subtopic, confidence: row.confidence })
        }
        return out
    },

    clearTopicVerdictCache(this: Store): number {
        const r = this.db.prepare('DELETE FROM topic_verdict_cache').run()
        return Number(r.changes ?? 0)
    },

    /** D121 主题结论缓存：批量落（INSERT OR IGNORE——同指纹首写为准，防并发翻覆） */
    saveTopicVerdictCache(this: Store, 
        rows: Array<{
            fingerprint: string
            use: string
            topic: string
            subtopic: string
            confidence: number
            model: string
        }>,
    ): void {
        if (rows.length === 0) return
        const stmt = this.db.prepare(
            'INSERT OR IGNORE INTO topic_verdict_cache (fingerprint, use, topic, subtopic, confidence, model, created_at) VALUES (?,?,?,?,?,?,?)',
        )
        for (const r of rows) {
            stmt.run(r.fingerprint, r.use, r.topic, r.subtopic, r.confidence, r.model, now())
        }
    },

    // ---------- sensitive_word（D123 用户词表：内置常量之外用户自己增删的词素） ----------

    listSensitiveWords(this: Store): Array<{ id: string; pattern: string; created_at: string }> {
        return this.db
            .prepare('SELECT id, pattern, created_at FROM sensitive_word ORDER BY created_at, pattern')
            .all() as Array<{ id: string; pattern: string; created_at: string }>
    },

    /** 归一化后的词素入库；同词素重复返回已有行（幂等，不产生重复项） */
    addSensitiveWord(this: Store, pattern: string): { id: string; pattern: string; created: boolean } {
        const existing = this.db.prepare('SELECT id, pattern FROM sensitive_word WHERE pattern = ?').get(pattern) as
            { id: string; pattern: string } | undefined
        if (existing) return { ...existing, created: false }
        const id = newId()
        this.db.prepare('INSERT INTO sensitive_word (id, pattern, created_at) VALUES (?,?,?)').run(id, pattern, now())
        return { id, pattern, created: true }
    },

    deleteSensitiveWord(this: Store, id: string): boolean {
        const res = this.db.prepare('DELETE FROM sensitive_word WHERE id = ?').run(id)
        return Number(res.changes) > 0
    },

    /** 归一化词素列表（出网关卡每轮取一次快照，避免循环内重复查库） */
    userSensitivePatterns(this: Store): string[] {
        return (
            this.db.prepare('SELECT pattern FROM sensitive_word ORDER BY created_at').all() as Array<{
                pattern: string
            }>
        ).map(r => r.pattern)
    },

    // ---------- llm_reject_cache（D123 拒收负缓存：肇因条目指纹，重跑不再付费） ----------

    getRejectCache(this: Store, fingerprints: string[]): Set<string> {
        const out = new Set<string>()
        if (fingerprints.length === 0) return out
        const stmt = this.db.prepare('SELECT 1 FROM llm_reject_cache WHERE fingerprint = ?')
        for (const fp of fingerprints) if (stmt.get(fp)) out.add(fp)
        return out
    },

    saveRejectCache(this: Store, rows: Array<{ fingerprint: string; model?: string; reason?: string }>): void {
        if (rows.length === 0) return
        const stmt = this.db.prepare(
            'INSERT OR IGNORE INTO llm_reject_cache (fingerprint, model, reason, created_at) VALUES (?,?,?,?)',
        )
        for (const r of rows) stmt.run(r.fingerprint, r.model ?? '', (r.reason ?? '').slice(0, 120), now())
    },

    pruneRejectCache(this: Store, days = 90): number {
        const cutoff = new Date(Date.now() - days * 86400_000).toISOString()
        const res = this.db.prepare('DELETE FROM llm_reject_cache WHERE created_at < ?').run(cutoff)
        return Number(res.changes)
    },

    // ---------- sensitive_ignore（D123 体检忽略：用户确认不是敏感内容） ----------

    listSensitiveIgnores(this: Store): Set<string> {
        return new Set(
            (this.db.prepare('SELECT bookmark_id FROM sensitive_ignore').all() as Array<{ bookmark_id: string }>).map(
                r => r.bookmark_id,
            ),
        )
    },

    addSensitiveIgnore(this: Store, bookmarkId: string): void {
        this.db
            .prepare('INSERT OR IGNORE INTO sensitive_ignore (bookmark_id, created_at) VALUES (?,?)')
            .run(bookmarkId, now())
    },
}
