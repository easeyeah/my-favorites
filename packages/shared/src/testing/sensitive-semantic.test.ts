/**
 * D124 敏感内容语义第二道闸（纯本地数学，零网络零模型）。
 *
 * 覆盖：
 *  1. 余弦：同向 = 1、正交 = 0、维度不一致截断；
 *  2. 质心：向量和归一化，空集 null，模长为 0 返回 null；
 *  3. 双原型：成员不足（<5）一侧为 null，两侧齐备才 ready；
 *  4. 判定：margin（敏感 − 普通）≥ 阈值 且绝对相似度过下限才 direct；
 *  5. 反例：两个质心都远（相似度低）时 margin 再大也不判——噪声不被当证据。
 */
import { describe, expect, it } from 'vitest'
import {
    SEMANTIC_MARGIN_THRESHOLD,
    SEMANTIC_MIN_SIM,
    buildSemanticPrototypes,
    centroid,
    cosine,
    semanticPrototypesReady,
    semanticVerdict,
} from '../domains/privacy/sensitive-semantic'

describe('D124 语义第二道闸', () => {
    it('余弦：同向 / 正交 / 反向量 / 维度不一致截断', () => {
        expect(cosine([1, 0], [1, 0])).toBeCloseTo(1)
        expect(cosine([1, 0], [0, 1])).toBeCloseTo(0)
        expect(cosine([1, 0], [-1, 0])).toBeCloseTo(-1)
        expect(cosine([1, 0, 9, 9], [1, 0])).toBeCloseTo(1)
        expect(cosine([], [1, 0])).toBe(0)
    })

    it('质心：归一化、空集 null、全零向量 null', () => {
        expect(centroid([])).toBeNull()
        expect(
            centroid([
                [0, 0],
                [0, 0],
            ]),
        ).toBeNull()
        const c = centroid([
            [1, 1],
            [1, 1],
        ])!
        expect(c).toHaveLength(2)
        expect(Math.hypot(...c)).toBeCloseTo(1)
    })

    it('双原型：任一侧成员少于 5 → 该侧为 null，ready=false', () => {
        const seed = (n: number, sensitive: boolean, vec: number[]) =>
            Array.from({ length: n }, () => ({ vec, sensitive }))
        const fourPos = buildSemanticPrototypes([...seed(4, true, [1, 0]), ...seed(5, false, [0, 1])])
        expect(fourPos.sensitive).toBeNull()
        expect(fourPos.sensitiveCount).toBe(4)
        expect(semanticPrototypesReady(fourPos)).toBe(false)

        const both = buildSemanticPrototypes([...seed(5, true, [1, 0]), ...seed(5, false, [0, 1])])
        expect(semanticPrototypesReady(both)).toBe(true)
        expect(both.sensitiveCount).toBe(5)
        expect(both.normalCount).toBe(5)
    })

    it('判定：敏感侧显著更近 → direct；普通侧更近 → 不判', () => {
        const protos = buildSemanticPrototypes([
            ...Array.from({ length: 5 }, () => ({ vec: [1, 0] as number[], sensitive: true })),
            ...Array.from({ length: 5 }, () => ({ vec: [0, 1] as number[], sensitive: false })),
        ])
        expect(semanticPrototypesReady(protos)).toBe(true)

        const risky = semanticVerdict([0.98, 0.2], protos)!
        expect(risky.simSensitive).toBeGreaterThan(risky.simNormal)
        expect(risky.margin).toBeGreaterThanOrEqual(SEMANTIC_MARGIN_THRESHOLD)
        expect(risky.simSensitive).toBeGreaterThanOrEqual(SEMANTIC_MIN_SIM)
        expect(risky.direct).toBe(true)

        const benign = semanticVerdict([0.2, 0.98], protos)!
        expect(benign.margin).toBeLessThan(0)
        expect(benign.direct).toBe(false)
    })

    it('绝对下限：两个质心都远时 margin 为正也不判（噪声不是证据）', () => {
        // 三维：敏感轴 e1、普通轴 e2，条目几乎只落在第三个方向 → 与两者都近乎正交
        const protos = {
            sensitive: [1, 0, 0],
            normal: [0, 1, 0],
            sensitiveCount: 5,
            normalCount: 5,
        }
        const v = semanticVerdict([0.02, 0.01, 0.999], protos)!
        expect(v.margin).toBeGreaterThan(0)
        expect(v.simSensitive).toBeLessThan(SEMANTIC_MIN_SIM)
        expect(v.direct).toBe(false)
    })

    it('质心缺失：语义层不可用（返回 null，调用方退化词表）', () => {
        const protos = buildSemanticPrototypes([
            ...Array.from({ length: 5 }, () => ({ vec: [1, 0] as number[], sensitive: true })),
        ])
        expect(semanticVerdict([1, 0], protos)).toBeNull()
        expect(semanticVerdict([], protos)).toBeNull()
    })
})
