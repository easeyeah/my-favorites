/**
 * 语义能力（F7.2 语义搜索 + F3.9 大库聚类）
 * 向量存 content_cache.embedding（JSON 数组，M1 数据量级 ≤10k 用内存余弦足够）。
 * DEV-03：embedding 是模型入口——统一走隐私策略（隐私域/私密不外发），
 * 且 await 返回后重验策略再落库（等待期间规则可能变化）。
 */
import { checkPrivacy, type PrivacyRules } from '@mf/shared'
import type { Store, BookmarkRow } from '../../db/store'
import type { LlmClient } from '@mf/ai/llm-client'
import { cosine } from './proto-classify' // 余弦统一用 proto-classify 的对称实现（维度不一致时截断到较短向量）
import { runWithAiCall, runWithAiTask } from '../ai-usage'

/** D135：语义扫描上限（M1 内存余弦的数据量级决策；超限响应带 truncated，不静默） */
export const SEMANTIC_SCAN_CAP = 10_000

/** D164：语义命中阈值（库内搜索与公开站融合排序同口径，收口命名） */
export const SEMANTIC_SCORE_MIN = 0.15

export class SemanticService {
    /** D135：客户端惰性解析（此前启动期以 owner 上下文求值一次 + env 模型门控——
     * 管理台 BYOK 分配 embedding 用途后不重启永不生效，多用户只反映 owner 库 = 配置死锁）。
     * resolveClient 每次调用经请求上下文解析（llmFor('embedding')：BYOK → env → null），
     * 模型随客户端配置（client.model），不再单独依赖 LLM_EMBEDDING_MODEL env。 */
    constructor(
        private store: Store,
        private resolveClient: () => LlmClient | null,
    ) {}

    available(): boolean {
        return this.resolveClient() !== null
    }

    async embed(text: string): Promise<number[] | null> {
        const client = this.resolveClient()
        if (!client) return null
        try {
            return await client.embeddings(text.slice(0, 4000), client.model)
        } catch {
            return null
        }
    }

    /** 服务端当前隐私规则（每次判定实时读取，不缓存旧值） */
    private currentRules(): PrivacyRules {
        const { patterns, revision } = this.store.privacyRules()
        return { patterns, revision }
    }

