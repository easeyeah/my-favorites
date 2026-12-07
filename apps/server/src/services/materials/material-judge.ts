/**
 * D100 资料内容判定内核（唯一实现）。
 *
 * 重写背景：判定曾是「material: boolean」一条 prompt、且在 scanOne / judgeAndMaterialize /
 * 整理任务 judgeSystem 三处各写一份（相似实现漂移，D99 同族教训）。收口为单一模块——
 * 两段结构化判定：①页面形态识别 ②按形态下「是否可独立阅读的内容」结论，输出带理由码，
 * 理由随判定缓存落库（content_cache.page_kind_reason，v21）——「为什么没转」可查。
 *
 * 不变的红线与原则：模型不可用/漏判 = 不判定（返回 null，绝不拿字数猜价值——D96 教训）；
 * 字数只做「抓没抓到正文」的物理事实；隐私 call_model 前置由调用方执行；判定缓存（正文指纹）
 * 防翻转由调用方读写，本模块不碰存储。
 */
import type { LlmClient } from '@mf/ai/llm-client'

/** 资料转化置信度闸（与整理任务 CONVERT_CONFIDENCE 同一口径的保守方向） */
export const MATERIAL_JUDGE_CONFIDENCE = 0.85

/** 每批送判条数（控制单次模型输出规模） */
export const JUDGE_BATCH_SIZE = 10

/**
 * 判定判据（形态识别 + 边界）。资料边界不扩（D100 拍板）：判据描述的是「可独立阅读的内容」
 * 这一产品定义（D64），repo/home/list/login/forum 是入口或内容壳——这是产品口径不是分类猜测；
 * 整理任务的 judgeSystem（资料判定 + 分类一次调用）复用本片段，防三处判据漂移。
 */
export const JUDGE_CRITERIA =
    '① 识别页面形态：article=文章/教程/报告等独立成篇的内容；doc=文档站的具体内容页；' +
    'repo=代码仓库页（README 只是项目说明，页面本体是文件列表与项目入口）；home=产品官网/工具首页；' +
    'list=列表/导航/搜索结果页；login=登录页；forum=论坛社区页；unknown=无法判断。\n' +
    '② 按形态下结论：article/doc 值得保存为资料 → material=true；repo/home/list/login/forum 是入口或内容壳 → material=false。' +
    '入口页即使文字量大（营销文案、特性列表、README、特性矩阵）也是入口，不是一篇可以独立阅读的内容。\n' +
    'material=true 时 confidence 表示判定把握（0 到 1），把握不足宁可低分（系统按 0.85 闸保守处理）。\n' +
    'material=false 时给 reason 码：repo_entry/home_entry/list_page/login_page/forum_page/ambiguous。'

export const CONTENT_PAGE_PROMPT =
    '你是网页资料判定助手，分两步判断每个网页能否作为「资料」长期保存（有独立完整内容、可脱离站点入口独立阅读、检索、引用的文章、教程、具体文档内容页、报告）：\n' +
    JUDGE_CRITERIA +
    '\n' +
    '只返回 JSON：{"results":[{"index":0,"kind":"article","material":true,"confidence":0.9,"reason":null}]}，必须覆盖每一个 index。'

export interface JudgeInput {
    id: string
    title: string
    url: string
    /** 正文（判定摘录取前 1200 字，控制 token） */
    text: string
}

/** 单条判定结论；reason=判定理由码（material=false 时由模型给出，落 page_kind_reason） */
export interface ParsedVerdict {
    material: boolean
    confidence: number
    kind: string
    reason: string | null
}

/**
 * 批量判定。返回与输入等长的数组；null = 该条未判定（模型不可用/调用失败/漏判），
 * 调用方不得把 null 当任何结论（不落判定缓存，下轮重问）。
 */
export async function judgeContentPages(
    llm: LlmClient | null,
    items: JudgeInput[],
): Promise<Array<ParsedVerdict | null>> {
    const out: Array<ParsedVerdict | null> = new Array(items.length).fill(null)
    if (!llm || items.length === 0) return out
    for (let i = 0; i < items.length; i += JUDGE_BATCH_SIZE) {
        const batch = items.slice(i, i + JUDGE_BATCH_SIZE)
        let raw: { results?: Array<Record<string, unknown>> } | null = null
        try {
            raw = await llm.chatJson<{ results?: Array<Record<string, unknown>> }>([
                { role: 'system', content: CONTENT_PAGE_PROMPT },
                {
                    role: 'user',
                    content: JSON.stringify(
                        batch.map((it, idx) => ({
                            index: idx,
                            title: it.title,
                            url: it.url,
                            excerpt: it.text.slice(0, 1200),
                        })),
                    ),
                },
            ])
        } catch (err) {
            console.warn('[material-judge] judge failed:', String(err).slice(0, 120))
            continue // 本批全部保持 null = 未判定
        }
        const results = Array.isArray(raw?.results) ? raw!.results! : []
        for (let j = 0; j < batch.length; j++) {
            // 按 index 字段对齐（模型可能漏答/乱序，位置不可靠——与既有 judgeAndMaterialize 同口径）
            const row = results.find(
                r => r && typeof r === 'object' && Number((r as Record<string, unknown>).index) === j,
            )
            const parsed = parseVerdict(row)
            if (parsed) out[i + j] = parsed
        }
    }
    return out
}

/** 容错解析单条回包：缺 kind/reason 时兼容旧形状（material+confidence）；结论缺失 = 未判定 */
export function parseVerdict(row: unknown): ParsedVerdict | null {
    if (!row || typeof row !== 'object') return null
    const r = row as Record<string, unknown>
    if (typeof r.material !== 'boolean') return null
    const confidence = Number(r.confidence ?? 0)
    if (!Number.isFinite(confidence)) return null
    const kind = typeof r.kind === 'string' && r.kind ? r.kind : 'unknown'
    const reason = typeof r.reason === 'string' && r.reason ? r.reason : null
    return { material: r.material, confidence, kind, reason }
}
