/**
 * D97 智能分类分级路由（第一阶段）：书签嵌入 + 目录原型。
 *
 * 设计要点（见 docs/功能设计文档/智能分类分级路由设计.md）：
 *  - 独立于 SemanticService：99% 书签没有 content_cache 行，向量必须独立存储
 *    （bookmark_embedding），原型 = 目录成员向量和归一化（folder_prototype）；
 *  - EMBED_BASE_URL/EMBED_MODEL/EMBED_API_KEY 独立三变量（与判定 LLM 供应商解耦），
 *    未配置则整层静默跳过——退化为现状（规则 → LLM），非硬依赖；
 *  - 输入 = 标题+描述+正文前 600 字，sha256 指纹落库，标题/正文变更自动失效重算；
 *  - 隐私红线②：embedding 上行按「调模型」动作前后双校验（同 SemanticService 口径）；
 *  - 触发：capture 即时 fire-and-forget（串行队列）+ 常驻涓流补扫（D63 模式）；
 *  - 消费：margin（top1−top2）≥ 阈值直出（可撤销），top-3 候选注入 LLM prompt 缩圈。
 */
import { checkPrivacy, type PrivacyRules } from '@mf/shared'
import { parseUsageBlock } from '@mf/ai/llm-client'
import { sha256Text } from '../../security/hash'
import { currentUserId, runAsUser } from '../../db/tenancy'
import { assertLibraryWriteAllowed, isLibraryWriteBlocked } from '../../db/reimport-guard'
import { classifyByPrototypes, cosine, isExcludedPrototype, type ProtoVerdict } from './proto-classify'
import type { Store } from '../../db/store'
import { recordAiCacheHit, runWithAiCall, runWithAiTask } from '../ai-usage'

export interface EmbedConfig {
    baseUrl: string
    model: string
    apiKey: string | null
}

/** 与 LLM_BASE_URL 同约定：指向 OpenAI 兼容根（含 /v1） */
export function embedConfigFromEnv(): EmbedConfig | null {
    const baseUrl = process.env.EMBED_BASE_URL
    if (!baseUrl) return null
    return {
        baseUrl: baseUrl.replace(/\/+$/, ''),
        model: process.env.EMBED_MODEL ?? 'bge-m3',
        apiKey: process.env.EMBED_API_KEY ?? null,
    }
}

/** 批量嵌入（OpenAI 兼容 /embeddings；data 按 index 对齐） */
export type EmbedFn = (inputs: string[]) => Promise<number[][]>

export type EmbedUsageHook = (e: {
    model: string
    promptTokens: number
    completionTokens: number
    totalTokens: number
    usageMissing: boolean
}) => void

export type EmbedAttemptHook = (e: {
    model: string
    outcome: 'success' | 'timeout' | 'error' | 'rejected'
    durationMs: number
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number; usageMissing: boolean }
}) => void

export function createEmbedFn(cfg: EmbedConfig, opts?: { onUsage?: EmbedUsageHook; onAttempt?: EmbedAttemptHook }): EmbedFn {
    return async (inputs: string[]): Promise<number[][]> => {
        const started = Date.now()
        const emitAttempt = (outcome: 'success' | 'timeout' | 'error' | 'rejected', usage?: EmbedAttemptHook extends (e: infer E) => void ? (E extends { usage?: infer U } ? U : never) : never): void => {
            try {
                opts?.onAttempt?.({ model: cfg.model, outcome, durationMs: Date.now() - started, ...(usage ? { usage } : {}) })
            } catch {
                // 统计失败不影响主路径
            }
        }
        let res: Response
        try {
            res = await fetch(`${cfg.baseUrl}/embeddings`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    ...(cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {}),
                },
                body: JSON.stringify({ model: cfg.model, input: inputs }),
                signal: AbortSignal.timeout(30_000),
            })
        } catch (err) {
            emitAttempt(err instanceof Error && err.name === 'TimeoutError' ? 'timeout' : 'error')
            throw new Error(`embed_request_failed:${String(err).slice(0, 120)}`)
        }
        if (!res.ok) {
            emitAttempt('error')
            throw new Error(`embed_HTTP_${res.status}`)
        }
        const body = (await res.json().catch(() => null)) as {
            data?: Array<{ index?: number; embedding?: number[] }>
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
        } | null
        const data = body?.data ?? []
        if (data.length !== inputs.length) {
            emitAttempt('error')
            throw new Error(`embed_count_${data.length}_${inputs.length}`)
        }
        const out: number[][] = []
        for (let i = 0; i < inputs.length; i++) {
            const row = data.find(d => (d.index ?? i) === i)
            const vec = row?.embedding
            if (!Array.isArray(vec) || vec.length === 0) {
                emitAttempt('error')
                throw new Error(`embed_empty_${i}`)
            }
            out.push(vec)
        }
        // D192：批量一次记一条（usage 为整批 token）；D213 同步尝试结果
        const parsed = parseUsageBlock(body?.usage)
        if (opts?.onUsage) {
            try {
                opts.onUsage({
                    model: cfg.model,
                    promptTokens: parsed.promptTokens,
                    completionTokens: parsed.completionTokens,
                    totalTokens: parsed.totalTokens,
                    usageMissing: parsed.usageMissing,
                })
            } catch {
                // 用量上报失败不影响嵌入主路径
            }
        }
        emitAttempt('success', {
            promptTokens: parsed.promptTokens,
            completionTokens: parsed.completionTokens,
            totalTokens: parsed.totalTokens,
            usageMissing: parsed.usageMissing,
        })
        return out
    }
}

