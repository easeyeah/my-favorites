import { describe, expect, it } from 'vitest'
import { resolvePriceBand, toShanghaiClock } from './ai-pricing-windows'
import { quoteUsage, initAiPricing, _resetAiPricingForTest, SEED_MODEL_PRICES } from './ai-pricing'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

describe('ai-pricing-windows D193', () => {
    it('toShanghaiClock 解析上海时区', () => {
        // 2026-03-16 周一 10:00 UTC+8 = 02:00 UTC
        const at = new Date('2026-03-16T02:00:00.000Z')
        const c = toShanghaiClock(at)
        expect(c.ymd).toBe('2026-03-16')
        expect(c.weekday).toBe(1) // Mon
        expect(c.minutes).toBe(10 * 60)
    })

    it('DeepSeek 工作日上午为高峰，夜间为空闲半价', () => {
        const peakAt = new Date('2026-03-16T02:00:00.000Z') // 上海 10:00 周一
        const offAt = new Date('2026-03-16T16:00:00.000Z') // 上海 00:00 周二
        expect(resolvePriceBand('deepseek-chat', peakAt)).toMatchObject({
            band: 'peak',
            multiplier: 1,
        })
        expect(resolvePriceBand('deepseek-flash', offAt)).toMatchObject({
            band: 'offpeak',
            multiplier: 0.5,
        })
    })

    it('DeepSeek 周末与节假日全天空闲', () => {
        const sat = new Date('2026-03-14T02:00:00.000Z') // 上海周六 10:00
        expect(resolvePriceBand('deepseek-chat', sat).band).toBe('offpeak')
        const holiday = new Date('2026-10-01T02:00:00.000Z') // 国庆 10:00
        expect(resolvePriceBand('deepseek-chat', holiday).band).toBe('offpeak')
    })

    it('百炼千问夜间错峰 4 折', () => {
        const night = new Date('2026-03-16T16:30:00.000Z') // 上海 00:30
        const day = new Date('2026-03-16T04:00:00.000Z') // 上海 12:00
        expect(resolvePriceBand('qwen-plus', night)).toMatchObject({ band: 'offpeak', multiplier: 0.4 })
        expect(resolvePriceBand('qwen-max', day)).toMatchObject({ band: 'peak', multiplier: 1 })
    })

    it('GLM 按量无时段规则 → standard', () => {
        expect(resolvePriceBand('glm-4.7').band).toBe('standard')
        expect(resolvePriceBand('glm-4.7').multiplier).toBe(1)
    })

    it('quoteUsage 对 DeepSeek 空闲乘半', () => {
        _resetAiPricingForTest()
        initAiPricing(mkdtempSync(path.join(os.tmpdir(), 'mf-pw-')))
        const peak = quoteUsage({
            model: 'deepseek-chat',
            promptTokens: 1_000_000,
            completionTokens: 0,
            kind: 'chat',
            at: new Date('2026-03-16T02:00:00.000Z'),
        })
        const off = quoteUsage({
            model: 'deepseek-chat',
            promptTokens: 1_000_000,
            completionTokens: 0,
            kind: 'chat',
            at: new Date('2026-03-16T16:00:00.000Z'),
        })
        expect(peak.priceBand).toBe('peak')
        expect(off.priceBand).toBe('offpeak')
        expect(off.costUsdMicros!).toBe(Math.round((peak.costUsdMicros! ?? 0) * 0.5))
        expect(peak.costUsdMicros).toBe(
            Math.round(SEED_MODEL_PRICES['deepseek-chat']!.input * 1_000_000 * 1_000_000),
        )
    })
})
