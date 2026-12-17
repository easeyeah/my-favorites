import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { LlmClient } from '@mf/ai/llm-client'
import http from 'node:http'
import { recordLlmUsageEvent } from '../../src/services/ai-usage'

describe('AI 用量 API（D192）', () => {
    let env: TestEnv
    let server: http.Server
    let port = 0

    beforeEach(async () => {
        server = http.createServer((req, res) => {
            let body = ''
            req.on('data', d => (body += d))
            req.on('end', () => {
                if ((req.url ?? '').includes('/chat/completions')) {
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(
                        JSON.stringify({
                            choices: [{ message: { content: 'pong' } }],
                            usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
                        }),
                    )
                    return
                }
                res.writeHead(404).end()
            })
        })
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
        port = (server.address() as { port: number }).port
        env = makeEnv()
    })

    afterEach(() => {
        vi.restoreAllMocks()
        env.cleanup()
        server.close()
    })

    it('record + GET 汇总按模型/按日', async () => {
        env.store.recordAiUsage({
            purpose: 'organize',
            kind: 'chat',
            model: 'deepseek-chat',
            promptTokens: 1000,
            completionTokens: 200,
            totalTokens: 1200,
            costUsdMicros: 500,
            priceSource: 'seed',
            priceBand: 'peak',
        })
        env.store.recordAiUsage({
            purpose: 'summarize',
            kind: 'chat',
            model: 'deepseek-chat',
            promptTokens: 500,
            completionTokens: 100,
            totalTokens: 600,
            costUsdMicros: 200,
            priceSource: 'seed',
            priceBand: 'offpeak',
        })
        const res = await env.app.request('/api/v1/settings/ai-usage?range=7d')
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
            summary: {
                calls: number
                totalTokens: number
                costUsd: number
                peakCalls: number
                offpeakCalls: number
            }
            byModel: Array<{ model: string; calls: number; peakCalls: number; offpeakCalls: number }>
            byDay: unknown[]
            priceCatalog: { modelCount: number }
            cnyPerUsd: number
            timeWindows: { rules: string[]; deepseekNow: string; note: string }
        }
        expect(body.summary.calls).toBe(2)
        expect(body.summary.totalTokens).toBe(1800)
        expect(body.summary.costUsd).toBeCloseTo(0.0007, 6)
        expect(body.summary.peakCalls).toBe(1)
        expect(body.summary.offpeakCalls).toBe(1)
        expect(body.byModel[0]?.model).toBe('deepseek-chat')
        expect(body.byModel[0]?.calls).toBe(2)
        expect(body.byModel[0]?.peakCalls).toBe(1)
        expect(body.byModel[0]?.offpeakCalls).toBe(1)
        expect(body.byDay.length).toBeGreaterThanOrEqual(1)
        expect(body.cnyPerUsd).toBe(7.2)
        expect(body.priceCatalog.modelCount).toBeGreaterThan(0)
        expect(body.timeWindows.rules.length).toBeGreaterThanOrEqual(2)
        expect(['peak', 'offpeak', 'standard']).toContain(body.timeWindows.deepseekNow)
    })

    it('LlmClient onUsage → 落库', async () => {
        const client = new LlmClient({
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: null,
            model: 'deepseek-chat',
            purpose: 'organize',
            onUsage: e => recordLlmUsageEvent(env.store, e),
        })
        await client.chat([{ role: 'user', content: 'hi' }])
        const report = env.store.aiUsageReport('7d')
        expect(report.summary.calls).toBe(1)
        expect(report.summary.promptTokens).toBe(12)
        expect(report.summary.completionTokens).toBe(3)
        expect(report.byModel[0]?.model).toBe('deepseek-chat')
    })

    it('POST 刷新价目在上游离线时返回可用 catalog', async () => {
        const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
        const res = await env.app.request('/api/v1/settings/ai-usage/prices/refresh', { method: 'POST' })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { ok: boolean; priceCatalog: { source: string } }
        expect(body.ok).toBe(true)
        expect(upstream).toHaveBeenCalled()
        expect(body.priceCatalog.source).toBeTruthy()
    })
})