    /**
     * 捕获/抓取后为书签生成向量（失败静默——语义搜索是增强而非依赖）。
     * DEV-03：私密与隐私域书签不向量化（向量内容会发往 embedding 供应商）；
     * await 返回后重验——模型调用期间新加的隐私规则/私密标记同样拦截写回。
     */
    async embedBookmark(bookmarkId: string): Promise<boolean> {
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm) return false
        const decision = checkPrivacy('call_model', bm.url_raw, this.currentRules(), {
            isPrivateBookmark: bm.is_private === 1,
        })
        if (!decision.allowed) return false // 原因码见 decision.reason（不记录 URL）
        const rulesRevBefore = this.store.privacyRevision()
        const cache = this.store.getCache(bookmarkId)
        const text = `${bm.title}\n${(cache?.l1_summary as string) ?? ''}\n${(cache?.l2_text as string) ?? ''}`.trim()
        if (text.length < 6) return false // 标题本身可索引
        const vector = await runWithAiTask(
            this.store,
            { taskKey: `semantic_${bookmarkId}`, purpose: 'embedding', itemKeys: [bookmarkId], firstOrganize: false },
            () => runWithAiCall(() => this.embed(text)),
        )
        if (!vector) return false
        // DEV-03 异步竞态：等待期间规则/私密状态变化 → 丢弃结果（不外发后的写回）
        const after = this.store.getBookmark(bookmarkId)
        if (
            !after ||
            after.is_private === 1 ||
            this.store.privacyRevision() !== rulesRevBefore ||
            !checkPrivacy('call_model', after.url_raw, this.currentRules(), {
                isPrivateBookmark: after.is_private === 1,
            }).allowed
        ) {
            return false
        }
        // 缓存行可能不存在（仅语义索引场景）→ 先确保行存在
        this.store.upsertCache({
            bookmarkId,
            fetchedVia: 'semantic_index',
        })
        this.store.db
            .prepare('UPDATE content_cache SET embedding = ? WHERE bookmark_id = ?')
            .run(JSON.stringify(vector), bookmarkId)
        return true
    }

    /** 语义搜索：余弦相似度排序，回退到全文搜索（同一可见性边界：私密+软归档排除）。
     * D135：mode 如实报告（此前回退全文仍报 semantic，用户无法区分）；
     * 扫描上限命名常数 + truncated 可解释（静默截断违反 D102⑤）。 */
    async search(
        query: string,
        limit = 20,
        opts: { includePrivate?: boolean } = {},
    ): Promise<{ items: BookmarkRow[]; mode: 'semantic' | 'fulltext'; truncated?: boolean }> {
        if (!this.available()) return { items: this.store.search(query, limit, opts), mode: 'fulltext' }
        const qv = await this.embed(query)
        if (!qv) return { items: this.store.search(query, limit, opts), mode: 'fulltext' }

        // DEV-02：语义搜索与关键词搜索同一边界——私密（可显式开启）与软归档一律排除
        // D91：转资料条目同属书签面排除（资料检索走 MCP / 资料库搜索）
        const privateCond = opts.includePrivate ? '' : ' AND b.is_private = 0'
        const rows = this.store.db
            .prepare(
                `SELECT b.*, c.embedding FROM bookmarks b JOIN content_cache c ON c.bookmark_id = b.id
         WHERE c.embedding IS NOT NULL AND b.archived_into IS NULL AND b.materialized_at IS NULL${privateCond} LIMIT ${SEMANTIC_SCAN_CAP}`,
            )
            .all() as unknown as Array<BookmarkRow & { embedding: string }>
        const scored = rows
            .map(r => ({
                bookmark: r,
                score: cosine(qv, JSON.parse(r.embedding) as number[]),
            }))
            .filter(x => x.score > SEMANTIC_SCORE_MIN)
            .sort((a, b) => b.score - a.score)
            .slice(0, limit)
        return {
            items: scored.map(x => x.bookmark),
            mode: 'semantic',
            ...(rows.length >= SEMANTIC_SCAN_CAP ? { truncated: true } : {}),
        }
    }

    /**
     * D164：公开站语义融合——只在给定书签 id 集合的向量内余弦排序。
     * 集合边界（显式发布集合）由调用方保证；私密/归档在 navSiteItems 已排除，
     * 向量本身是 DEV-03 隐私判定后落库的，这里只读不外发。
     */
    rankScoped(ids: string[], queryVector: number[], limit: number): Array<{ id: string; score: number }> {
        const wanted = new Set(ids)
        if (wanted.size === 0) return []
        const scored: Array<{ id: string; score: number }> = []
        const all = [...wanted]
        for (let i = 0; i < all.length; i += 500) {
            const chunk = all.slice(i, i + 500)
            const rows = this.store.db
                .prepare(
                    `SELECT bookmark_id, embedding FROM content_cache WHERE embedding IS NOT NULL
                     AND bookmark_id IN (${chunk.map(() => '?').join(',')})`,
                )
                .all(...chunk) as unknown as Array<{ bookmark_id: string; embedding: string }>
            for (const r of rows) {
                const score = cosine(queryVector, JSON.parse(r.embedding) as number[])
                if (score > SEMANTIC_SCORE_MIN) scored.push({ id: r.bookmark_id, score })
            }
        }
        return scored.sort((a, b) => b.score - a.score).slice(0, limit)
    }

    /**
     * F3.9 大库聚类：pending 超过阈值时按向量 k-means-lite 分簇，
     * LLM 只做簇命名（O(√n) 次大调用替代逐条）。
     */
    cluster<T extends { id: string }>(
        items: T[],
        getVector: (item: T) => number[] | null,
        k?: number,
    ): Array<{ items: T[] }> | null {
        if (items.length < 50 || !this.available()) return null
        const withVectors = items
            .map(it => ({ item: it, v: getVector(it) }))
            .filter((x): x is { item: T; v: number[] } => x.v !== null)
        if (withVectors.length < 50) return null

        const clusters = k ?? Math.max(3, Math.round(Math.sqrt(withVectors.length)))
        // k-means-lite：随机初始中心 + 5 轮迭代（数据量级内足够）
        const centers: number[][] = []
        for (let i = 0; i < clusters; i++) {
            const seed = withVectors[Math.floor(((i + 1) * withVectors.length) / (clusters + 1))]
            if (seed) centers.push([...seed.v])
        }
        let assignments = new Array(withVectors.length).fill(0)
        for (let iter = 0; iter < 5; iter++) {
            assignments = withVectors.map(x => {
                let best = 0
                let bestScore = -1
                centers.forEach((c, ci) => {
                    const score = cosine(x.v, c)
                    if (score > bestScore) {
                        bestScore = score
                        best = ci
                    }
                })
                return best
            })
            // 更新中心
            for (let ci = 0; ci < centers.length; ci++) {
                const members = withVectors.filter((_, idx) => assignments[idx] === ci)
                if (members.length === 0) continue
                const dim = members[0]!.v.length
                const mean = new Array(dim).fill(0)
                for (const m of members) {
                    for (let d = 0; d < dim; d++) {
                        mean[d] = (mean[d] ?? 0) + (m.v[d] ?? 0) / members.length
                    }
                }
                centers[ci] = mean
            }
        }
        const buckets: Array<{ items: T[] }> = Array.from({ length: centers.length }, () => ({ items: [] }))
        withVectors.forEach((x, idx) => buckets[assignments[idx] ?? 0]?.items.push(x.item))
        return buckets.filter(b => b.items.length > 0)
    }
}
