import { describe, expect, it } from 'vitest'
import { cosineSimilarity } from '../index'

/** 收口前的两份原公式（回归锁：比特级一致，防浮点运算顺序漂移翻越阈值） */
function legacyZero(a: number[], b: number[]): number {
    if (!a.length || !b.length || a.length !== b.length) return 0
    let dot = 0,
        normA = 0,
        normB = 0
    for (let i = 0; i < a.length; i++) {
        dot += a[i]! * b[i]!
        normA += a[i]! * a[i]!
        normB += b[i]! * b[i]!
    }
    return normA && normB ? dot / Math.sqrt(normA * normB) : 0
}
function legacyTruncate(a: number[], b: number[]): number {
    const n = Math.min(a.length, b.length)
    let dot = 0,
        na = 0,
        nb = 0
    for (let i = 0; i < n; i++) {
        dot += a[i]! * b[i]!
        na += a[i]! * a[i]!
        nb += b[i]! * b[i]!
    }
    const denom = Math.sqrt(na) * Math.sqrt(nb)
    return denom > 0 ? dot / denom : 0
}

describe('cosineSimilarity（D137① 收口：双维度策略显式命名）', () => {
    const vectors: Array<[number[], number[]]> = [
        [[1, 2, 3], [4, 5, 6]],
        [[1, 0], [0, 1]],
        [[0.13, 0.71, 0.29, 0.55], [0.62, 0.11, 0.87, 0.34]],
        [[1, 2, 3, 4, 5], [2, 4, 6]], // 维度不一致
        [[0, 0, 0], [1, 2, 3]], // 零向量
        [[], []],
        [[1], []],
    ]

    it('zero 策略（缺省）：与 learning 原公式比特级一致；维度不一致 → 0', () => {
        for (const [a, b] of vectors) {
            expect(cosineSimilarity(a, b)).toBe(legacyZero(a, b))
            expect(cosineSimilarity(a, b, 'zero')).toBe(legacyZero(a, b))
        }
        expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0)
    })

    it('truncate 策略：与 proto-classify/sensitive-semantic 原公式比特级一致', () => {
        for (const [a, b] of vectors) {
            expect(cosineSimilarity(a, b, 'truncate')).toBe(legacyTruncate(a, b))
        }
        // 维度不一致截断到较短向量（模型换版本旧向量仍可比较）
        expect(cosineSimilarity([1, 0, 9], [1, 0], 'truncate')).toBe(1)
    })

    it('基本性质：同向=1、正交=0、零向量/空=0、对称', () => {
        expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBe(1)
        expect(cosineSimilarity([1, 0], [0, 1])).toBe(0)
        expect(cosineSimilarity([0, 0], [1, 2])).toBe(0)
        expect(cosineSimilarity([], [1, 2])).toBe(0)
        const a = [0.3, 0.7, 0.1]
        const b = [0.9, 0.2, 0.4]
        expect(cosineSimilarity(a, b)).toBe(cosineSimilarity(b, a))
        expect(cosineSimilarity(a, b, 'truncate')).toBe(cosineSimilarity(b, a, 'truncate'))
    })
})
