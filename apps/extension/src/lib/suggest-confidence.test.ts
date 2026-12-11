/** D142 B：popup 默认选中置信门槛（回归锁——低置信不替用户做主） */
import { describe, expect, it } from 'vitest'
import { isConfidentCandidate, pickDefaultFolderId, SUGGEST_DEFAULT_CONFIDENCE } from './suggest-confidence'

describe('D142 suggest-confidence：默认选中门槛', () => {
    it('门槛 = 0.6，服务端兜底 cap 0.5 天然落在门槛之下', () => {
        expect(SUGGEST_DEFAULT_CONFIDENCE).toBe(0.6)
        expect(isConfidentCandidate({ confidence: 0.5 })).toBe(false)
    })

    it('isConfidentCandidate：边界含等号，缺失/空值不置信', () => {
        expect(isConfidentCandidate({ confidence: 0.6 })).toBe(true)
        expect(isConfidentCandidate({ confidence: 0.59 })).toBe(false)
        expect(isConfidentCandidate({ confidence: 0.9 })).toBe(true)
        expect(isConfidentCandidate({})).toBe(false)
        expect(isConfidentCandidate(null)).toBe(false)
        expect(isConfidentCandidate(undefined)).toBe(false)
    })

    it('pickDefaultFolderId：仅首选过阈才默认选中', () => {
        expect(pickDefaultFolderId([{ folderId: 'a', confidence: 0.9 }])).toBe('a')
        expect(pickDefaultFolderId([{ folderId: 'a', confidence: 0.6 }])).toBe('a')
        // qwmkv.com 事故形态：兜底「其他」被 cap 到 0.5 → 不默认
        expect(pickDefaultFolderId([{ folderId: 'catch-all', confidence: 0.5 }])).toBe('')
        expect(pickDefaultFolderId([{ folderId: 'a', confidence: 0.45 }])).toBe('')
        expect(pickDefaultFolderId([])).toBe('')
        expect(pickDefaultFolderId(undefined)).toBe('')
        expect(pickDefaultFolderId(null)).toBe('')
    })

    it('pickDefaultFolderId：只看首选（次选高置信不顶替——排序是服务端职责）', () => {
        expect(
            pickDefaultFolderId([
                { folderId: 'low', confidence: 0.5 },
                { folderId: 'high', confidence: 0.9 },
            ]),
        ).toBe('')
    })
})