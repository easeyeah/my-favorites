/**
 * D124 敏感内容语义第二道闸（服务端装配层）。
 *
 * 分工：判定数学在 shared（`sensitive-semantic.ts`，纯函数），本模块只做装配——
 * 抽样已嵌入条目 → 用词表命中与否标注 → 构建敏感/普通双质心 → 缓存 60s。
 *
 * 为什么缓存：质心要解析最多 400 行 × 1024 维向量，每轮整理都重建会把一次轻判定变成常态开销；
 * 60s 窗口内的原型漂移对 margin 判定无感（词表与向量集合在秒级不变）。
 * 缓存键 = 当前用户（多用户部署每库独立原型，绝不跨用户共享）。
 *
 * 红线：本模块零网络调用。向量只读 `bookmark_embedding`（D97 涓流产出）；
 * 未配置本地 embedding 服务时向量数为 0 → info.reason = "no_vectors"，调用方退化词表判定。
 */
import {
    SEMANTIC_MARGIN_THRESHOLD,
    SEMANTIC_MIN_SIM,
    SEMANTIC_SAMPLE_ROWS,
    buildSemanticPrototypes,
    isSensitiveContent,
    semanticPrototypesReady,
    semanticVerdict,
    type SemanticPrototypes,
    type SemanticVerdict,
} from '@mf/shared'
import { currentUserId } from '../../db/tenancy'
import type { Store } from '../../db/store'

/** 原型缓存窗口：60s（词表 / 向量集合在秒级不变，margin 判定无需逐轮重建） */
const PROTOTYPE_TTL_MS = 60_000

/** 不可用原因（体检页如实展示，不隐藏语义层是否生效） */
export type SemanticIndexReason = 'ready' | 'no_vectors' | 'insufficient_seeds'

export interface SensitiveSemanticLayerInfo {
    /** 语义闸是否可用（两侧原型齐备） */
    available: boolean
    reason: SemanticIndexReason
    threshold: number
    minSim: number
    /** 参与原型构建的敏感种子数（词表命中且已有向量） */
    sensitiveCount: number
    /** 参与原型构建的普通种子数（未命中且已有向量） */
    normalCount: number
    /** 覆盖率分子/分母（同一口径，供页面写「已覆盖 X/Y」） */
    embedded: number
    eligible: number
}

const prototypeCache = new Map<string, { at: number; protos: SemanticPrototypes; db: unknown }>()

/** 语义闸判定面（出网闸只依赖这个接口，不 import 本类——避免 services 间循环依赖） */
export interface SensitiveSemanticJudge {
    judge(bookmarkId: string): SemanticVerdict | null
    /** 体检页展示的层状态（出网闸不需要，故可选） */
    info?(): SensitiveSemanticLayerInfo
}

export class SensitiveSemanticIndex implements SensitiveSemanticJudge {
    private protos: SemanticPrototypes | null = null

    constructor(
        private store: Store,
        private opts: { sampleRows?: number; threshold?: number; minSim?: number } = {},
    ) {}

    /** 原型按用户库缓存 60s；命中缓存不解析向量 */
    private prototypes(): SemanticPrototypes {
        if (this.protos) return this.protos
        const key = currentUserId()
        const cached = prototypeCache.get(key)
        // db 身份必须一起比对：同一 uid 可能指向不同库（测试环境重建 / 用户库重建），旧原型不能复用
        if (cached && cached.db === this.store.db && Date.now() - cached.at < PROTOTYPE_TTL_MS) {
            this.protos = cached.protos
            return this.protos
        }
        const sample = this.store.embeddedBookmarksSample(this.opts.sampleRows ?? SEMANTIC_SAMPLE_ROWS)
        const words = this.store.userSensitivePatterns()
        const protos = buildSemanticPrototypes(
            sample.map(r => ({
                vec: r.vec,
                // 标注口径 = 出网闸同一实现：词表命中即敏感种子（D102② 原则装在汇聚点）
                sensitive: isSensitiveContent(r.url_canonical, r.title, { words }),
            })),
        )
        prototypeCache.set(key, { at: Date.now(), protos, db: this.store.db })
        this.protos = protos
        return protos
    }

    info(): SensitiveSemanticLayerInfo {
        const p = this.prototypes()
        const { embedded, eligible } = this.store.countEmbeddedBookmarks()
        const ready = semanticPrototypesReady(p)
        const reason: SemanticIndexReason = ready
            ? 'ready'
            : p.sensitiveCount === 0 && p.normalCount === 0
              ? 'no_vectors'
              : 'insufficient_seeds'
        return {
            available: ready,
            reason,
            threshold: this.opts.threshold ?? SEMANTIC_MARGIN_THRESHOLD,
            minSim: this.opts.minSim ?? SEMANTIC_MIN_SIM,
            sensitiveCount: p.sensitiveCount,
            normalCount: p.normalCount,
            embedded,
            eligible,
        }
    }

    /** 单条判定：无该条向量（未向量化 / 私密 / 已转资料）→ null，调用方按无信号处理 */
    judge(bookmarkId: string): SemanticVerdict | null {
        const protos = this.prototypes()
        if (!semanticPrototypesReady(protos)) return null
        const emb = this.store.getBookmarkEmbedding(bookmarkId)
        if (!emb || emb.vec.length === 0) return null
        return semanticVerdict(emb.vec, protos, {
            threshold: this.opts.threshold,
            minSim: this.opts.minSim,
        })
    }
}
