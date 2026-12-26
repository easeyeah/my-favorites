import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { isLlmContentModeration, LlmClient, LlmUnavailableError, llmFromEnv, parseUsageBlock } from './llm-client'
import http from 'node:http'

// 本地起一个最小 HTTP 桩，测客户端而非网络
let server: http.Server
const PORT = 18099

beforeAll(async () => {
    server = http.createServer((req, res) => {
        let body = ''
        req.on('data', d => (body += d))
        req.on('end', () => {
            const url = new URL(req.url ?? '/', 'http://localhost')
            if (url.pathname.endsWith('/chat/completions')) {
                const payload = JSON.parse(body || '{}')
                if (payload.messages?.[0]?.content === 'echo-content') {
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(payload.messages.at(-1).content) } }] }))
                    return
                }
                if (payload.messages?.[0]?.content === 'boom') {
                    res.writeHead(500).end()
                    return
                }
                // D43：模拟供应商内容审核拒收（OpenAI 兼容 envelope，带机器码）
                if (payload.messages?.[0]?.content === 'moderation-boom') {
                    res.writeHead(400, { 'content-type': 'application/json' })
                    res.end(
                        JSON.stringify({
                            error: {
                                code: 'data_inspection_failed',
                                type: 'invalid_request_error',
                                message: 'Content material may contain inappropriate content',
                            },
                        }),
                    )
                    return
                }
                // 无 JSON envelope 的网关错误（纯文本 502 之类）
                if (payload.messages?.[0]?.content === 'plain-boom') {
                    res.writeHead(502, { 'content-type': 'text/plain' })
                    res.end('Upstream blocked by content moderation policy')
                    return
                }
                // D133：回显请求体 temperature，验证透传
                if (payload.messages?.[0]?.content === 'echo-temperature') {
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(
                        JSON.stringify({
                            choices: [
                                {
                                    message: {
                                        role: 'assistant',
                                        content: JSON.stringify({ temperature: payload.temperature ?? null }),
                                    },
                                },
                            ],
                        }),
                    )
                    return
                }
                const content =
                    payload.response_format?.type === 'json_object'
                        ? '```json\n{"category":"开发"}\n```' // 模拟真实 LLM 的 markdown 包裹
                        : 'plain text'
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(
                    JSON.stringify({
                        choices: [{ message: { role: 'assistant', content } }],
                        usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
                    }),
                )
                return
            }
            res.writeHead(404).end()
        })
    })
    await new Promise<void>(r => server.listen(PORT, r))
})

afterAll(async () => {
    server.close()
})

const client = new LlmClient({
    baseUrl: `http://localhost:${PORT}/v1`,
    apiKey: 'test',
    model: 'mock',
})

