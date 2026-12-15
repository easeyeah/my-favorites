/**
 * D162 正文提纯（AI 内容清洗）域方法组（partial-class，this: Pipeline；D130/D140 模式）。
 *
 * 用户拍板（D162）：查看文档时处理，等一会没关系，且 AI 处理过程必须视觉可见——
 * 查看路由在无提纯版时渲染「AI 提纯中」等待页（自动刷新）并触发本清洗，完成后同一页签
 * 自动变成干净核心内容版；导出（md/zip）优先用提纯版、缺失回退原文，不做现场清洗（费用）。
 *
 * 费用与幂等：每条资料至多一次模型调用（落 content_cache.l2_clean_text 即缓存）；
 * 进程内 in-flight 去重 + 失败原因记录（人话提示在查看页展示，重开资料页可重试）。
 * 隐私红线②：送模型前 serverDecide('call_model') + bookmarkGate（敏感词/私密/隐私域），
 * 与摘要同一道闸（D127），拒绝原因进查看页提示。
 */
import type { Pipeline } from '../pipeline'
import { bookmarkGate } from '../sensitive/sensitive'

/** 提纯状态（查看路由据此决定：等待页 / 原文+失败提示 / 直接干净版） */
export type ContentCleanState =
    | { state: 'clean' }
    | { state: 'inflight' }
    | { state: 'failed'; reason: string }
    | { state: 'raw' }

/** 进程内状态（重启即清——重开资料页会重新触发，幂等落库无害） */
const inFlight = new Set<string>()
const failures = new Map<string, { reason: string; at: number }>()
/** 失败记录保留 10 分钟：期间重开查看页直接展示原文+提示，不再空转重试 */
const FAILURE_TTL_MS = 10 * 60_000

/** 提纯输出下限：模型返回过短视为无效（防「好的」「空白」类垃圾输出覆盖正文） */
const MIN_CLEAN_LENGTH = 50
/** 送模型的正文字符上限（与 capture 截断同口径） */
const MAX_CLEAN_INPUT = 20_000

export const cleanMethods = {
    /** 查看路由用：该条资料的提纯状态（raw = 可触发） */
    contentCleanState(this: Pipeline, bookmarkId: string): ContentCleanState {
        if (inFlight.has(bookmarkId)) return { state: 'inflight' }
        const failure = failures.get(bookmarkId)
        if (failure && Date.now() - failure.at < FAILURE_TTL_MS) return { state: 'failed', reason: failure.reason }
        if (failure) failures.delete(bookmarkId)
        const cache = this.store.getCache(bookmarkId)
        const clean = (cache?.l2_clean_text as string | null) ?? ''
        if (clean.trim()) return { state: 'clean' }
        return { state: 'raw' }
    },

    /** 触发提纯（fire-and-forget；in-flight 去重防连击/防刷新风暴） */
    startContentClean(this: Pipeline, bookmarkId: string): void {
        if (inFlight.has(bookmarkId)) return
        inFlight.add(bookmarkId)
        void this.runContentClean(bookmarkId).catch(err => {
            failures.set(bookmarkId, { reason: `模型调用失败：${String(err).slice(0, 80)}`, at: Date.now() })
        })
    },

    async runContentClean(this: Pipeline, bookmarkId: string): Promise<void> {
        try {
            const cache = this.store.getCache(bookmarkId)
            const clean = (cache?.l2_clean_text as string | null) ?? ''
            if (clean.trim()) return // 幂等：已提纯
            const raw = ((cache?.l2_text as string | null) ?? '').trim()
            if (raw.length < 40) {
                failures.set(bookmarkId, { reason: '本条资料没有足够的已存全文', at: Date.now() })
                return
            }
            const bm = this.store.getBookmark(bookmarkId)
            if (!bm) {
                failures.set(bookmarkId, { reason: '资料不存在', at: Date.now() })
                return
            }
            // 红线②：送模型前同一道出网闸（敏感词/私密/隐私域，与摘要同闸不例外）
            const gateReason = bookmarkGate(this.store)(bm)
            if (gateReason) {
                failures.set(bookmarkId, { reason: '隐私策略不允许将本条内容发送到模型', at: Date.now() })
                return
            }
            if (!this.serverDecide('call_model', bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed) {
                failures.set(bookmarkId, { reason: '隐私策略不允许将本条内容发送到模型', at: Date.now() })
                return
            }
            const llm = this.llmFor('summarize')
            if (!llm) {
                failures.set(bookmarkId, { reason: '未配置 AI 模型', at: Date.now() })
                return
            }
            console.log(`[clean] 调用模型: bookmark=${bookmarkId} rawLen=${raw.length}`)
            const cleaned = await llm.chat(
                [
                    {
                        role: 'system',
                        content:
                            '你是资料正文提纯助手。用户会给出网页提取的正文文本，其中可能混有导航菜单、页头页尾、广告、登录提示、版权声明等噪音。' +
                            '请输出提纯后的核心正文：去掉所有与正文无关的噪音，完整保留正文的事实信息与段落顺序；' +
                            '不总结、不改写、不增删事实；只输出提纯后的正文本身，不要任何前后缀说明。' +
                            '以标准 Markdown 格式输出：小节标题用 ## / ###（按层级，不要输出一级标题 #）；' +
                            '代码、命令、JSON、请求/响应示例用 ``` 围栏包裹并在围栏后标注语言（如 ```json、```bash、```javascript）；' +
                            '并列条目每行以 - 开头；参数/字段等表格信息还原为 Markdown 表格（表头行 + |---| 分隔行）；' +
                            'URL 原样保留不要改写；关键词强调可用 **粗体**。正文中 ![说明](URL) 形式的插图标记是内容的一部分，原样保留（不要删除图片、不要改写 URL）。' +
                            '特别地：网盘链接、下载地址、提取码、 Mirrored 链接等是资源类资料的核心价值，即使看起来像广告也必须原样保留（Markdown 链接格式）。',
                    },
                    { role: 'user', content: raw.slice(0, MAX_CLEAN_INPUT) },
                ],
                { temperature: 0.2 },
            )
            const text = cleaned.trim()
            if (text.length < MIN_CLEAN_LENGTH || text.length < raw.length * 0.05) {
                failures.set(bookmarkId, { reason: '模型未返回有效正文', at: Date.now() })
                return
            }
            this.store.setContentCleanText(bookmarkId, text)
            failures.delete(bookmarkId)
        } finally {
            inFlight.delete(bookmarkId)
        }
    },
}
