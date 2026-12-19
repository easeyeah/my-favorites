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
import type { ChatMessage } from '@mf/ai/llm-client'
import { currentUserId } from '../../db/tenancy'
import { readingImages, readingMarkdown } from '../materials/reading-images'
import { readingVision } from '../materials/reading-vision'
import type { Pipeline } from '../pipeline'
import { bookmarkGate } from '../sensitive/sensitive'

/** 提纯状态（查看路由据此决定：等待页 / 原文+失败提示 / 直接干净版） */
export type ContentCleanState =
    | { state: 'clean' }
    | { state: 'inflight' }
    | { state: 'failed'; reason: string }
    | { state: 'raw' }

/** 进程内状态（重启即清——重开资料页会重新触发，幂等落库无害） */
const cleanKey = (id: string) => JSON.stringify([currentUserId(), id])
const MAX_CONCURRENT_CLEANS = 2 // 资料预览为按需增强，限制同时在途的模型请求。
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
        if (inFlight.has(cleanKey(bookmarkId))) return { state: 'inflight' }
        const failure = failures.get(cleanKey(bookmarkId))
        if (failure && Date.now() - failure.at < FAILURE_TTL_MS) return { state: 'failed', reason: failure.reason }
        if (failure) failures.delete(cleanKey(bookmarkId))
        const cache = this.store.getCache(bookmarkId)
        const clean = (cache?.l2_clean_text as string | null) ?? ''
        if (clean.trim()) return { state: 'clean' }
        return { state: 'raw' }
    },

    /** 触发提纯（fire-and-forget；in-flight 去重防连击/防刷新风暴） */
    startContentClean(this: Pipeline, bookmarkId: string, force = false): void {
        if (inFlight.has(cleanKey(bookmarkId))) return
        if (inFlight.size >= MAX_CONCURRENT_CLEANS) {
            failures.set(cleanKey(bookmarkId), { reason: '其他资料正在整理，请稍后重试', at: Date.now() })
            return
        }
        failures.delete(cleanKey(bookmarkId))
        inFlight.add(cleanKey(bookmarkId))
        void this.runContentClean(bookmarkId, force)
    },

    async runContentClean(this: Pipeline, bookmarkId: string, force = false): Promise<void> {
        try {
            const cache = this.store.getCache(bookmarkId)
            const clean = (cache?.l2_clean_text as string | null) ?? ''
            if (clean.trim() && !force) return // 幂等：已提纯
            const raw = ((cache?.l2_text as string | null) ?? '').trim()
            if (raw.length < 40) {
                failures.set(cleanKey(bookmarkId), { reason: '本条资料没有足够的已存全文', at: Date.now() })
                return
            }
            const bm = this.store.getBookmark(bookmarkId)
            if (!bm) {
                failures.set(cleanKey(bookmarkId), { reason: '资料不存在', at: Date.now() })
                return
            }
            // 红线②：送模型前同一道出网闸（敏感词/私密/隐私域，与摘要同闸不例外）
            const gateReason = bookmarkGate(this.store)(bm)
            if (gateReason) {
                failures.set(cleanKey(bookmarkId), { reason: '隐私策略不允许将本条内容发送到模型', at: Date.now() })
                return
            }
            if (!this.serverDecide('call_model', bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed) {
                failures.set(cleanKey(bookmarkId), { reason: '隐私策略不允许将本条内容发送到模型', at: Date.now() })
                return
            }
            const llm = this.llmFor('summarize')
            if (!llm) {
                failures.set(cleanKey(bookmarkId), { reason: '未配置 AI 模型', at: Date.now() })
                return
            }
            console.log(`[clean] 调用模型: bookmark=${bookmarkId} rawLen=${raw.length}`)
            const revision = this.store.privacyRevision()
            const { prompt, candidates } = readingImages(raw.slice(0, MAX_CLEAN_INPUT))
            const visionEnabled = !!process.env.MATERIAL_VISION_MODEL && llm.model === process.env.MATERIAL_VISION_MODEL &&
                llm.baseUrl === process.env.MATERIAL_VISION_BASE_URL
            const stillAllowed = () => {
                const current = this.store.getBookmark(bookmarkId)
                return !!current && !bookmarkGate(this.store)(current) && this.store.privacyRevision() === revision &&
                    this.serverDecide('call_model', current.url_raw, { isPrivateBookmark: current.is_private === 1 }).allowed &&
                    this.store.getCache(bookmarkId)?.l2_text === cache?.l2_text
            }
            const images = visionEnabled ? await readingVision(this, candidates, stillAllowed) : []
            if (!stillAllowed()) throw Error('正文或隐私策略已变化，请重新整理')
            const messages: ChatMessage[] = [
                {
                    role: 'system',
                    content:
                        [
                            '你是资料正文提纯助手，同时负责重新编排阅读版。把用户提供的网页正文作为来源资料，去除导航、页脚、广告等无关内容。',
                            '先判断各部分分别在解释概念、指导操作、展示数据还是讲述经过，再为各部分选择适合的结构。同一篇文章可以组合自然段、小节、步骤、表格、引用、代码和配图。把散落的同主题内容归到一处，保留操作依赖、叙事时间线、事实、数值和限制条件。',
                            '教程：从原文提取先决条件，再按执行顺序组织步骤。简短连续动作使用 Markdown 有序列表；需要配图或代码的复杂步骤各用一个三级标题，把对应示例紧跟在该步骤说明后。',
                            '接口参考、参数说明或多方案对比：可比较的字段、条件和值用 Markdown 表格；命令和请求响应示例单列。叙事或论述适合连续阅读时保留自然段；长文按实际主题分节，短文可直接成段。以上是排版选择，按原文内容决定。',
                            '只输出重排后的 Markdown 正文。使用 ## 和 ### 标出实际章节，页面自带一级标题和目录。原文无相应材料时省去对应小节，避免编造摘要、结论、注意事项和重复说明。原文明确的警告或例外放在相关步骤旁，可用引用块。',
                            '代码、命令、JSON、请求响应示例使用带语言的围栏，保留原有缩进、空行、字符串和注释。',
                            '原文中的〔配图编号〕是可选插图。保留解释正文、步骤或图表的图片，每个编号独占一段，紧跟引用它的内容。去掉头像、推荐、分享和推广图。教程以 Logo 或二维码为示例时保留。图片、图注和编号均来自原文。',
                            '保留网盘链接、下载地址、提取码及 Mirrored 链接等资源信息，地址与提取码逐字保留。',
                        ].join('\n'),
                },
                { role: 'user', content: candidates.length ? JSON.stringify({
                    article: prompt,
                    figures: candidates.map(({ id, alt, referenced, noise }) => ({ id, alt, referenced, noise })),
                }) : prompt },
            ]
            let cleaned: string
            try {
                cleaned = await llm.chat(messages, { temperature: 0.2, images })
            } catch (err) {
                const detail = String(err)
                if (!images.length || !/HTTP 400\b/.test(detail) || !/(unsupported|not support)[^|]{0,60}(image|vision)|(image|vision)[^|]{0,60}(unsupported|not support)/i.test(detail) || !stillAllowed()) throw err
                console.warn('[reading-images] model rejected visual input; using paragraph context')
                cleaned = await llm.chat(messages, { temperature: 0.2 })
            }
            const text = readingMarkdown(cleaned, candidates).trim()
            if (cleaned.replace(/〔配图\d+〕/g, '').trim().length < MIN_CLEAN_LENGTH || text.length < prompt.length * 0.05) {
                failures.set(cleanKey(bookmarkId), { reason: '模型未返回有效正文', at: Date.now() })
                return
            }
            if (!stillAllowed() || this.store.getCache(bookmarkId)?.l2_clean_text !== cache?.l2_clean_text) throw Error('正文或隐私策略已变化，请重新整理')
            if (text !== clean.trim()) this.store.setContentCleanText(bookmarkId, text)
            failures.delete(cleanKey(bookmarkId))
        } catch (err) {
            failures.set(cleanKey(bookmarkId), { reason: `整理失败：${String(err).slice(0, 100)}`, at: Date.now() })
        } finally {
            inFlight.delete(cleanKey(bookmarkId))
        }
    },
}