export interface ProtoHooks {
    available(): boolean
    enqueue(bookmarkId: string): void
    sweepOnce(limit?: number): Promise<{ embedded: number; prototypes: number }>
    recomputeDirty(limit?: number): Promise<number>
    /** 无嵌入/未配置 → null；top 已排除私人收藏与当前目录，直出带已按成员数与 margin 裁定 */
    classify(bookmarkId: string): (ProtoVerdict & { hints: string[]; warning?: string }) | null
}

const MIN_MEMBERS_DIRECT = 5
const DEFAULT_MARGIN = 0.05
const BATCH = 16

export class EmbedProtoService implements ProtoHooks {
    private queue: Promise<void> = Promise.resolve()
    private enqueued = new Set<string>()

    constructor(
        private store: Store,
        private embedFn: EmbedFn | null,
        private model: string,
    ) {}

    available(): boolean {
        return this.embedFn !== null
    }

    private currentRules(): PrivacyRules {
        const { patterns, revision } = this.store.privacyRules()
        return { patterns, revision }
    }

    private threshold(): number {
        const pref = this.store.getPref('proto_margin_threshold')
        return typeof pref === 'number' && pref > 0 && Number.isFinite(pref) ? pref : DEFAULT_MARGIN
    }

    private inputOf(bm: { title: string; description: string | null }, excerpt: string | null): string {
        return `${bm.title}\n${bm.description ?? ''}\n${excerpt ?? ''}`.trim()
    }

    /** 写回后二次校验（等待期间规则/私密变化 → 丢弃，同 SemanticService 口径） */
    private postCheck(bookmarkId: string): boolean {
        const after = this.store.getBookmark(bookmarkId)
        if (!after || after.is_private === 1) return false
        return checkPrivacy('call_model', after.url_raw, this.currentRules(), {
            isPrivateBookmark: after.is_private === 1,
        }).allowed
    }

    /** 嵌入一批（幂等：指纹一致跳过）。返回实际写入数。 */
    async embedPending(ids: string[]): Promise<number> {
        if (!this.embedFn || ids.length === 0) return 0
        assertLibraryWriteAllowed(this.store.db)
        const todo: Array<{ id: string; input: string; fingerprint: string; folderId: string | null }> = []
        for (const id of ids) {
            const bm = this.store.getBookmark(id)
            if (!bm || bm.is_private === 1 || bm.materialized_at || bm.archived_into) continue
            const before = checkPrivacy('call_model', bm.url_raw, this.currentRules(), {
                isPrivateBookmark: bm.is_private === 1,
            })
            if (!before.allowed) continue
            const cache = this.store.getCache(id)
            const excerpt = typeof cache?.l2_text === 'string' ? (cache.l2_text as string).slice(0, 600) : null
            const input = this.inputOf(bm, excerpt)
            const fingerprint = sha256Text(input)
            const existing = this.store.getBookmarkEmbedding(id)
            if (existing && existing.fingerprint === fingerprint && existing.model === this.model) {
                recordAiCacheHit(this.store, {
                    purpose: 'embedding',
                    taskKey: `embed_cache_${id}`,
                    itemKeys: [id],
                    firstOrganize: false,
                })
                continue
            }
            todo.push({ id, input, fingerprint, folderId: bm.folder_id })
        }
        let written = 0
        for (let i = 0; i < todo.length; i += BATCH) {
            const batch = todo.slice(i, i + BATCH)
            try {
                const vectors = await runWithAiTask(
                    this.store,
                    {
                        taskKey: `embed_${batch.map(b => b.id).sort().join('|').slice(0, 100)}`,
                        purpose: 'embedding',
                        itemKeys: batch.map(b => b.id),
                        firstOrganize: false,
                    },
                    () => runWithAiCall(() => this.embedFn!(batch.map(b => b.input))),
                )
                for (let k = 0; k < batch.length; k++) {
                    const item = batch[k]!
                    if (!this.postCheck(item.id)) continue
                    this.store.setBookmarkEmbedding(item.id, vectors[k]!, item.fingerprint, this.model)
                    // 嵌入更新 → 所属目录原型重算（成员向量变了）
                    this.store.markPrototypesDirty([item.folderId])
                    written += 1
                }
            } catch (err) {
                try {
                    if (isLibraryWriteBlocked(err)) throw err
                    assertLibraryWriteAllowed(this.store.db)
                    for (const item of batch) this.store.setBookmarkEmbeddingFail(item.id, String(err))
                } catch (writeError) {
                    if (!isLibraryWriteBlocked(writeError)) throw writeError
                    console.info('[embed-proto] deferred: library reimported or busy')
                    return written
                }
                console.warn('[embed-proto] batch failed:', String(err).slice(0, 160))
            }
        }
        return written
    }