describe('LlmClient', () => {
    it('chat 返回补全内容', async () => {
        const out = await client.chat([{ role: 'user', content: 'hello' }])
        expect(out).toBe('plain text')
    })

    it('图文使用一次 chat 请求，图片与对应编号相邻', async () => {
        const dataUrl = 'data:image/png;base64,AA=='
        const body = await client.chat([{ role: 'system', content: 'echo-content' }, { role: 'user', content: '教程' }], {
            images: [{ label: '配图1', dataUrl }],
        })
        expect(JSON.parse(body)).toEqual([
            { type: 'text', text: '教程' }, { type: 'text', text: '配图1' }, { type: 'image_url', image_url: { url: dataUrl } },
        ])
    })

    it('D192：parseUsageBlock + onUsage 回调', async () => {
        expect(parseUsageBlock(undefined).usageMissing).toBe(true)
        expect(parseUsageBlock({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 })).toEqual({
            promptTokens: 1,
            completionTokens: 2,
            totalTokens: 3,
            usageMissing: false,
        })
        const events: unknown[] = []
        const c = new LlmClient({
            baseUrl: `http://localhost:${PORT}/v1`,
            apiKey: 'test',
            model: 'mock',
            purpose: 'organize',
            onUsage: e => events.push(e),
        })
        await c.chat([{ role: 'user', content: 'hello' }])
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
            kind: 'chat',
            purpose: 'organize',
            promptTokens: 7,
            completionTokens: 2,
            totalTokens: 9,
            usageMissing: false,
        })
    })


    it('D213：onAttempt 记录成功/拒绝/故障的结果与耗时', async () => {
        const attempts: Array<{ outcome: string; durationMs: number; promptTokens?: number }> = []
        const c = new LlmClient({
            baseUrl: `http://localhost:${PORT}/v1`,
            apiKey: 'test',
            model: 'mock',
            purpose: 'organize',
            onAttempt: e =>
                attempts.push({
                    outcome: e.outcome,
                    durationMs: e.durationMs,
                    promptTokens: e.usage?.promptTokens,
                }),
        })
        await c.chat([{ role: 'user', content: 'hello' }])
        await c.chat([{ role: 'user', content: 'moderation-boom' }]).catch(() => undefined)
        await c.chat([{ role: 'user', content: 'boom' }]).catch(() => undefined)
        expect(attempts.map(a => a.outcome)).toEqual(['success', 'rejected', 'error'])
        expect(attempts[0]!.promptTokens).toBe(7)
        expect(attempts.every(a => Number.isFinite(a.durationMs) && a.durationMs >= 0)).toBe(true)
    })

    it('chatJson 容忍 markdown 代码块包裹', async () => {
        const out = await client.chatJson<{ category: string }>([{ role: 'user', content: 'hello' }])
        expect(out.category).toBe('开发')
    })

    it('D133：temperature 透传到请求体，未传不带字段', async () => {
        const withTemp = await client.chatJson<{ temperature: number | null }>(
            [{ role: 'user', content: 'echo-temperature' }],
            { temperature: 0.1 },
        )
        expect(withTemp.temperature).toBe(0.1)
        const without = await client.chatJson<{ temperature: number | null }>([
            { role: 'user', content: 'echo-temperature' },
        ])
        expect(without.temperature).toBeNull()
    })

    it('HTTP 错误 → LlmUnavailableError', async () => {
        await expect(client.chat([{ role: 'user', content: 'boom' }])).rejects.toThrow(LlmUnavailableError)
    })

    it('D43：审核类 400 → 错误体带机器码，isLlmContentModeration 为真', async () => {
        const err = await client
            .chat([{ role: 'user', content: 'moderation-boom' }])
            .then(() => null)
            .catch((e: unknown) => e)
        expect(err).toBeInstanceOf(LlmUnavailableError)
        expect((err as LlmUnavailableError).message).toContain('data_inspection_failed')
        expect(isLlmContentModeration(err)).toBe(true)
    })

    it('D43：纯文本网关错误也可识别审核措辞', async () => {
        const err = await client
            .chat([{ role: 'user', content: 'plain-boom' }])
            .then(() => null)
            .catch((e: unknown) => e)
        expect(isLlmContentModeration(err)).toBe(true)
    })

    it('D43：普通 500 故障不算审核（不误触隔离）', async () => {
        const err = await client
            .chat([{ role: 'user', content: 'boom' }])
            .then(() => null)
            .catch((e: unknown) => e)
        expect(err).toBeInstanceOf(LlmUnavailableError)
        expect(isLlmContentModeration(err)).toBe(false)
    })

    it('不可达端点 → LlmUnavailableError（不裸抛 fetch 错误）', async () => {
        const bad = new LlmClient({ baseUrl: 'http://localhost:1/v1', apiKey: null, model: 'x' })
        await expect(bad.chat([{ role: 'user', content: 'hi' }])).rejects.toThrow(LlmUnavailableError)
    })
})

describe('llmFromEnv', () => {
    it('地址或模型名缺一则返回 null', () => {
        expect(llmFromEnv({})).toBeNull()
        expect(llmFromEnv({ LLM_BASE_URL: 'http://127.0.0.1:11434/v1' })).toBeNull()
        expect(llmFromEnv({ LLM_MODEL: 'qwen2.5:7b' })).toBeNull()
    })

    it('地址和模型名齐全时创建客户端', () => {
        const client = llmFromEnv({
            LLM_BASE_URL: 'http://127.0.0.1:11434/v1',
            LLM_MODEL: 'qwen2.5:7b',
        })
        expect(client).toBeInstanceOf(LlmClient)
    })
})
