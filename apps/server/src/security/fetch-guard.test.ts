/** D101：抓取预算按语境分级——后台保守、显式放宽（核心引擎参数，不做站点特判） */
import { describe, expect, it } from 'vitest'
import { crawlBudget } from './fetch-guard'

describe('crawlBudget（抓取预算分级）', () => {
    it('background：后台涓流保守预算（500KB / 25s，D70 口径不变）', () => {
        expect(crawlBudget('background')).toEqual({ maxBytes: 500_000, timeoutMs: 10_000, totalTimeoutMs: 25_000 })
    })

    it('explicit：用户显式单条动作放宽预算（5MB / 45s，大页不再卡死）', () => {
        const b = crawlBudget('explicit')
        expect(b.maxBytes).toBe(5 * 1024 * 1024)
        expect(b.totalTimeoutMs).toBe(45_000)
        expect(b.maxBytes).toBeGreaterThan(crawlBudget('background').maxBytes)
    })
})