    /** capture 即时通道：串行队列 + 单飞去重；runAsUser 保持租户上下文 */
    enqueue(bookmarkId: string): void {
        if (!this.embedFn) return
        const uid = currentUserId()
        if (this.enqueued.has(bookmarkId)) return
        this.enqueued.add(bookmarkId)
        this.queue = this.queue
            .then(() =>
                runAsUser(uid, async () => {
                    try {
                        await this.embedPending([bookmarkId])
                    } finally {
                        this.enqueued.delete(bookmarkId)
                    }
                }),
            )
            .catch(err => console.error('[embed-proto] queue failed:', String(err).slice(0, 160)))
    }

    /** 涓流补扫：缺失/指纹失配/失败重试 一网打尽（候选放大给 JS 侧指纹过滤） */
    async sweepOnce(limit = 40): Promise<{ embedded: number; prototypes: number }> {
        const candidates = this.store.embeddingCandidates(limit * 4)
        const stale = candidates.filter(c => {
            const fingerprint = sha256Text(
                this.inputOf({ title: c.title ?? '', description: c.description }, c.excerpt),
            )
            return c.fingerprint !== fingerprint
        })
        const embedded = await this.embedPending(stale.slice(0, limit).map(c => c.id))
        return { embedded, prototypes: 0 }
    }

    /** dirty 目录原型重算：质心 = 成员向量和归一化；计数含回写（供成员门槛与消费侧过滤） */
    async recomputeDirty(limit = 50): Promise<number> {
        const folderIds = this.store.getDirtyPrototypeFolders(limit)
        let done = 0
        for (const folderId of folderIds) {
            const members = this.store.getPrototypeMemberVectors(folderId)
            const n = members.length
            if (n === 0) {
                this.store.setPrototype(folderId, [], 0, this.model)
                done += 1
                continue
            }
            const dim = members[0]!.length
            const sum = new Array(dim).fill(0) as number[]
            for (const v of members) {
                for (let i = 0; i < dim; i++) sum[i] = (sum[i] ?? 0) + (v[i] ?? 0)
            }
            let norm = 0
            for (let i = 0; i < dim; i++) norm += sum[i]! * sum[i]!
            norm = Math.sqrt(norm)
            const cent = norm > 0 ? sum.map(v => v / norm) : sum
            this.store.setPrototype(folderId, cent, n, this.model)
            done += 1
        }
        return done
    }

    private negCache = new Map<string, { at: number; examples: Array<{ title: string | null; vec: number[] }> }>()
    private static NEG_TTL = 60_000
    /** 撤销负例阈值：候选目录历史负例与此项相似度达此值 → 降级不直出（只降不升） */
    private static NEG_BLOCK_SIM = 0.85

    private negativesFor(folderId: string): Array<{ title: string | null; vec: number[] }> {
        const cached = this.negCache.get(folderId)
        if (cached && Date.now() - cached.at < EmbedProtoService.NEG_TTL) return cached.examples
        const examples = this.store
            .undonePlacementExamples(folderId)
            .filter(n => Array.isArray(n.vec) && n.vec.length > 0)
            .map(n => ({ title: n.title, vec: n.vec as number[] }))
        this.negCache.set(folderId, { at: Date.now(), examples })
        return examples
    }

    classify(bookmarkId: string): (ProtoVerdict & { hints: string[]; warning?: string }) | null {
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm) return null
        const emb = this.store.getBookmarkEmbedding(bookmarkId)
        if (!emb) return null
        const protos = this.store
            .getFolderPrototypes()
            .filter(p => !isExcludedPrototype(p.name) && p.folderId !== bm.folder_id)
        const verdict = classifyByPrototypes(emb.vec, protos, { threshold: this.threshold() })
        // 偏好记忆（二阶段）：候选目录近期有「相似内容自动移入被撤销」负例 → 降级不直出，警示进提示词
        if (verdict.direct && verdict.top[0]) {
            let best = 0
            for (const n of this.negativesFor(verdict.top[0].folderId)) {
                best = Math.max(best, cosine(emb.vec, n.vec))
            }
            if (best >= EmbedProtoService.NEG_BLOCK_SIM) {
                return {
                    ...verdict,
                    direct: false,
                    hints: verdict.top.map(t => t.path),
                    warning: `此前相似内容自动移入「${verdict.top[0].name}」被撤销`,
                }
            }
        }
        return { ...verdict, hints: verdict.top.map(t => t.path) }
    }
}
