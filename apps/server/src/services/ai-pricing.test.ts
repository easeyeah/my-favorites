import { describe, expect, it, beforeEach } from 'vitest'
import {
    _resetAiPricingForTest,
    extractRatesFromLitellmJson,
    initAiPricing,
    isLocalFreeModel,
    quoteUsage,
    resolveModelRate,
    SEED_MODEL_PRICES,
    microsToUsd,
    usdToCny,
} from './ai-pricing'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

describe('ai-pricing D192', () => {
    beforeEach(() => {
        _resetAiPricingForTest()
        initAiPricing(mkdtempSync(path.join(os.tmpdir(), 'mf-price-')))
    })

    it('extractRatesFromLitellmJson 跳过 sample_ 与非法行', () => {
        const rates = extractRatesFromLitellmJson({
            sample_spec: { input_cost_per_token: 1 },
            'deepseek/deepseek-chat': { input_cost_per_token: 2.8e-7, output_cost_per_token: 4.2e-7 },
            bad: { foo: 1 },
        })
        expect(rates['deepseek/deepseek-chat']?.input).toBe(2.8e-7)
        expect(rates.sample_spec).toBeUndefined()
        expect(rates.bad).toBeUndefined()
    })

    it('种子表覆盖 providers 常见模型', () => {
        expect(SEED_MODEL_PRICES['deepseek-chat']).toBeTruthy()
        expect(SEED_MODEL_PRICES['qwen-plus']).toBeTruthy()
        const r = resolveModelRate('deepseek-chat')
        expect(r?.source).toBe('seed')
        expect(r!.inputPerToken).toBeGreaterThan(0)
    })

    it('去前缀与本地免费', () => {
        expect(isLocalFreeModel('mock-chat')).toBe(true)
        expect(isLocalFreeModel('llama3', 'http://localhost:11434/v1')).toBe(true)
        expect(isLocalFreeModel('deepseek-chat', 'https://api.deepseek.com/v1')).toBe(false)
        const local = quoteUsage({
            model: 'ollama-qwen',
            baseUrl: 'http://127.0.0.1:11434/v1',
            promptTokens: 100,
            completionTokens: 50,
            kind: 'chat',
        })
        expect(local.costUsdMicros).toBe(0)
        expect(local.priceSource).toBe('local_free')
    })

    it('微美元计价与 CNY 参考', () => {
        // 钉死上海工作日高峰，避免 D193 空闲半价干扰基准价断言
        const q = quoteUsage({
            model: 'deepseek-chat',
            promptTokens: 1_000_000,
            completionTokens: 0,
            kind: 'chat',
            at: new Date('2026-03-16T02:00:00.000Z'), // 上海周一 10:00
        })
        expect(q.costUsdMicros).not.toBeNull()
        expect(q.priceBand).toBe('peak')
        const usd = microsToUsd(q.costUsdMicros)
        expect(usd).toBeCloseTo(SEED_MODEL_PRICES['deepseek-chat']!.input * 1_000_000, 6)
        expect(usdToCny(1)).toBe(7.2)
    })

    it('未收录模型费用为 null', () => {
        const q = quoteUsage({
            model: 'totally-unknown-model-xyz',
            promptTokens: 10,
            completionTokens: 5,
            kind: 'chat',
        })
        expect(q.costUsdMicros).toBeNull()
        expect(q.priceSource).toBeNull()
    })
})
