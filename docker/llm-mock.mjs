// llm-mock —— 可脚本化的 OpenAI 兼容 mock（技术方案 §8.1）
// 日常开发与 CI 用：零 token 成本、结果确定。支持 /v1/chat/completions（含 SSE 流）与 /v1/models
import http from 'node:http'

const PORT = 8080

/** 确定性分类 mock：按域名关键词返回固定分类，便于断言 */
function mockClassify(messages) {
    const content = messages.map(m => String(m.content)).join('\n')
    if (/github|gitlab/i.test(content)) return { category: '开发', confidence: 0.95 }
    if (/bilibili|youtube/i.test(content)) return { category: '视频', confidence: 0.9 }
    if (/bank/i.test(content)) return { category: '财务', confidence: 0.92 }
    return { category: '未分类', confidence: 0.4 }
}

/** D133 popup 自动建议回退形态：candidates + freeSuggestion（与 suggestWithLlmFallback 契约一致） */
function mockSuggest(messages) {
    const { category } = mockClassify(messages)
    return {
        candidates: [{ category, confidence: 0.9 }],
        freeSuggestion: { primary: category, subcategory: 'mock 子类', tags: ['mock'], confidence: 0.8 },
    }
}

function sse(res, id, model, content) {
    const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({
            id,
            object: 'chat.completion.chunk',
            choices: [{ delta, finish_reason: finish }],
        })}\n\n`
    res.write(chunk({ role: 'assistant' }))
    res.write(chunk({ content }))
    res.write(chunk({}, 'stop'))
    res.write('data: [DONE]\n\n')
    res.end()
}

const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => (body += d))
    req.on('end', () => {
        const url = new URL(req.url, 'http://localhost')
        if (url.pathname === '/v1/models') {
            res.writeHead(200, { 'content-type': 'application/json' })
            return res.end(
                JSON.stringify({
                    data: [
                        { id: 'mock-chat', object: 'model' },
                        { id: 'mock-embedding', object: 'model' },
                    ],
                }),
            )
        }
        if (url.pathname.endsWith('/chat/completions')) {
            const payload = body ? JSON.parse(body) : {}
            const messages = payload.messages ?? []
            console.log(`[llm-mock] chat req: sys=${String(messages.find(m => m.role === 'system')?.content ?? '').slice(0, 16)} msgs=${messages.length}`)
            // suggest 回退的 system prompt 含「书签分类助手」标记，按形态分流
            const isSuggest = messages.some(m => String(m.content).includes('书签分类助手'))
            // D162 正文提纯（纯文本输出，非 JSON）：确定性伪提纯——剔除常见噪音行 + 自标注演示字样
            const isClean = messages.some(m => String(m.content).includes('正文提纯助手'))
            if (isClean) {
                const input = messages.findLast(m => m.role === 'user')?.content ?? ''
                let raw = Array.isArray(input) ? input[0]?.text ?? '' : input
                if (raw.startsWith('{"article":')) {
                    try { raw = JSON.parse(raw).article ?? raw } catch { /* ordinary source text */ }
                }
                console.log(`[llm-mock] clean request: system=${messages.find(m => m.role === 'system')?.content.slice(0, 20)} userLen=${raw.length}`)
                const noise = /(首页|登录|注册|版权|©|copyright|导航|菜单|页脚|搜索|关注|扫码|订阅|广告|跳转|返回顶部|分享到|复制给 LLM|问 AI|安装 Skill|文档是否有帮助|Powered By)/i
                // 句级过滤（真实提取常是单行巨段）：按句读切分，丢噪音句与超短句，其余按段重组
                const segments = raw
                    .split(/(?<=[。！？；])\s*/)
                    .map(x => x.trim())
                    .filter(Boolean)
                const kept = segments.filter(x => !noise.test(x) && x.length > 3)
                const deduped = kept.filter((x, i) => i === 0 || x !== kept[i - 1])
                const content = `【llm-mock 提纯演示】以下为确定性伪提纯结果（接入真实模型后以模型输出为准）：\n\n${deduped.join('\n')}`
                console.log(`[llm-mock] clean response: len=${content.length} prefix=${content.startsWith('【llm-mock 提纯演示】')} deduped=${deduped.length}`)
                const id = `mock-clean-${Date.now()}`
                res.writeHead(200, { 'content-type': 'application/json' })
                return res.end(
                    JSON.stringify({
                        id,
                        object: 'chat.completion',
                        model: 'mock-chat',
                        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                    }),
                )
            }
            const result = isSuggest ? mockSuggest(messages) : mockClassify(messages)
            // 纯 JSON（chatJson 只认 JSON/代码块；旧 MOCK:: 前缀真实客户端解析不了，D133 撤掉）
            const content = JSON.stringify(result)
            const id = `mock-${Date.now()}`
            if (payload.stream) {
                res.writeHead(200, { 'content-type': 'text/event-stream' })
                return sse(res, id, 'mock-chat', content)
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            return res.end(
                JSON.stringify({
                    id,
                    object: 'chat.completion',
                    model: 'mock-chat',
                    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                }),
            )
        }
        if (url.pathname.endsWith('/embeddings')) {
            res.writeHead(200, { 'content-type': 'application/json' })
            return res.end(
                JSON.stringify({
                    data: [{ embedding: new Array(8).fill(0.1), object: 'embedding' }],
                    usage: { prompt_tokens: 0, total_tokens: 0 },
                }),
            )
        }
        res.writeHead(404).end()
    })
})

server.listen(PORT, () => console.log(`[llm-mock] on http://localhost:${PORT}/v1`))
