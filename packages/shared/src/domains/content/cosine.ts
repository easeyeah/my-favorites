/**
 * D137①：余弦相似度唯一收口点（此前 4 份私有副本：proto-classify / learning predictor /
 * learning candidates / sensitive-semantic，维度不一致时行为不同——截断 vs 返 0）。
 *
 * 两种维度策略显式命名（常数即决策，D102④），各保留收口前的原公式，保证比特级零行为变更：
 * - 'zero'（缺省）：维度不一致 → 0。learning 近邻记忆语义——不同模型版本的向量不得混比。
 *   公式 sqrt(na*nb)（原 predictor/candidates 口径）。
 * - 'truncate'：截断到较短向量。原型分类/敏感语义语义——模型换版本时旧向量仍可比较（D97/D124）。
 *   公式 sqrt(na)*sqrt(nb)（原 proto-classify/sensitive-semantic 口径）。
 */
export type CosineDimPolicy = 'zero' | 'truncate'

export function cosineSimilarity(
    a: readonly number[],
    b: readonly number[],
    dimPolicy: CosineDimPolicy = 'zero',
): number {
    if (dimPolicy === 'zero' && a.length !== b.length) return 0
    const n = dimPolicy === 'truncate' ? Math.min(a.length, b.length) : a.length
    if (n === 0) return 0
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
    if (dimPolicy === 'truncate') {
        const denom = Math.sqrt(na) * Math.sqrt(nb)
        return denom > 0 ? dot / denom : 0
    }
    return na && nb ? dot / Math.sqrt(na * nb) : 0
}