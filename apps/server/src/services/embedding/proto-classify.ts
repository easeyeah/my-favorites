/**
 * D97 原型分类纯函数：余弦相似度 + margin（top1−top2）置信度闸。
 *
 * 验证结论（决策记录 D97，真实库 2101 条留一法）：
 *  - 绝对相似度对错难分（分布压扁 0.6–0.74），不能当置信度；
 *  - margin ≥ 0.05 → 25% 覆盖 @93% 精度（细粒度，标题单输入）；
 *  - top-3 覆盖 73.5% → 候选缩圈（LLM 从 70 选 1 变 3 选 1）；
 *  - 成员 <5 的小目录原型学不出（准确率 13%）→ 不参与直出。
 */

export interface PrototypeEntry {
    folderId: string
    /** 目录名（注入 prompt 用） */
    name: string
    /** 完整路径（注入 prompt 用，如「B 开发 / B02 后端」） */
    path: string
    vec: number[]
    memberCount: number
}

export interface ProtoMatch {
    folderId: string
    name: string
    path: string
    sim: number
}

export interface ProtoVerdict {
    /** 相似度降序（已裁到 topN） */
    top: ProtoMatch[]
    /** top1 − top2；候选 <2 时为 null（无判别证据，不可直出） */
    margin: number | null
    /** margin ≥ 阈值且候选 ≥2 且双方成员数达标 */
    direct: boolean
}

export interface ClassifyOptions {
    /** 直出最小成员数（默认 5——验证 2-4 条成员目录准确率仅 13%） */
    minMembers?: number
    /** margin 阈值（默认 0.05，pref 可覆盖） */
    threshold?: number
    /** 返回候选数（默认 3） */
    topN?: number
}

/** 严格排除：私人收藏（与 D94 落点约束同口径；系统收纳盒在 SQL 侧已排除） */
export function isExcludedPrototype(name: string): boolean {
    return name === '私人收藏'
}

export function cosine(a: number[], b: number[]): number {
    const n = Math.min(a.length, b.length)
    let dot = 0
    let na = 0
    let nb = 0
    for (let i = 0; i < n; i++) {
        dot += a[i]! * b[i]!
        na += a[i]! * a[i]!
        nb += b[i]! * b[i]!
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    return denom > 0 ? dot / denom : 0
}

export function classifyByPrototypes(
    vec: number[],
    prototypes: PrototypeEntry[],
    opts: ClassifyOptions = {},
): ProtoVerdict {
    const minMembers = opts.minMembers ?? 5
    const threshold = opts.threshold ?? 0.05
    const topN = opts.topN ?? 3
    const ranked = prototypes
        .filter(p => p.memberCount >= minMembers)
        .map(p => ({ folderId: p.folderId, name: p.name, path: p.path, sim: cosine(vec, p.vec) }))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, Math.max(topN, 2))
    const margin = ranked.length >= 2 ? ranked[0]!.sim - ranked[1]!.sim : null
    return {
        top: ranked.slice(0, topN),
        margin,
        direct: margin !== null && margin >= threshold,
    }
}
