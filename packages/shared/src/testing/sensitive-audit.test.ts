/**
 * D123 敏感内容体检分档单测 —— 全部合成域名（*.example 族），不引用任何真实站点。
 * 分档动机：单信号必然误伤（正规摄影站的「写真」、正规工具的 .xyz），
 * 双信号 = 高置信、仅标题 = 中置信、仅 TLD = 低置信。
 */
import { describe, expect, it } from 'vitest'
import {
    AUDIT_SUSPICIOUS_TLDS,
    AUDIT_TITLE_TOKENS,
    auditSensitiveCandidate,
    REJECT_CACHE_VERSION,
} from '../domains/privacy/sensitive-audit'

describe('auditSensitiveCandidate：四档判定', () => {
    it('词表命中 → hit（host 或标题任一命中即算）', () => {
        expect(auditSensitiveCandidate('https://pornclips.example/', '随便什么标题').tier).toBe('hit')
        expect(auditSensitiveCandidate('https://docs.example/guide', '黑料不打烊', { words: ['黑料'] }).tier).toBe(
            'hit',
        )
        expect(auditSensitiveCandidate('https://pornclips.example/', '随便什么标题').signals[0]).toContain('词表')
    })

    it('标题词 + 可疑 TLD → high（双信号）', () => {
        const r = auditSensitiveCandidate('https://gallery-random.example.xyz/album', '福利 写真 合集')
        expect(r.tier).toBe('high')
        expect(r.score).toBe(3)
        expect(r.signals).toHaveLength(2)
    })

    it('仅标题词 → medium（正规写真/摄影站会误入）', () => {
        const r = auditSensitiveCandidate('https://photo-studio.example/gallery', '个人写真集')
        expect(r.tier).toBe('medium')
        expect(r.score).toBe(2)
    })

    it('仅可疑 TLD → low（噪音最大，默认不勾选）', () => {
        const r = auditSensitiveCandidate('https://notes.example.xyz/post/1', '如何配置构建流水线')
        expect(r.tier).toBe('low')
        expect(r.score).toBe(1)
    })

    it('无信号 → none', () => {
        expect(auditSensitiveCandidate('https://github.example/repo', 'TypeScript 类型体操').tier).toBe('none')
        expect(auditSensitiveCandidate('not a url', '无关标题').tier).toBe('none')
    })

    it('TLD 判定大小写无关（host 一律小写化）', () => {
        expect(auditSensitiveCandidate('https://SHOP.Example.XYZ/', '无关标题').tier).toBe('low')
    })
})

describe('分档常数（D102④ 常数即决策）', () => {
    it('标题词与可疑 TLD 词表非空且互不重复', () => {
        expect(AUDIT_TITLE_TOKENS.length).toBeGreaterThan(20)
        expect(AUDIT_SUSPICIOUS_TLDS.length).toBeGreaterThan(10)
        expect(new Set(AUDIT_TITLE_TOKENS).size).toBe(AUDIT_TITLE_TOKENS.length)
        expect(new Set(AUDIT_SUSPICIOUS_TLDS).size).toBe(AUDIT_SUSPICIOUS_TLDS.length)
        // 正常站点常用后缀不得收录（否则低档候选表被淹没）
        for (const tld of ['.com', '.cn', '.org', '.me', '.co']) {
            expect(AUDIT_SUSPICIOUS_TLDS).not.toContain(tld)
        }
    })

    it('拒收负缓存口径版本用于失效旧缓存', () => {
        expect(REJECT_CACHE_VERSION).toBe(1)
    })
})
