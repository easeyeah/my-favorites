import { describe, expect, it } from 'vitest'
import {
    SYNONYM_SUGGEST_MIN_SCORE,
    judgeFolderSynonym,
    nameSimilarity,
    normalizeFolderName,
    scoreFolderSynonym,
} from '../domains/organize/folder-synonym'

describe('normalizeFolderName（D156 名称归一唯一口径）', () => {
    it('剥编号前缀 + 去空白 + 大小写折叠', () => {
        expect(normalizeFolderName('B 开发')).toBe('开发')
        expect(normalizeFolderName('B01 开发')).toBe('开发')
        expect(normalizeFolderName('开发   ')).toBe('开发')
        expect(normalizeFolderName('AI   Tools')).toBe('aitools')
        // 语义前缀不剥（D98 口径）：「AI 工具」不是编号
        expect(normalizeFolderName('AI 工具')).toBe('ai工具')
    })
})

describe('judgeFolderSynonym（自动闸唯一判据：名称归一相等）', () => {
    it('编号前缀差异视为同名（AI 拟定新目录「开发」 vs 已有「B 开发」）', () => {
        expect(judgeFolderSynonym({ name: '开发' }, { name: 'B 开发' }).direct).toBe(true)
        expect(judgeFolderSynonym({ name: '开发' }, { name: 'B 开发' }).method).toBe('name')
        expect(judgeFolderSynonym({ name: 'AI 工具' }, { name: 'AI工具' }).direct).toBe(true)
        expect(judgeFolderSynonym({ name: 'Reading' }, { name: 'reading' }).direct).toBe(true)
    })

    it('语义相近但名称不同不直接命中（回测：语义阈值会误伤，不做自动判据）', () => {
        // 真实库里的近义对：硬件/智能硬件、前端/后端、工具/在线工具——都不自动合
        expect(judgeFolderSynonym({ name: '硬件' }, { name: '智能硬件' }).direct).toBe(false)
        expect(judgeFolderSynonym({ name: '前端' }, { name: '后端' }).direct).toBe(false)
        expect(judgeFolderSynonym({ name: '工具' }, { name: '在线工具' }).direct).toBe(false)
        expect(judgeFolderSynonym({ name: '设计灵感' }, { name: '平面' }).direct).toBe(false)
    })

    it('空名不命中', () => {
        expect(judgeFolderSynonym({ name: '' }, { name: '' }).direct).toBe(false)
        expect(judgeFolderSynonym({ name: '   ' }, { name: '' }).direct).toBe(false)
    })
})

describe('nameSimilarity（确定性 bigram，零出站零成本）', () => {
    it('包含关系给部分分；无关目录 0；归一后相同 1', () => {
        // bigram 对「X ⊂ Y」给 0.5 档部分分（硬件/智能硬件、工具/在线工具同型）——
        // 它区分不了「真近义」与「刻意保留的子类」，这正是语义信号只能进建议清单的原因
        expect(nameSimilarity('硬件', '智能硬件')).toBeGreaterThan(0.4)
        expect(nameSimilarity('软件', '软件开发')).toBeGreaterThan(0.4)
        // 无共享字 → 0
        expect(nameSimilarity('前端', '后端')).toBe(0)
        expect(nameSimilarity('购物', 'NAS 主机')).toBe(0)
        expect(nameSimilarity('B 开发', '开发')).toBe(1)
    })
})

describe('scoreFolderSynonym（只供建议排序，缺失分量权重重归一）', () => {
    it('名称同 + 无其他信号 → 分高于建议阈值', () => {
        const r = scoreFolderSynonym({ name: '开发' }, { name: 'B 开发' })
        expect(r.nameSim).toBe(1)
        expect(r.hostOverlap).toBeNull()
        expect(r.score).toBe(1)
        expect(r.score).toBeGreaterThanOrEqual(SYNONYM_SUGGEST_MIN_SCORE)
    })

    it('域名重叠参与打分（Java↔WCF 反例：内容源重叠不等于同义，只能拉部分分）', () => {
        const r = scoreFolderSynonym(
            { name: 'Java', sharedHosts: 2, hostUnion: 3 },
            { name: 'WCF', sharedHosts: 2, hostUnion: 3 },
        )
        expect(r.hostOverlap).toBeCloseTo(2 / 3)
        // 名似 0 → 加权后低于「名称同」的场景，但高于无任何信号
        expect(r.score).toBeGreaterThan(0)
        expect(r.score).toBeLessThan(1)
    })

    it('全无信号 → 0', () => {
        expect(scoreFolderSynonym({ name: '购物' }, { name: 'NAS 主机' }).score).toBe(0)
    })
})
