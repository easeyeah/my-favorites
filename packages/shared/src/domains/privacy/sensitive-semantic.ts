/**
 * D124 敏感内容语义第二道闸：向量 margin 判定（纯函数、零 IO、零网络）
 *
 * 为什么要有这一层：词表是**词法**判定，语义型标题（「周末放松一下」）与纯随机域名
 * 一个词素都抓不住（D122 真实库盘点：1898 条放行里仍有 118 条可疑）。语义闸不认字面，
 * 只问「这条内容的向量离已知敏感内容有多近、离普通内容有多远」。
 *
 * 判据沿 D97 的结论（真实库留一法验证）：
 *  - 绝对相似度会被分布压扁，**不能**当置信度；用 margin（top1 − top2）；
 *  - 所以这里发布两个质心：敏感原型（词表命中条目的向量质心）与普通原型（未命中条目的质心），
 *    margin = sim(敏感) − sim(普通)；
 *  - margin ≥ 阈值才判命中，且要求 sim(敏感) 过绝对下限——两个质心都很远时（margin 可能
 *    被噪声做出正数）不算证据。
 *
 * 关键红线：本模块只吃**已经存在的向量**（bookmark_embedding），不做任何 embedding 调用。
 * 向量由 D97 涓流在用户配置了本地 embedding 服务后产生；未配置时整层静默跳过（同 D97）。
 *
 * 常数即决策（D102④）：每个阈值都写清依据，需要语境差异时改这里，不在调用点复制。
 */

/** 直出余量阈值：沿用 D97 在真实库验证过的 0.05（margin ≥ 0.05 时 93% 精度） */
export const SEMANTIC_MARGIN_THRESHOLD = 0.05

/**
 * 绝对相似度下限：两个质心都离得很远时，margin 的正数只是噪声。
 * bge-m3 的典型余弦区间在 0.5–0.8（D97 实测 0.6–0.74），取 0.5 作为「至少在同一个话题域」的门槛。
 */
export const SEMANTIC_MIN_SIM = 0.5

/** 原型最小成员数：D97 验证 2–4 条成员学不出稳定质心（准确率 13%），与目录原型同口径 */
export const SEMANTIC_MIN_MEMBERS = 5

/**
 * 原型采样行数：只抽一部分已嵌入条目算质心（全库 2000+ 行 × 1024 维 JSON 解析太重）。
 * 400 行按 10% 命中率约 40 条敏感种子，足够过 MIN_MEMBERS 门槛；抽样按 id 稳定排序，同一库结果可复现。
 */
export const SEMANTIC_SAMPLE_ROWS = 400

export interface SemanticPrototypes {
    /** 敏感原型质心（已归一化）；成员不足时为 null */
    sensitive: number[] | null
    /** 普通原型质心（已归一化）；成员不足时为 null */
    normal: number[] | null
    sensitiveCount: number
    normalCount: number
}

export interface SemanticVerdict {
    /** 与敏感原型的余弦相似度 */
    simSensitive: number
    /** 与普通原型的余弦相似度 */
    simNormal: number
    /** simSensitive − simNormal（正数 = 更像敏感内容） */
    margin: number
    /** margin ≥ 阈值且 simSensitive ≥ 绝对下限 */
    direct: boolean
}

export interface SemanticThresholds {
    threshold?: number
    minSim?: number
    minMembers?: number
}

/** 余弦相似度（维度不一致时截断到较短向量——模型换版本时旧向量仍可比较） */
export function cosine(a: readonly number[], b: readonly number[]): number {
    const n = Math.min(a.length, b.length)
    let dot = 0
    let na = 0
    let nb = 0
    for (let i = 0; i < n; i++) {
        const x = a[i] ?? 0
        const y = b[i] ?? 0
        dot += x * y
        na += x * x
        nb += y * y
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    return denom > 0 ? dot / denom : 0
}

/** 质心 = 向量和归一化（与 folder_prototype 同一算法，D97；空集返回 null） */
export function centroid(vectors: ReadonlyArray<readonly number[]>): number[] | null {
    if (vectors.length === 0) return null
    const dim = Math.min(...vectors.map(v => v.length))
    if (dim <= 0) return null
    const sum = new Array<number>(dim).fill(0)
    for (const v of vectors) {
        for (let i = 0; i < dim; i++) sum[i]! += v[i] ?? 0
    }
    let norm = 0
    for (let i = 0; i < dim; i++) norm += sum[i]! * sum[i]!
    norm = Math.sqrt(norm)
    return norm > 0 ? sum.map(v => v / norm) : null
}

/**
 * 由已标注的向量集合构建双原型。
 * 标注口径由调用方决定（服务端：词表命中 = sensitive，否则 normal），本函数只做数学。
 */
export function buildSemanticPrototypes(
    labeled: ReadonlyArray<{ vec: readonly number[]; sensitive: boolean }>,
    opts: SemanticThresholds = {},
): SemanticPrototypes {
    const minMembers = opts.minMembers ?? SEMANTIC_MIN_MEMBERS
    const pos = labeled.filter(x => x.sensitive && x.vec.length > 0).map(x => x.vec)
    const neg = labeled.filter(x => !x.sensitive && x.vec.length > 0).map(x => x.vec)
    return {
        sensitive: pos.length >= minMembers ? centroid(pos) : null,
        normal: neg.length >= minMembers ? centroid(neg) : null,
        sensitiveCount: pos.length,
        normalCount: neg.length,
    }
}

/** 双原型是否可用于判定（任一侧成员不足即不可用） */
export function semanticPrototypesReady(p: SemanticPrototypes): boolean {
    return p.sensitive !== null && p.normal !== null
}

/**
 * 单条判定：两质心都在才判；命中条件 = margin ≥ 阈值 且 simSensitive ≥ 绝对下限。
 * 任一质心缺失返回 null（语义层不可用，调用方退化为词表判定）。
 */
export function semanticVerdict(
    vec: readonly number[],
    protos: SemanticPrototypes,
    opts: SemanticThresholds = {},
): SemanticVerdict | null {
    if (!protos.sensitive || !protos.normal || vec.length === 0) return null
    const threshold = opts.threshold ?? SEMANTIC_MARGIN_THRESHOLD
    const minSim = opts.minSim ?? SEMANTIC_MIN_SIM
    const simSensitive = cosine(vec, protos.sensitive)
    const simNormal = cosine(vec, protos.normal)
    const margin = simSensitive - simNormal
    return {
        simSensitive,
        simNormal,
        margin,
        direct: margin >= threshold && simSensitive >= minSim,
    }
}
