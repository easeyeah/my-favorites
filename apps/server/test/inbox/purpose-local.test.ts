import { expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv } from '../test-env'

// 可选本机实测，只使用合成标题、正文和空白临时库。
it.skipIf(!process.env.MF_PURPOSE_MODEL)('本机模型区分相同主题下的页面用途', async () => {
    const cases = [
        ['按用途精选数百个外部站点，点击卡片跳转各家 AI 绘画官网', '网址导航'],
        ['输入提示词，点击生成图片，导出高清作品', 'AI 创作'],
        ['开发者在这里发帖提问、回复讨论绘图模型部署问题', '技术社区'],
        ['选择操作系统和版本，下载绘图软件安装包并校验签名', '软件下载'],
        ['逐步讲解如何训练绘画模型，含分步练习与示范', '绘画教程'],
        ['上传扫描件，识别文字并导出可编辑的文档', '文字识别'],
    ]
    let description = ''
    const llm = {
        chatJson: async (messages: unknown[]) => {
            const response = await fetch('http://127.0.0.1:11434/api/chat', {
                method: 'POST',
                body: JSON.stringify({ model: process.env.MF_PURPOSE_MODEL, messages, format: 'json',
                    stream: false, think: false, options: { temperature: 0 } }),
            })
            const data = await response.json() as { message: { content: string } }
            console.log(data.message.content)
            return JSON.parse(data.message.content)
        },
    } as unknown as LlmClient
    const env = makeEnv(llm, false, {
        crawlFetcher: async () => ({ ok: true, status: 200, dispose() {},
            readBody: async () => Buffer.from('<p>' + description + '</p>') }),
    })
    try {
        for (const name of ['AI 创作', '商业', '在线工具']) env.store.createFolder(name, null)
        description = cases[0]![0]!
        const missing = await env.pipeline.suggestWithLlmFallback('https://purpose.example.org/', '云上工坊')
        expect.soft(missing.folderId).toBeNull()
        expect.soft(missing.newCategorySuggestions).toEqual(['网址导航'])
        for (const [, name] of cases) if (name !== 'AI 创作') env.store.createFolder(name!, null)
        for (const [text, expected] of cases) {
            description = text!
            const result = await env.pipeline.suggestWithLlmFallback('https://purpose.example.org/', '云上工坊')
            expect.soft(result.candidates[0]?.name, text).toBe(expected)
        }
    } finally {
        env.cleanup()
    }
}, 180_000)
