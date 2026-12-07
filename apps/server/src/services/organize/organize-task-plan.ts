/**
 * D92 目录整理任务 · 规划内核（《书签目录自动整理重设计》§5）
 *
 *  ① 先按内容发现主题——首轮不给旧目录名（旧结构是参考不是答案），跨批用已归纳的主题名保持一致；
 *  ② 合并同义主题，生成最多两层的分类树；
 *  ③ 最后才与旧目录做语义映射：语义与粒度都合适才复用（按稳定目录 ID），否则新建——
 *     候选是**库内任意目录**而不限于来源子树（D94：用户「所有目录都可以是目标」）；与来源目录主题无关、
 *     库内又没有合适目录的主题新建**顶级**目录，不再硬塞进来源目录；
 *  ④ 内容资料另走一路：用途判定 → 正文取证（已授权缓存 / 受控补抓）→ 内容型判定 → 资料分类；
 *  ⑤ 每条来源收藏恰有一个明确判断：move / convert / keep / fail / skip——不把「模型没给结果」当作「无需调整」；
 *  ⑥ 范围（D110）：目录整理的来源是所选目录及全部后代；整库整理（scope=library）的来源是全库有效书签——
 *     没有来源目录，新建的一级目录由模型指定建在某个现有目录之下（under），确属全新领域才建顶级；超上限降级而不整次失败。
 *
 * 这里只做判断、不落库：提交（事务、守卫、计数）在 organize-task.ts 的运行器内完成。
 * 模型调用闸、停止检查、进度说明由运行器通过 PlanHost 注入。
 */
import {
    MATERIAL_ARTICLE_MIN_TEXT,
    PRIVATE_FOLDER_NAME,
    canonicalizeUrl,
    classifyByRules,
    classifyMaterialKind,
    matchFolderByCodePrefix,
    matchFolderExact,
    stripFolderCodePrefix,
} from '@mf/shared'
import { JUDGE_CRITERIA } from '../materials/material-judge'
import { rejectFingerprintOf, runWithIsolation } from './llm-isolation'
import { sha256Text } from '../../security/hash'
import {
    classifyByPrototypes,
    isExcludedPrototype,
    type PrototypeEntry,
    type ProtoVerdict,
} from '../embedding/proto-classify'
import type { BookmarkRow, OrganizeTaskItemRow, OrganizeTaskRow, OrganizeTaskScope, Store } from '../../db/store'

/**
 * D121：单次主题发现的条目上限（60 = 调用次数减半——同样 token 量级下省每次调用的固定开销；
 * 模型上下文预算内，输出 JSON 长度随条数线性增长仍在 PLAN_LLM_TIMEOUT_MS 内）。
 */
export const PLAN_BATCH = 60
/** D121 主题结论缓存版本：归纳提示词/主题语义变化时 +1，旧缓存自然失效 */
export const TOPIC_CACHE_VERSION = 1
/** D125 整理大类体系：顶层大类数量（用户可在预览里调；prefs 存默认 8） */
export const ORGANIZE_CATEGORY_COUNT_DEFAULT = 8
export const ORGANIZE_CATEGORY_COUNT_MIN = 5
export const ORGANIZE_CATEGORY_COUNT_MAX = 15
/** D125 大类承接条数低于此值 → 并入最接近的大类，避免顶级碎片 */
export const TAXONOMY_MIN_CATEGORY_ITEMS = 10
/** D125 大类骨架版本：提示词/语义变化时 +1，旧骨架自然失效 */
export const TAXONOMY_VERSION = 3
/**
 * D126：模型漏答主题按词元重叠补全时，至少命中 2 个词元才认。
 * 防止「资源」「工具」这类泛词把无关主题误挂到大类；不满足则仍进未归类。
 */
export const TAXONOMY_FALLBACK_MIN_OVERLAP = 2
/**
 * D125 全新分类模式下「新建目录至少承接 10 条」——用户拍板。
 * 与 prefer-existing 的 MIN_NEW_FOLDER_ITEMS=3 分级：旧行为与存量测试零漂移。
 */
export const MIN_NEW_FOLDER_ITEMS_FRESH = 10
/** 内容型判定批量（只送标题/网址/正文前 1200 字） */
const JUDGE_BATCH = 10
/** move 初始门槛：既有与新目录同标准（待隔离样本验证的产品默认，不代表准确率） */
export const MOVE_CONFIDENCE = 0.8
/**
 * D120 全新分类模式的移动门槛：0.6——fresh 的目的就是脱离旧结构（用户拍板「目录太多」），
 * 低置信条目若「保留原位」会让旧目录永远清不空、新旧两套并存；反正停在「待评估」，
 * 逐条 👍👎 是最后一道关，激进落点 + 人工复核 = D113 循环的本意。已有目录优先模式仍用 0.8。
 */
export const MOVE_CONFIDENCE_FRESH = 0.6
/** convert 更保守：资料用途与分类均须明确 */
export const CONVERT_CONFIDENCE = 0.85
/** 防失控上限（不是生成目标）：新目录节点 / 新资料分类路径 */
export const MAX_NEW_FOLDERS = 64
export const MAX_CATEGORIES = 64
/**
 * D110 整库范围的上限：来源是全库（条目数是一个目录的几十倍），沿用目录级上限会把一次整库整理直接判死。
 * 超出时不整次失败——保留承接最多的目录，其余条目保留原位并说明（见 ⑤）。
 */
export const MAX_NEW_FOLDERS_LIBRARY = 128
export const MAX_CATEGORIES_LIBRARY = 256
const TOPIC_NAME_MAX = 12
/** D121 主题结论指纹：缓存版本 | 模型 | 标题 | 规范 URL——标题/网址相同的条目主题结论必然一致 */
const topicFingerprintOf = (title: string, url: string, model: string): string =>
    sha256Text([`v${TOPIC_CACHE_VERSION}`, model, title.trim(), url].join('\n'))
const CATEGORY_LEVEL_MAX = 20
const MAX_TOPIC_SAMPLE = 4
/** 映射时附带的现有目录上限（顶级目录与来源子树优先，其后按书签数降序；其余目录走确定性同名匹配兜底） */
const MAX_MAPPING_FOLDERS = 200
/** D94：单次任务新建顶级目录的数量闸（防一次整理在根级铺出一排目录；超出部分保留原位并说明） */
export const MAX_NEW_TOP_FOLDERS = 8
/**
 * D120 顶级数量闸按语境分级：全新分类（已有目录优先=关）的顶层就是分类结构本身——
 * 20 个承接充分的顶层对 2000 条量级可导航；已有目录优先模式沿用 8（在既有结构内做整理，不宜根级铺排）。
 * 超出仍按承接数降序截断（条目保留原位并说明）。
 * D125：上限与「大类数量」上限对齐（15）——硬闸不再是设计目标，大类的数量由体系决定。
 */
export const MAX_NEW_TOP_FOLDERS_FRESH = 15
/**
 * D95：新目录的最少承接条数——无论建在来源目录下还是顶级。一个目录一条书签等于没整理，
 * 还把用户的目录树切碎；不足成组的小主题优先并入更宽的主题或复用现有目录，否则保留原位。
 * 复用现有目录不受此限（把一条书签放进含义相符的现有目录是合理的）。
 */
export const MIN_NEW_FOLDER_ITEMS = 3

const VAGUE_TOPICS = new Set([
    '其他',
    '杂项',
    '未分类',
    '工具',
    '常用',
    '收藏',
    '书签',
    '分类',
    '暂定',
    'misc',
    'other',
    'unknown',
])
const VAGUE_CATEGORY = new Set(['文章', '资料', '其他', '未分类', '内容', '网页', 'article', 'other'])

/** D128：主题名的确定性同义归一（只并真正等义的说法；不做语义猜测） */
const TOPIC_ALIASES: Record<string, string> = {
    web前端: '前端开发',
    web前端开发: '前端开发',
    前端: '前端开发',
    网络爬虫: '数据采集',
    爬虫: '数据采集',
    数据抓取: '数据采集',
    网页抓取: '数据采集',
    ui组件库: '组件库',
    ui组件: '组件库',
    在线工具与服务: '在线工具',
    设计软件: '设计工具',
    设计工具与服务: '设计工具',
    图片处理: '图像处理',
    图像处理库: '图像处理',
    语料库: '数据资源',
    数据集: '数据资源',
    行业数据: '数据资源',
    技术教程: '编程学习',
    技术书籍: '编程学习',
    技术学习: '编程学习',
    求职: '招聘',
    兼职: '招聘',
    远程办公: '招聘',
    专利: '知识产权',
    商标: '知识产权',
    卫星遥感: '卫星遥感',
    遥感: '卫星遥感',
    二手交易: '二手',
    闲置: '二手',
    广告投放: '推广',
    营销推广: '推广',
    投放: '推广',
}

/** D128：高信号主题的确定性大类归属——模型把它们分错时按此纠偏，仍由大类编排聚合，不做逐站点特判 */
const TOPIC_CATEGORY_HINT: Record<string, string> = {
    数据资源: '人工智能与数据',
    图像处理: '技术开发',
    编程学习: '技术开发',
    知识产权: '商业服务',
    图床: '云与网络',
    卫星遥感: '科技与硬件',
    二手: '电商',
    推广: '电商',
    招聘: '生活服务',
}

/** D128：大类边界指南——不是硬编码目录，是给模型的领域覆盖清单与正反例 */
const TAXONOMY_DOMAIN_GUIDE: Array<{ name: string; boundary: string }> = [
    {
        name: '技术开发',
        boundary:
            '编程、框架、部署、开发工具、博客/文档/代码托管；图像处理库/算法归图像处理，编程教程/技术书归编程学习；图表归设计',
    },
    {
        name: '人工智能与数据',
        boundary: 'AI 产品/模型、数据接口、数据采集；语料库/数据集/行业数据查询归数据资源；纯硬件归科技与硬件',
    },
    {
        name: '设计与创作',
        boundary: '设计资源（素材/图标/模板/图库）与设计工具（生成器/转换器/编辑器）分开；图表/可视化归图表可视化',
    },
    { name: '电商', boundary: '购物、二手/闲置、电商推广/投放、发卡/虚拟商品；企业服务与知识产权不算电商' },
    { name: '商业服务', boundary: '企业服务、专利/商标（知识产权）、行业解决方案/咨询；与电商交易分开' },
    { name: '安全', boundary: '网络安全、攻防、漏洞、安全资讯/厂商/工具；不得归入社区与资讯' },
    {
        name: '学习教育',
        boundary: '学校课程、考试、语言、教材、知识百科；编程教程/技术书归技术开发/编程学习，不归本类',
    },
    { name: '云与网络', boundary: '云服务、云存储、图床、网络加速/代理、CDN、域名' },
    { name: '资源与工具', boundary: '资源导航、网盘资源、在线问卷/翻译等通用工具；专业设计工具归设计与创作' },
    { name: '娱乐休闲', boundary: '影视、音乐、游戏、趣味站点、社交娱乐' },
    {
        name: '生活服务',
        boundary:
            '政务、医疗、出行、缴费；招聘/兼职/远程办公归招聘子类（本库量少不单独立大类）；行业数据查询归数据资源',
    },
    { name: '社区与资讯', boundary: '论坛、新闻媒体、资讯聚合；安全内容必须归安全，不得用本类兜底' },
    { name: '未归类', boundary: '确实无法判断时才使用；能判断却硬塞会降低可检索性' },
]

export interface FolderNode {
    /** 任务内稳定 key：t:<主题> / s:<主题>/<子主题> / e:<目录ID>（规则复用） */
    key: string
    name: string
    /** 父节点 key；null = 一级节点。一级新建节点挂在哪里由 placement 决定 */
    parentKey: string | null
    /** 复用的既有目录 ID（null = 新建） */
    reuseId: string | null
    /** 实际目录 ID：复用目录即 reuseId；新建目录在首次提交时回填 */
    id: string | null
    /**
     * 一级新建节点的落点——
     * inside = 被整理目录之下（主题属于它的子方向，D92）；
     * top = 顶级目录，继承被整理目录所在的浏览器根（主题与来源目录无关，D94）；
     * under = 建在某个现有目录之下（整库范围没有「来源目录」，D110；parentId 指向那个现有目录）。
     * 复用节点与二级节点不需要。
     */
    placement?: 'inside' | 'top' | 'under'
    parentId?: string
    /** D95：与来源目录无关、但同类太少不值得建目录的主题——改为归入模型指定的最接近的现有大类（节点转为复用） */
    fallback?: boolean
    /** 整理预览：用户显式否决（不建 / 不放）；否决新建父目录级联否决全部后代新建节点（§5.1） */
    rejected?: boolean
}

export interface TaskPlan {
    version: 1
    /** D110：整理范围；存量计划没有此字段 = folder */
    scope?: OrganizeTaskScope
    /** 来源目录；整库范围为空串 */
    rootFolderId: string
    folderNodes: FolderNode[]
    categories: Array<{ path: string; existedBefore: boolean }>
    /** 归纳出的顶层主题（结果页摘要用） */
    topics: string[]
    /** D125：大类编排元信息（预览复算用 minItems 与计划保持一致；应用成功后骨架落 prefs） */
    taxonomy?: TaxonomyMeta
}

export type PlanDecision = 'move' | 'convert' | 'keep' | 'fail' | 'skip'

export interface ItemPlan {
    itemId: string
    bookmarkId: string
    decision: PlanDecision
    targetKey: string | null
    /** 资料分类完整路径（"一级/二级"） */
    category: string | null
    materialType: string | null
    reason: string
    retryable: number
    kind: 'bookmark' | 'material' | null
    /** cache | crawl | url_rule */
    evidenceRef: string | null
}

export interface PlanOutcome {
    plan: TaskPlan
    items: ItemPlan[]
}

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/**
 * 规划 LLM 预算（D118，两级按语境分级——D102④「需要语境差异时分级而不是复制粘贴」）：
 * - PLAN_LLM_TIMEOUT_MS（90s）：主题归纳 / 合并同义 / 内容判定批——实测整库单批平均 ~31s；
 *   chat 默认 30s 是对话级缺省，在规划语境下是结构性超时。
 * - PLAN_MAP_TIMEOUT_MS（300s）：目录映射是「全部主题 + 全部候选目录样本」的**单发**大 prompt、
 *   输出为全部主题的逐条裁决（长度随主题数线性增长）——它是整次规划的单点阻塞调用，
 *   失败代价 = 30+ 分钟规划整体重来（D110：不能让几十分钟的任务零变更失败），
 *   5 分钟上限是这份代价下最便宜的保险。实测 deepseek-flash 90s 不足。
 */
export const PLAN_LLM_TIMEOUT_MS = 90_000
export const PLAN_MAP_TIMEOUT_MS = 300_000

export interface PlanHost {
    store: Store
    /** 模型调用（运行器注入全局并发闸与一次受限重试；审核拒收不重试）；timeoutMs 缺省 PLAN_LLM_TIMEOUT_MS */
    callJson<T>(messages: ChatMessage[], timeoutMs?: number): Promise<T>
    /** 让出事件循环并核对停止标志 / 租约 / 撤销请求 */
    checkpoint(): Promise<void>
    note(text: string): void
    /** 五动作隐私判定（call_model / server_fetch），以当前规则为准 */
    privacyAllowed(bm: BookmarkRow, action: 'call_model' | 'server_fetch'): boolean
    /** 受控补抓（串行闸 + 总预算 + 隐私前置；不物化、不生成摘要） */
    crawl(bookmarkId: string): Promise<{ ok: boolean; reason?: string; detail?: string; text?: string }>
    /** D121 当前整理模型名（主题结论缓存指纹成分；无模型时为空串） */
    modelName(): string
    /** D97 二阶段：原型分类钩子（rule_only 直出用；未配置嵌入时为 null） */
    protoClassify?: (bookmarkId: string) => (ProtoVerdict & { hints: string[]; warning?: string }) | null
}

export class PlanError extends Error {
    constructor(
        public code: string,
        message: string,
    ) {
        super(message)
    }
}

/**
 * D95 成组门槛判定内核（整理预览 v24：规划与复算共用同一份规则，处置按模式分级——不是两份拷贝）。
 *
 * 输入节点图与各节点「真的会搬进去」的承接数，输出不足门槛而撤销的节点集合；folderNodes / nodeByKey / inflow
 * 会被就地修改（撤销 = 从结构中移除；plan 模式依赖这一点，review 模式请传浅拷贝）。两种模式：
 *  - plan（规划期）：与既有行为逐一等价——不足门槛的二级先撤销并把承接数回流一级；一级不足时只保住一个
 *    子目录就连子目录一起合并；仍不足的一级先交给 onTopBelowThreshold 退归现有大类（D95/D110 retireToFallback），
 *    退不成才撤销（too_few_to_group）。被撤销节点的成员由规划末段的落点循环改挂存活节点，不进 tooFew。
 *  - review（预览复算）：只收缩、不改道——撤销节点的成员一律保留原位（too_few_after_review），
 *    不回流、不退归、不合并空壳；一级仍有 ≥1 个存活子目录就作为归组目录保留（树呈现什么就建什么）。
 * 上限闸（顶级数量闸 / 新建总数 / 资料分类上限）不在这里——它们只在规划期、本判定之后跑；
 * 复算只减不增，天然不会超限。
 */
export interface GroupingOutcome {
    /** 不足门槛而撤销、成员保留原位的节点 key（plan 模式只含一级；二级在 plan 模式被改挂父节点） */
    tooFew: Set<string>
    /** 终态承接数：plan 模式含二级回流与子目录合并；review 模式不回流 */
    inflow: Map<string, number>
}

export function judgeGrouping(
    folderNodes: FolderNode[],
    nodeByKey: Map<string, FolderNode>,
    inflow: Map<string, number>,
    mode: 'plan' | 'review',
    onTopBelowThreshold?: (node: FolderNode) => boolean,
    opts: { minItems?: number } = {},
): GroupingOutcome {
    // D125：成组门槛按模式分级——fresh（全新分类/大类体系）10 条，prefer-existing 沿用 3。
    // 计划与预览复算必须传同一个值（计划落 plan.taxonomy.minItems），否则「预览树 ≠ 应用结果」。
    const minItems = opts.minItems ?? MIN_NEW_FOLDER_ITEMS
    const dropNode = (key: string): void => {
        const node = nodeByKey.get(key)
        if (!node) return
        nodeByKey.delete(key)
        folderNodes.splice(folderNodes.indexOf(node), 1)
    }
    const tooFew = new Set<string>()
    if (mode === 'review') {
        for (const [key, node] of [...nodeByKey]) {
            if (node.parentKey === null || node.reuseId) continue
            if ((inflow.get(key) ?? 0) >= minItems) continue
            dropNode(key)
            tooFew.add(key)
        }
        for (const [key, node] of [...nodeByKey]) {
            if (node.parentKey !== null || node.reuseId) continue
            const own = inflow.get(key) ?? 0
            const subs = folderNodes.filter(n => n.parentKey === key && !n.reuseId)
            if (own >= minItems || subs.length >= 1) continue
            dropNode(key)
            tooFew.add(key)
        }
        return { tooFew, inflow }
    }
    for (const [key, node] of [...nodeByKey]) {
        if (node.parentKey === null || node.reuseId) continue
        if ((inflow.get(key) ?? 0) >= minItems) continue
        inflow.set(node.parentKey!, (inflow.get(node.parentKey!) ?? 0) + (inflow.get(key) ?? 0))
        dropNode(key)
    }
    for (const [key, node] of [...nodeByKey]) {
        if (node.parentKey !== null || node.reuseId) continue
        const own = inflow.get(key) ?? 0
        const subs = folderNodes.filter(n => n.parentKey === key && !n.reuseId)
        if (own >= minItems || subs.length >= 2) continue
        if (subs.length === 1) {
            inflow.set(key, own + (inflow.get(subs[0]!.key) ?? 0))
            dropNode(subs[0]!.key)
            continue
        }
        if (onTopBelowThreshold?.(node)) continue
        dropNode(key)
        tooFew.add(key)
    }
    return { tooFew, inflow }
}

interface RawVerdict {
    use: 'site' | 'content' | 'unsure'
    topic: string
    subtopic: string
    topicKey: string
    subKey: string | null
    confidence: number
    reason: string
}

interface TopicResult {
    index?: number
    use?: string
    topic?: string
    subtopic?: string
    confidence?: number
    reason?: string
}

interface JudgeResult {
    index?: number
    material?: boolean
    confidence?: number
    category?: unknown
    /** D100：判定理由码（material=false 时），随 page_kind_reason 落库 */
    reason?: string
}

interface JudgeCandidate {
    it: OrganizeTaskItemRow
    bm: BookmarkRow
    type: string
    signals: string[]
    excerpt: string
    evidence: 'cache' | 'crawl' | 'url_rule' | 'verdict_cache'
    /** 正文指纹（sha256）；url_rule 条目无正文为 null——判定写回仅对有指纹的条目生效 */
    fingerprint: string | null
}

function chunk<T>(list: T[], size: number): T[][] {
    const out: T[][] = []
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
    return out
}

/** 主题/目录名卫生：去路径分隔符与多余空白，限长；空串或含糊名称返回 "" */
function cleanTopic(raw: unknown): string {
    const s = String(raw ?? '')
        .replace(/[/\\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, TOPIC_NAME_MAX)
    if (!s || VAGUE_TOPICS.has(s.toLowerCase())) return ''
    return s
}

/** D128：主题/子主题同义归一；只做确定性别名映射，不改写未知名称 */
export function canonicalTopicName(raw: unknown): string {
    const s = cleanTopic(raw)
    if (!s) return ''
    const key = s.toLowerCase().replace(/\s+/g, '')
    return TOPIC_ALIASES[key] ?? s
}

/** 资料分类路径：1–2 级，每级 trim 后 ≤20 字且不含 "/"；含糊名称整条拒绝（不静默截断后误并语义） */
function cleanCategory(raw: unknown): string | null {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 2) return null
    const levels: string[] = []
    for (const level of raw) {
        const s = String(level ?? '')
            .replace(/[/\\]/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
        if (!s || s.length > CATEGORY_LEVEL_MAX || VAGUE_CATEGORY.has(s.toLowerCase())) return null
        levels.push(s)
    }
    return levels.join('/')
}

function textOf(cache: Record<string, unknown> | undefined): string {
    return typeof cache?.l2_text === 'string' ? cache.l2_text : ''
}

/** 模型输入用网址：只保留主机与路径（不外发查询参数/片段） */
function safeUrl(url: string): string {
    try {
        const u = new URL(url)
        return `${u.host}${u.pathname}`.slice(0, 160)
    } catch {
        return url.slice(0, 160)
    }
}

function fail(it: OrganizeTaskItemRow, reason: string, retryable: number): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'fail',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable,
        kind: null,
        evidenceRef: null,
    }
}

function keep(it: OrganizeTaskItemRow, reason: string): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'keep',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable: 0,
        kind: 'bookmark',
        evidenceRef: null,
    }
}

function skip(it: OrganizeTaskItemRow, reason: string): ItemPlan {
    return {
        itemId: it.id,
        bookmarkId: it.bookmark_id,
        decision: 'skip',
        targetKey: null,
        category: null,
        materialType: null,
        reason,
        retryable: 0,
        kind: null,
        evidenceRef: null,
    }
}

/** scopeName：被整理的范围——目录范围是「目录「开发」」，整库范围是「整个书签库」（D110） */
function topicSystem(scopeName: string, known: string[], userRules: string[]): string {
    const knownNote =
        known.length > 0
            ? `此前批次已归纳出的主题：${JSON.stringify(known)}。这只是候选，不是必须复用：只有「内容对象/用途」相同才用同名。不要因为都涉及编程就把图表、博客、API、抓包工具塞进「前端开发」；更具体的主题（图表、设计工具、后端开发、知识产权）优先另立。`
            : ''
    const rules = userRules.length > 0 ? `用户整理偏好（必须遵守）：${JSON.stringify(userRules)}。` : ''
    return (
        `你是书签整理助手。用户正在整理${scopeName}里的收藏。请根据每条收藏的标题、网址和已有摘要，按内容用途与主题归纳分类。\n` +
        '判断规则：\n' +
        '1. use：该页面主要价值是「反复访问的网站或工具入口」填 "site"；是有实质正文、值得保存下来阅读的文章、教程、文档、报告填 "content"；无法判断填 "unsure"。\n' +
        `2. topic：按「内容对象/用途」给一个简短、通用的分类名（不超过 ${TOPIC_NAME_MAX} 个字），不要按技术栈或网站名归类。例：图表库/可视化组件→「图表」；CSS/配色/图标生成器/格式转换器→「设计工具」；后端框架/接口教程→「后端开发」；专利/商标/企业查询→「知识产权」或「企业服务」；卫星/遥感/硬件公司→「科技与硬件」；投放/发卡/二手交易→「电商」。不要把所有技术相关都叫「前端开发」。\n` +
        `   粒度要粗：按「用户会怎么找这一类东西」分组，不要按品牌、型号或单个网站分。新建目录至少要有 ${MIN_NEW_FOLDER_ITEMS} 条同类才值得，所以只有一两条的小主题不要单独立名，请并入含义更宽的主题。\n` +
        `3. subtopic：仅当该主题下确实存在多个明显不同的子主题时给出更细的一级名称（不超过 ${TOPIC_NAME_MAX} 个字），否则填空字符串。不要为了细分而细分。\n` +
        '4. 同一主题必须始终使用相同名称，不要一会儿叫「前端」一会儿叫「前端开发」。' +
        knownNote +
        '\n5. confidence：0 到 1，表示你对用途与主题判断的把握；证据不足就给低分。\n' +
        rules +
        '只返回 JSON：{"results":[{"index":0,"use":"site","topic":"分类名","subtopic":"","confidence":0.9,"reason":"不超过20字"}]}，必须覆盖每一个 index。'
    )
}

function consolidateSystem(): string {
    return (
        '下面是分批归纳出的书签主题（含子主题）及条目数。请合并语义相同或高度相近的主题并给出规范名称：canonical 为合并后的名称（不超过 ' +
        TOPIC_NAME_MAX +
        ' 个字）；语义相同的多个主题必须返回完全相同的 canonical。保留确有区别的主题，不要把不同主题硬并成「其他」。子主题同理；若某子主题与所属主题规范名相同，canonical 填空字符串。\n' +
        `粒度控制：条目数少于 ${MIN_NEW_FOLDER_ITEMS} 条的小主题，如果能归入某个含义更宽的主题，把它的 canonical 设为那个更宽主题的名称——可以自拟一个更宽的名称，把几个相近的小主题并进去（例如「无人机」「智能手表」「投影仪」并成「智能设备」）；确实独立、无法归并的保留原名。\n` +
        '只返回 JSON：{"topics":[{"name":"原主题名","canonical":"规范名","subtopics":[{"name":"原子主题名","canonical":"规范子主题名"}]}]}，必须覆盖全部主题与子主题。'
    )
}

/** 落点规划两种范围共用的判断要点（文本是模型契约的一部分，改动需同步组织提示词用例） */
const MAP_NOTE_PATH = '- 按 path 和代表书签理解每个现有目录实际收录的内容，不要只看目录名字面。\n'
const MAP_NOTE_BROAD =
    '- 仅名称相近但内容混杂的宽泛目录（如「工具」「其他」「常用」）不算合适，不要把明确主题并进去。\n'
const MAP_NOTE_REUSE_HEAD = `- 现有目录内容与主题一致且粒度相当才复用。新建目录至少要承接 ${MIN_NEW_FOLDER_ITEMS} 条才值得建（nodes 里的 count 是该主题的条数）：count 不足 ${MIN_NEW_FOLDER_ITEMS} 的主题，请尽量把 reuseId 指向库内含义更宽的现成目录；确实没有就填 null——系统不会为只有一两条书签的主题新建目录，`
const MAP_NOTE_SUB =
    '对每个二级主题（key 以 s: 开头）只需给出 reuseId：库内有合适的现成目录就填其 id，没有填 null（将建在父主题之下）。\n'

/**
 * D94 落点规划提示词：目标是库内任意目录，不限于来源目录内部。
 * 一级主题要同时回答「复用哪个现有目录」和「不复用时建在哪里」——后者区分「来源目录的子方向」与「与来源无关」。
 */
function mapSystem(sourceName: string, sourceSamples: string[]): string {
    return (
        `你是书签目录规划助手。用户正在整理目录「${sourceName}」（它收录的内容示例：${sourceSamples.join('、') || '（暂无）'}）。` +
        '已按内容归纳出下面的主题。书签可以归入整个书签库里的任何目录——不限于「' +
        sourceName +
        '」内部。\n' +
        '对每个一级主题（key 以 t: 开头）判断两件事：\n' +
        '1. reuseId：folders 里是否有「语义和粒度都合适」的现成目录可以承接；有则填该目录的 id，没有填 null。\n' +
        '2. place：仅当 reuseId 为 null（需要新建目录）时有效——\n' +
        `   - "inside"：该主题属于「${sourceName}」这个目录的主题范围，是它的一个子方向 → 在「${sourceName}」下新建子目录；\n` +
        `   - "top"：该主题与「${sourceName}」的主题无关，只是碰巧放在这里 → 新建顶级目录，不要塞进「${sourceName}」。\n` +
        '3. fallbackId：仅当 place 为 "top" 时给出——这个主题的书签如果太少、不值得单独建目录，应该归入库内哪个**顶级大类**（folders 里 path 只有一段的那些，书签会直接放在它下面）。按含义选最接近的一个；库里没有合适的大类才填 null。明显放错地方的书签必须离开它现在的目录，不能因为数量少就留在不相关的目录里。\n' +
        '判断要点：\n' +
        MAP_NOTE_PATH +
        `- 与「${sourceName}」主题无关的内容，优先复用库内其他目录；其他目录都不合适时才新建顶级目录（place="top"）。绝不能因为「它现在在${sourceName}里」就归到${sourceName}下面。\n` +
        '- folders 里标了 aiCreated:true 的目录是之前的自动整理建出来的，本身可能放错。主题与「' +
        sourceName +
        '」无关时，不要因为名字对得上就复用「' +
        sourceName +
        '」下面的 aiCreated 目录（那是上一次放错的结果）；优先选库里其他根目录下的现成目录，都不合适才新建顶级目录。\n' +
        MAP_NOTE_BROAD +
        MAP_NOTE_REUSE_HEAD +
        `place="top" 的主题此时会改归 fallbackId 指向的大类，place="inside" 的保留原位。\n` +
        `主题正好对应「${sourceName}」目录本身的，reuseId 填它的 id。\n` +
        MAP_NOTE_SUB +
        '只返回 JSON：{"nodes":[{"key":"…","reuseId":"目录id或null","place":"inside或top","fallbackId":"顶级目录id或null"}]}，必须覆盖全部 key。'
    )
}

/**
 * D110 整库落点规划提示词：没有「来源目录」——一级主题要么复用现成目录，要么新建，
 * 新建时回答建在哪个现有目录之下（用户已有的顶级目录是大类划分）还是确属全新领域要建顶级目录。
 */
function libraryMapSystem(): string {
    return (
        '你是书签目录规划助手。用户正在整理整个书签库。' +
        '已按内容归纳出下面的主题，书签可以归入库内任何目录。\n' +
        '对每个一级主题（key 以 t: 开头）判断两件事：\n' +
        '1. reuseId：folders 里是否有「语义和粒度都合适」的现成目录可以承接；有则填该目录的 id，没有填 null。\n' +
        '2. place 与 parentId：仅当 reuseId 为 null（需要新建目录）时有效——\n' +
        `   - "under"：该主题是某个现有目录的子方向 → parentId 填那个现有目录的 id（通常是 path 只有一段的顶级大类），新目录建在它下面；\n` +
        `   - "top"：库里没有任何现有目录能容纳它，是一个全新的领域 → 新建顶级目录，parentId 填 null。一次整理新建的顶级目录最多 ${MAX_NEW_TOP_FOLDERS} 个，能作为现有目录的子方向就不要选它；\n` +
        '3. fallbackId：仅当需要新建目录时给出——这个主题的书签如果太少、不值得单独建目录，应该归入库内哪个**现成目录**（书签会直接放在它下面）。按含义选最接近的一个；库里没有合适的才填 null。\n' +
        '判断要点：\n' +
        MAP_NOTE_PATH +
        '- 用户已有的顶级目录是大类划分：新目录优先建在含义最接近的现有目录之下（place="under"），不要轻易在根级并列出新的顶级目录。\n' +
        '- folders 里标了 aiCreated:true 的目录是之前的自动整理建出来的，本身可能放错，不要只因为名字对得上就复用。\n' +
        MAP_NOTE_BROAD +
        MAP_NOTE_REUSE_HEAD +
        `place="under" 或 "top" 的主题此时会改归 fallbackId 指向的目录；fallbackId 为 null 的保留原位。\n` +
        MAP_NOTE_SUB +
        '只返回 JSON：{"nodes":[{"key":"…","reuseId":"目录id或null","place":"under或top","parentId":"现有目录id或null","fallbackId":"目录id或null"}]}，必须覆盖全部 key。'
    )
}

/** 名称的粗粒度词元：中文取相邻两字，英文/数字取长度 ≥2 的词——只用于模型漏答 place 时的兜底判断 */
function nameTokens(s: string): Set<string> {
    const out = new Set<string>()
    const cjk = s.replace(/[^\u4e00-\u9fff]/g, '')
    if (cjk.length === 1) out.add(cjk)
    for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2))
    for (const word of s.toLowerCase().match(/[a-z0-9]+/g) ?? []) if (word.length >= 2) out.add(word)
    return out
}

/** D128：全新分类只做「精确同名/编号前缀/包含关系唯一」的顶级目录复用，不做语义映射 */
const GENERIC_TOP_MATCH = new Set(['工具', '资源', '服务', '平台', '其他', '软件', '数据', '技术', '生活', '网络'])

export function matchExistingChildFolder(
    name: string,
    parentId: string,
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox?: number | null }>,
): string | null {
    const children = folders.filter(f => f.parent_id === parentId && f.is_system_inbox !== 1)
    const exact = matchFolderExact(children, name.trim())
    if (exact) return exact.id
    const prefixed = matchFolderByCodePrefix(children, name.trim())
    if (prefixed) return prefixed.id
    const target = stripFolderCodePrefix(name.trim()).replace(/\s+/g, '').toLowerCase()
    if (target.length < 2) return null
    let bestId: string | null = null
    let tie = false
    for (const f of children) {
        const n = stripFolderCodePrefix(f.name.trim()).replace(/\s+/g, '').toLowerCase()
        if (n.length < 2) continue
        if (n.startsWith(target) || target.startsWith(n)) {
            if (bestId) tie = true
            else bestId = f.id
        }
    }
    return bestId && !tie ? bestId : null
}

export function matchExistingTopFolder(
    name: string,
    folders: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox?: number | null }>,
): string | null {
    const target = stripFolderCodePrefix(name.trim()).replace(/\s+/g, '').toLowerCase()
    if (target.length < 2) return null
    let bestId: string | null = null
    let bestScore = 0
    let tie = false
    for (const f of folders) {
        if (f.parent_id !== null || f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) continue
        const n = stripFolderCodePrefix(f.name.trim()).replace(/\s+/g, '').toLowerCase()
        if (n.length < 2 || GENERIC_TOP_MATCH.has(n)) continue
        let score = 0
        if (n === target) score = 100
        else if (n.startsWith(target) || n.endsWith(target)) score = 70
        else if (target.startsWith(n) || target.endsWith(n)) score = 60
        else if (n.includes(target) || target.includes(n)) score = 40
        if (score === 0) continue
        if (score > bestScore) {
            bestId = f.id
            bestScore = score
            tie = false
        } else if (score === bestScore) tie = true
    }
    return bestScore > 0 && !tie ? bestId : null
}

function judgeSystem(): string {
    return (
        '你是资料整理助手。判断每个网页是否属于「资料」：有独立完整内容、值得保存下来阅读、检索或引用的文章、教程、具体文档内容页、报告等。\n' +
        // D100：判定判据单一来源（material-judge JUDGE_CRITERIA），与收纳盒/目录扫描同一口径
        JUDGE_CRITERIA +
        `\n对属于资料的条目给出内容分类路径 category：最多两级，每级不超过 ${CATEGORY_LEVEL_MAX} 个字，概括内容主题（如 ["技术开发","容器部署"]），不要用「文章」「资料」「其他」这类无意义名称。existingCategories 是用户已有的资料分类，语义一致时优先原样复用其中一项。\n` +
        'knownMaterial 为 true 的条目已确认是资料（网址形态或既有判定），只需给出分类，material 固定为 true。\n' +
        'confidence 表示对 material 与分类判断的把握（0 到 1）；把握不足就给低分，宁可保守。\n' +
        '只返回 JSON：{"results":[{"index":0,"material":true,"confidence":0.9,"category":["一级","二级"]}]}，必须覆盖每一个 index。'
    )
}

// ==================== 规则降级（未配置模型） ====================

/**
 * 无模型：只把域名规则命中、且「库内恰有一个同名目录」的条目归到该目录（按稳定 ID）。
 * D94：目标是库内任意目录——同名目录优先取来源目录内的那个，来源内没有时取全库唯一的那个，仍歧义则保留。
 * 不凭固定域名映射造一棵号称智能的新树，也不做任何资料转换；其余保留并说明规则未命中。
 * D110：整库范围没有「来源目录内」这一层——直接看全库是否唯一。
 */
export function planRuleOnly(host: PlanHost, task: OrganizeTaskRow, items: OrganizeTaskItemRow[]): PlanOutcome {
    const { store } = host
    const library = task.scope === 'library'
    const subtree = new Set(library ? [] : store.folderSubtreeIds(task.folder_id))
    const insideRows: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }> = []
    const everywhereRows: Array<{ id: string; name: string; parent_id: string | null; is_system_inbox: number }> = []
    for (const f of store.listFolders()) {
        if (f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) continue
        everywhereRows.push(f)
        if (subtree.has(f.id)) insideRows.push(f)
    }
    const nodes = new Map<string, FolderNode>()
    const out: ItemPlan[] = []
    for (const it of items) {
        const bm = store.getBookmark(it.bookmark_id)
        if (!bm) {
            out.push(fail(it, 'bookmark_unavailable', 0))
            continue
        }
        const parsed = canonicalizeUrl(bm.url_canonical)
        const rule = parsed ? classifyByRules(parsed.registrableDomain, bm.title) : null
        if (!rule || rule.source !== 'domain_map') {
            // D97 二阶段：规则未命中 → 原型 margin 直出（负例降级在 classify 内），否则保持原位
            const verdict = host.protoClassify?.(it.bookmark_id)
            if (verdict?.direct && verdict.top[0] && bm.folder_id !== verdict.top[0].folderId) {
                const targetId = verdict.top[0].folderId
                const key = `e:${targetId}`
                if (!nodes.has(key)) {
                    nodes.set(key, { key, name: verdict.top[0].name, parentKey: null, reuseId: targetId, id: targetId })
                }
                out.push({
                    itemId: it.id,
                    bookmarkId: it.bookmark_id,
                    decision: 'move',
                    targetKey: key,
                    category: null,
                    materialType: null,
                    reason: 'proto_margin',
                    retryable: 0,
                    kind: 'bookmark',
                    evidenceRef: null,
                })
                continue
            }
            out.push(keep(it, verdict?.warning ? 'proto_rejected_memory' : 'rule_unmatched'))
            continue
        }
        // D99：统一复用梯子——精确名（子树内优先于全库，多命中=歧义保留不猜）→
        // 编号前缀归一化唯一匹配（子树内任意深度优先，其次全库顶级，与 pipeline 全库口径一致）。
        let targetId: string | null = null
        let ambiguous = false
        const inExact = insideRows.filter(f => f.name === rule.category)
        const allExact = everywhereRows.filter(f => f.name === rule.category)
        if (inExact.length > 1 || (inExact.length === 0 && allExact.length > 1)) {
            ambiguous = true
        } else if (inExact.length === 1) {
            targetId = inExact[0]!.id
        } else if (allExact.length === 1) {
            targetId = allExact[0]!.id
        } else {
            targetId =
                matchFolderByCodePrefix(insideRows, rule.category)?.id ??
                matchFolderByCodePrefix(
                    everywhereRows.filter(f => f.parent_id === null),
                    rule.category,
                )?.id ??
                null
        }
        if (ambiguous) {
            out.push(keep(it, 'ambiguous_target'))
            continue
        }
        if (targetId === null) {
            out.push(keep(it, 'rule_target_not_found'))
            continue
        }
        if (bm.folder_id === targetId) {
            out.push(keep(it, 'already_placed'))
            continue
        }
        const key = `e:${targetId}`
        if (!nodes.has(key)) {
            nodes.set(key, { key, name: rule.category, parentKey: null, reuseId: targetId, id: targetId })
        }
        out.push({
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            decision: 'move',
            targetKey: key,
            category: null,
            materialType: null,
            reason: 'domain_rule',
            retryable: 0,
            kind: 'bookmark',
            evidenceRef: null,
        })
    }
    return {
        plan: {
            version: 1,
            scope: task.scope,
            rootFolderId: library ? '' : task.folder_id,
            folderNodes: [...nodes.values()],
            categories: [],
            topics: [],
        },
        items: out,
    }
}

// ==================== 顶层大类编排（D125） ====================

interface SubAgg {
    count: number
    samples: string[]
}
interface TopicAgg {
    count: number
    samples: string[]
    subs: Map<string, SubAgg>
}

interface TaxonomyOutput {
    categories?: Array<{ name?: unknown; description?: unknown; topics?: unknown }>
    merges?: Array<{ name?: unknown; mergeFrom?: unknown }>
}

export interface TaxonomyApplied {
    /** 新树：key = 大类，subs = 保留为子目录的主题（不足 10 条的已折进大类） */
    tree: Map<string, TopicAgg>
    /** 归并后的主题 → 大类（供 verdicts 重写） */
    categoryOf: Map<string, string>
    /** 归并后仍保留为子目录的主题 */
    leafTopics: Set<string>
    /** 原始主题名 → 归并后的主题名（merges 链式解析） */
    resolve: (topic: string) => string
    categories: Array<{ name: string; description: string; count: number }>
    minItems: number
}

interface TaxonomyMeta {
    version: number
    count: number
    minItems: number
    source: 'generated' | 'reused'
    categories: Array<{ name: string; description: string }>
}

export function clampCategoryCount(raw: unknown): number {
    const n = Math.trunc(Number(raw))
    if (!Number.isFinite(n) || n <= 0) return ORGANIZE_CATEGORY_COUNT_DEFAULT
    return Math.min(ORGANIZE_CATEGORY_COUNT_MAX, Math.max(ORGANIZE_CATEGORY_COUNT_MIN, n))
}

/** 已应用的大类骨架（prefs JSON）；版本不符 / 形状不对一律视为没有 */
function readFixedTaxonomy(store: Pick<Store, 'getPref'>): Array<{ name: string; description: string }> | null {
    const raw = store.getPref('organize_library_taxonomy') as {
        version?: unknown
        categories?: Array<{ name?: unknown; description?: unknown }>
    } | null
    if (!raw || typeof raw !== 'object' || Number(raw.version) !== TAXONOMY_VERSION) return null
    if (!Array.isArray(raw.categories)) return null
    const categories = raw.categories
        .map(c => ({ name: cleanTopic(c?.name), description: String(c?.description ?? '').slice(0, 80) }))
        .filter(c => c.name)
    return categories.length > 0 ? categories.slice(0, ORGANIZE_CATEGORY_COUNT_MAX) : null
}

/** D128：子目录命名参考——主流导航站的三级分类共识，收敛同义子类，避免「云服务/图床」「商业服务/知识产权」各说各话 */
const SUBCATEGORY_GUIDE: Array<{ name: string; subs: string }> = [
    { name: '技术开发', subs: '前端开发、后端开发、开发工具、图像处理、编程学习、技术社区、文档协作、开放平台' },
    { name: '人工智能与数据', subs: '人工智能、数据采集、数据资源、数据服务' },
    { name: '设计与创作', subs: '设计工具、设计系统、图表可视化、素材' },
    { name: '云与网络', subs: '云服务、云存储、图床、网络工具、代理' },
    { name: '科技与硬件', subs: '消费电子、物联网、芯片、机器人、卫星遥感' },
    { name: '安全', subs: '安全资讯、安全工具、安全厂商、安全技术' },
    { name: '商业服务', subs: '企业服务、营销推广、知识产权、招聘、创业' },
    { name: '电商', subs: '综合电商、二手、优惠、推广' },
    { name: '学习教育', subs: '在线课程、考试、教材、百科' },
    { name: '社区与资讯', subs: '新闻、技术社区、博客、论坛' },
    { name: '娱乐休闲', subs: '影视、音乐、游戏、趣味' },
    { name: '生活服务', subs: '政务、医疗、出行、招聘' },
    { name: '资源与工具', subs: '资源导航、下载、查询、问卷' },
]

function taxonomySystem(
    scopeName: string,
    count: number,
    fixed: Array<{ name: string; description: string }> | null,
): string {
    const guide = TAXONOMY_DOMAIN_GUIDE.map(d => `- ${d.name}：${d.boundary}`).join('\n')
    const fixedNote =
        fixed && fixed.length > 0
            ? `必须使用下面这套固定大类，不得新增、删除或改名：${JSON.stringify(fixed)}。只把每个主题归入其中一个大类。\n`
            : `请设计 ${count} 个顶层大类（必须覆盖全部主题；允许 ±1，但不要为了凑数硬拆）。\n`
    return (
        `你是书签分类体系设计助手。用户正在整理${scopeName}。下面是按内容归纳出的主题（含条数）。\n` +
        '目标：给用户一套稳定、少而清楚的大类体系，而不是把每个主题都摊成顶级目录。\n' +
        fixedNote +
        '优先按下面的领域边界设计/归类（数量不够时按语义合并相邻领域，但不得把安全、电商、商业服务硬塞进更宽的大类）：\n' +
        guide +
        '\n' +
        '规则：\n' +
        '1. 每个主题恰好归入一个大类；大类之间语义不要重叠。安全内容归安全，不得归社区与资讯；电商交易与商业服务分开；技术教程不归学习教育。\n' +
        '2. 大类名 2–8 个字，按「用户会怎么找这一类东西」命名；不要用「其他」「杂项」「工具」「收藏」「分类」这类没有信息量的名称。\n' +
        '3. 同一大类内语义重复或高度相近的主题，在 merges 里给出合并（from 并入 name）；合并后仍保留主题名作为子目录名。\n' +
        '4. 工具与资源按用途分：生成器/转换器/编辑器归「工具」，素材/模板/图标/图库归「资源」；图表/可视化库归「设计与创作」，不要因为用了前端技术就塞进「技术开发」。\n' +
        `5. 少于 ${MIN_NEW_FOLDER_ITEMS_FRESH} 条的主题不要单独成子目录——仍归入大类，系统会把条目直接放在大类下。\n` +
        '6. 确实无法归类的主题放进「未归类」，不要硬塞进不相干的大类；只有营销口号、说不清用途的站点才进未归类，标题无意义的条目优先依据域名/路径判断。\n' +
        '7. 数据类站点按「数据是什么」分：专利/商标归商业服务的知识产权，药监/集采/统计等结构化数据查询归人工智能与数据的数据资源；纯教程/技术书归技术开发/编程学习。\n' +
        '8. 子目录优先使用这套导航站式常用名（语义确实不符才另立，不要为同义子类造新名）：\n' +
        SUBCATEGORY_GUIDE.map(x => `- ${x.name}：${x.subs}`).join('\n') +
        '\n' +
        '只返回 JSON：{"categories":[{"name":"技术开发","description":"编程、框架、部署","topics":["前端开发","后端开发"]}],"merges":[{"name":"K12辅导","mergeFrom":["K12教育"]}]}，必须覆盖全部主题。'
    )
}

/**
 * 大类编排的确定性后处理（模型输出不可信）：
 *  - 每个主题恰好归一个大类；漏答/无效 → 未归类
 *  - 大类数超过目标 → 按承接条数保留前 N，其余并入未归类
 *  - 大类承接 < TAXONOMY_MIN_CATEGORY_ITEMS → 并入名称最接近的大类（歧义则未归类）
 *  - 主题承接 < MIN_NEW_FOLDER_ITEMS_FRESH → 不建子目录，条目直接落大类
 * 返回 null = 输出不可用（调用方回退原始主题，不失败）。
 */
export function applyTaxonomy(
    tree: Map<string, TopicAgg>,
    out: TaxonomyOutput,
    targetCount: number,
): TaxonomyApplied | null {
    const rawCats = Array.isArray(out.categories) ? out.categories : []
    if (rawCats.length === 0) return null

    // merges：from → name（链式解析，防环）
    const mergeTo = new Map<string, string>()
    for (const m of out.merges ?? []) {
        const to = cleanTopic(m?.name)
        if (!to || !tree.has(to)) continue
        for (const f of Array.isArray(m?.mergeFrom) ? m.mergeFrom : []) {
            const from = cleanTopic(f)
            if (from && tree.has(from) && from !== to && !mergeTo.has(from)) mergeTo.set(from, to)
        }
    }
    const resolve = (topic: string): string => {
        let cur = topic
        const seen = new Set<string>()
        while (mergeTo.has(cur) && !seen.has(cur)) {
            seen.add(cur)
            cur = mergeTo.get(cur)!
        }
        return cur
    }

    // 归并后的主题聚合（条数与样本合并）
    const agg = new Map<string, SubAgg>()
    for (const [name, a] of tree) {
        const to = resolve(name)
        const cur = agg.get(to) ?? { count: 0, samples: [] }
        cur.count += a.count
        if (cur.samples.length < MAX_TOPIC_SAMPLE) {
            cur.samples.push(...a.samples.slice(0, MAX_TOPIC_SAMPLE - cur.samples.length))
        }
        agg.set(to, cur)
    }

    // 主题 → 大类（第一个有效归属为准）
    const assigned = new Map<string, string>()
    const catTopics = new Map<string, string[]>()
    const catDesc = new Map<string, string>()
    const assign = (cat: string, topic: string): void => {
        if (assigned.has(topic)) return
        assigned.set(topic, cat)
        catTopics.set(cat, [...(catTopics.get(cat) ?? []), topic])
    }
    for (const c of rawCats) {
        const name = cleanTopic(c?.name)
        if (!name || name === '未归类') continue
        if (!catDesc.has(name)) catDesc.set(name, String(c?.description ?? '').slice(0, 60))
        for (const t of Array.isArray(c?.topics) ? c.topics : []) {
            const topic = cleanTopic(t)
            if (topic && agg.has(topic)) assign(name, topic)
        }
    }

    // D128：高信号主题纠偏——只在大类已存在时改归属，避免模型把「数据资源/编程学习」塞进教育、
    // 把「图床/卫星」塞进通用服务；类别不存在时保留模型判断，不凭空造大类。
    for (const [topic, hint] of Object.entries(TOPIC_CATEGORY_HINT)) {
        if (!agg.has(topic) || !catDesc.has(hint)) continue
        const old = assigned.get(topic)
        if (!old || old === hint) continue
        catTopics.set(
            old,
            (catTopics.get(old) ?? []).filter(t => t !== topic),
        )
        assigned.delete(topic)
        assign(hint, topic)
    }

    const catCount = (cat: string): number =>
        (catTopics.get(cat) ?? []).reduce((sum, t) => sum + (agg.get(t)?.count ?? 0), 0)
    let cats = [...catTopics.keys()]

    // 超过目标数量：按承接条数保留前 N，其余并入未归类
    if (cats.length > targetCount) {
        cats.sort((a, b) => catCount(b) - catCount(a))
        for (const cat of cats.slice(targetCount)) {
            for (const t of catTopics.get(cat) ?? []) {
                assigned.delete(t)
                assign('未归类', t)
            }
            catTopics.delete(cat)
        }
        cats = cats.slice(0, targetCount)
    }

    // 承接过少的大类 → 并入名称最接近的大类（歧义不猜）
    for (const cat of [...cats]) {
        if (cat === '未归类') continue
        if (catCount(cat) >= TAXONOMY_MIN_CATEGORY_ITEMS) continue
        const tokens = nameTokens(cat)
        let best: string | null = null
        let bestScore = 0
        let tie = false
        for (const other of cats) {
            if (other === cat || other === '未归类') continue
            const score = [...tokens].filter(t => nameTokens(other).has(t)).length
            if (score > bestScore) {
                best = other
                bestScore = score
                tie = false
            } else if (score === bestScore && score > 0) tie = true
        }
        const dest = best && !tie ? best : '未归类'
        for (const t of catTopics.get(cat) ?? []) {
            assigned.delete(t)
            assign(dest, t)
        }
        catTopics.delete(cat)
        cats = cats.filter(c => c !== cat)
    }

    // D126：模型漏答的主题先做确定性补全——用「主题名 + 代表样本」与大类「名称 + 描述」的词元
    // 重叠度归入最接近的大类（至少命中 2 个词元、唯一最高才认，歧义不猜）；仍无归属才进「未归类」。
    // 根因：12 大类等档位下模型可能漏列主题，旧逻辑整批丢进未归类——「学术期刊」「资源导航」这类
    // 子目录随档位消失，而它们本来只该换个大类。主题覆盖必须与档位解耦。
    const tokensOfTopic = (topic: string): Set<string> => {
        const tokens = new Set<string>(nameTokens(topic))
        for (const sample of agg.get(topic)?.samples ?? []) {
            for (const t of nameTokens(sample)) tokens.add(t)
        }
        return tokens
    }
    const tokensOfCategory = (cat: string): Set<string> => {
        const tokens = new Set<string>(nameTokens(cat))
        for (const t of nameTokens(catDesc.get(cat) ?? '')) tokens.add(t)
        return tokens
    }
    for (const topic of agg.keys()) {
        if (assigned.has(topic)) continue
        const tokens = tokensOfTopic(topic)
        let best: string | null = null
        let bestScore = 0
        let tie = false
        for (const cat of cats) {
            if (cat === '未归类') continue
            const catTokens = tokensOfCategory(cat)
            const score = [...tokens].filter(t => catTokens.has(t)).length
            if (score < TAXONOMY_FALLBACK_MIN_OVERLAP) continue
            if (score > bestScore) {
                best = cat
                bestScore = score
                tie = false
            } else if (score === bestScore) tie = true
        }
        if (best && !tie) assign(best, topic)
    }
    // 仍然无法归属 → 未归类
    for (const t of agg.keys()) if (!assigned.has(t)) assign('未归类', t)
    cats = [...catTopics.keys()]

    // 组装新树：大类 → 子目录（主题）。不足门槛的主题折进大类；未归类不设子目录。
    const newTree = new Map<string, TopicAgg>()
    const leafTopics = new Set<string>()
    for (const cat of cats) {
        const topics = catTopics.get(cat) ?? []
        const created = new Map<string, SubAgg>()
        let total = 0
        const samples: string[] = []
        for (const t of topics) {
            const a = agg.get(t)
            if (!a) continue
            total += a.count
            if (samples.length < MAX_TOPIC_SAMPLE) {
                samples.push(...a.samples.slice(0, MAX_TOPIC_SAMPLE - samples.length))
            }
            if (cat !== '未归类' && t !== cat && a.count >= MIN_NEW_FOLDER_ITEMS_FRESH) {
                created.set(t, { count: a.count, samples: a.samples })
                leafTopics.add(t)
            }
        }
        newTree.set(cat, { count: total, samples, subs: created })
    }

    return {
        tree: newTree,
        categoryOf: assigned,
        leafTopics,
        resolve,
        categories: cats.map(name => ({ name, description: catDesc.get(name) ?? '', count: catCount(name) })),
        minItems: MIN_NEW_FOLDER_ITEMS_FRESH,
    }
}

async function runTaxonomy(
    host: PlanHost,
    tree: Map<string, TopicAgg>,
    scopeName: string,
    count: number,
    fixed: Array<{ name: string; description: string }> | null,
): Promise<{ applied: TaxonomyApplied; meta: TaxonomyMeta } | null> {
    const input = [...tree].map(([name, agg]) => ({
        name,
        count: agg.count,
        samples: agg.samples,
        subtopics: [...agg.subs].map(([sname, s]) => ({ name: sname, count: s.count })),
    }))
    try {
        const out = await host.callJson<TaxonomyOutput>([
            { role: 'system', content: taxonomySystem(scopeName, count, fixed) },
            { role: 'user', content: JSON.stringify({ topics: input, targetCount: count }) },
        ])
        const applied = applyTaxonomy(tree, out ?? {}, count)
        if (!applied) return null
        return {
            applied,
            meta: {
                version: TAXONOMY_VERSION,
                count: applied.categories.length,
                minItems: applied.minItems,
                source: fixed ? 'reused' : 'generated',
                categories: applied.categories.map(({ name, description }) => ({ name, description })),
            },
        }
    } catch {
        // 失败不致命：回退原始主题，任务继续（与「合并同义主题」同口径）
        return null
    }
}

// ==================== AI 规划 ====================

export async function planWithAi(
    host: PlanHost,
    task: OrganizeTaskRow,
    items: OrganizeTaskItemRow[],
    /** D120 已有目录优先（prefs organize_prefer_existing_dirs，默认关）：开 = 与现有目录映射/复用（旧行为）；关 = 全新分类 */
    preferExistingDirs = true,
): Promise<PlanOutcome> {
    const { store } = host
    // D110：整库范围没有来源目录——范围是全库，落点由模型指定建在哪个现有目录之下或顶级
    const library = task.scope === 'library'
    const root = library ? null : store.getFolder(task.folder_id)
    if (!library && !root)
        throw new PlanError('root_folder_missing', '被整理的目录已被删除，任务已停止，未应用剩余调整。')
    const scopeName = library ? '整个书签库' : `目录「${root!.name}」`
    // D125：大类数量 = 任务列 > pref > 默认；整库 fresh 模式优先复用已应用骨架（求稳）
    const categoryCount = clampCategoryCount(task.category_count || store.getPref('organize_category_count'))
    const fixedTaxonomy = library && !preferExistingDirs ? readFixedTaxonomy(store) : null
    const userRules = store.getOrganizeRules()
    const plans = new Map<string, ItemPlan>()
    const usable: OrganizeTaskItemRow[] = []
    for (const it of items) {
        if (store.getBookmark(it.bookmark_id)) usable.push(it)
        else plans.set(it.bookmark_id, fail(it, 'bookmark_unavailable', 0))
    }

    // ---------- ① 主题发现：首轮不给旧目录名，跨批用已归纳主题名保持一致 ----------
    const verdicts = new Map<string, RawVerdict>()
    const known: string[] = []
    let analyzed = 0
    // D97 原型候选缩圈（一次性装配；无嵌入条目自然跳过，不阻塞主链路）
    let protoEntries: PrototypeEntry[] | null = null
    const protoHintsFor = (bookmarkId: string): string[] => {
        if (protoEntries === null) {
            protoEntries = store.getFolderPrototypes().filter(p => !isExcludedPrototype(p.name))
        }
        const emb = store.getBookmarkEmbedding(bookmarkId)
        if (!emb) return []
        const verdict = classifyByPrototypes(emb.vec, protoEntries, { minMembers: 5, topN: 3 })
        return verdict.top.map(t => t.path)
    }

    const modelTag = host.modelName()
    const pendingSaves: Array<{
        fingerprint: string
        use: string
        topic: string
        subtopic: string
        confidence: number
        model: string
    }> = []
    // D123 二分隔离预算：整个规划阶段共享（正常批次不计，只有拒收后的拆批定位调用计入）
    const isolationBudget = { calls: 0 }
    for (const batch of chunk(usable, PLAN_BATCH)) {
        await host.checkpoint()
        host.note(`正在归纳内容主题 · ${analyzed} / ${usable.length}`)
        const rows = batch.map(it => ({ it, bm: store.getBookmark(it.bookmark_id)! }))
        // D121 主题结论缓存：同指纹（缓存版本+标题+URL+模型）直接复用——重跑/继续/重新生成不再对已判条目重复计费
        const fps = rows.map(({ bm }) => topicFingerprintOf(bm.title, bm.url_canonical, modelTag))
        const cached = store.getTopicVerdictCache(fps, modelTag)
        const missRows: Array<{ it: OrganizeTaskItemRow; bm: BookmarkRow; fp: string }> = []
        rows.forEach(({ it, bm }, i) => {
            if (!cached.has(fps[i]!)) missRows.push({ it, bm, fp: fps[i]! })
        })
        // D123 拒收负缓存：上次已定位为肇因的内容不再发送（跳过不付费），按「模型拒收」语义保留原位
        const rejectFps = missRows.map(({ bm }) => rejectFingerprintOf(bm.title, bm.url_canonical))
        const rejectedBefore = store.getRejectCache(rejectFps)
        const sendRows = missRows.filter((_, i) => !rejectedBefore.has(rejectFps[i]!))
        missRows.forEach(({ it }, i) => {
            if (!rejectedBefore.has(rejectFps[i]!)) return
            plans.set(it.bookmark_id, keep(it, 'content_rejected_by_model'))
            analyzed += 1
        })
        const rawByBookmark = new Map<string, TopicResult | null>()
        if (sendRows.length > 0) {
            // D43/D123 二分隔离：整批拒收 → 对半定位肇因；肇因落负缓存，下一次不再付费
            const outcome = await runWithIsolation(
                sendRows,
                async slice => {
                    const out = await host.callJson<{ results?: TopicResult[] }>([
                        { role: 'system', content: topicSystem(scopeName, known.slice(0, 40), userRules) },
                        {
                            role: 'user',
                            content: JSON.stringify(
                                slice.map(({ bm }, i) => {
                                    const cache = store.getCache(bm.id)
                                    const u = safeUrl(bm.url_canonical)
                                    const slash = u.indexOf('/')
                                    return {
                                        index: i,
                                        title: bm.title.slice(0, 200),
                                        url: u,
                                        // D128：标题无信息量时（Untitled/Home）给模型域名与路径作为补充证据
                                        site: slash >= 0 ? u.slice(0, slash) : u,
                                        urlPath: (slash >= 0 ? u.slice(slash) : '').slice(0, 120),
                                        description: (bm.description ?? '').slice(0, 200),
                                        summary:
                                            typeof cache?.l1_summary === 'string' ? cache.l1_summary.slice(0, 200) : '',
                                        ...(protoHintsFor(bm.id).length > 0
                                            ? { protoCandidates: protoHintsFor(bm.id) }
                                            : {}),
                                    }
                                }),
                            ),
                        },
                    ])
                    return slice.map(({ bm }, i) => ({
                        bm,
                        raw: (out.results ?? []).find(r => r?.index === i) ?? null,
                    }))
                },
                isolationBudget,
            ).catch(() => null) // 非审核错误（故障 / 限流 / 返回无效）由下面按批如实记失败
            if (!outcome) {
                for (const { it } of sendRows) plans.set(it.bookmark_id, fail(it, 'model_error', 1))
                analyzed += sendRows.length
            } else {
                for (const { bm, raw } of outcome.ok) rawByBookmark.set(bm.id, raw)
                if (outcome.rejected.length > 0) {
                    store.saveRejectCache(
                        outcome.rejected.map(({ bm }) => ({
                            fingerprint: rejectFingerprintOf(bm.title, bm.url_canonical),
                            model: modelTag,
                            reason: 'content_rejected_by_model',
                        })),
                    )
                    for (const { it } of outcome.rejected) {
                        plans.set(it.bookmark_id, keep(it, 'content_rejected_by_model'))
                        analyzed += 1
                    }
                }
                // 隔离预算耗尽：如实记为失败（可重试），不把「没拿到结果」当作「无需调整」
                for (const { it } of outcome.abandoned) {
                    plans.set(it.bookmark_id, fail(it, 'model_error', 1))
                    analyzed += 1
                }
            }
        }
        // D121：未命中条目的模型结论落缓存（下次免费）
        for (const [i, { bm, fp }] of missRows.entries()) {
            if (rejectedBefore.has(rejectFps[i]!)) continue
            const raw = rawByBookmark.get(bm.id)
            const topic = canonicalTopicName(raw?.topic)
            const use = raw?.use === 'site' || raw?.use === 'content' ? raw.use : ''
            if (raw && use && topic) {
                pendingSaves.push({
                    fingerprint: fp,
                    use,
                    topic,
                    subtopic: canonicalTopicName(raw.subtopic),
                    confidence: Number(raw.confidence) || 0,
                    model: modelTag,
                })
            }
        }
        if (pendingSaves.length > 0) store.saveTopicVerdictCache(pendingSaves.splice(0))
        for (const [i, { it, bm }] of rows.entries()) {
            const hit = cached.get(fps[i]!)
            const raw = (
                hit
                    ? {
                          index: i,
                          use: hit.use,
                          topic: hit.topic,
                          subtopic: hit.subtopic,
                          confidence: hit.confidence,
                          reason: 'cache',
                      }
                    : rawByBookmark.get(bm.id)
            ) as TopicResult | null | undefined
            const topic = canonicalTopicName(raw?.topic)
            const use = raw?.use === 'site' || raw?.use === 'content' ? raw.use : 'unsure'
            if (!raw || use === 'unsure' || !topic) {
                // 已被负缓存 / 隔离 / 放弃路径写入结论的条目不覆盖（保留其「模型拒收」语义）
                if (!plans.has(it.bookmark_id)) {
                    plans.set(it.bookmark_id, keep(it, raw ? 'insufficient_evidence' : 'model_output_incomplete'))
                    analyzed += 1
                }
                continue
            }
            const subtopic = canonicalTopicName(raw.subtopic)
            verdicts.set(it.bookmark_id, {
                use,
                topic,
                subtopic: subtopic && subtopic !== topic ? subtopic : '',
                topicKey: `t:${topic}`,
                subKey: null,
                confidence: Number(raw.confidence),
                reason: String(raw.reason ?? '').slice(0, 60),
            })
            if (!known.includes(topic) && known.length < 40) known.push(topic)
            analyzed += 1
        }
    }

    // ---------- ② 合并同义主题 → 规范分类树 ----------
    const buildTree = (pick: (v: RawVerdict) => { topic: string; sub: string }): Map<string, TopicAgg> => {
        const tree = new Map<string, TopicAgg>()
        for (const [bookmarkId, v] of verdicts) {
            if (v.use === 'unsure') continue
            const { topic, sub } = pick(v)
            if (!topic) continue
            const title = store.getBookmark(bookmarkId)?.title ?? ''
            const agg = tree.get(topic) ?? { count: 0, samples: [], subs: new Map<string, SubAgg>() }
            agg.count += 1
            if (agg.samples.length < MAX_TOPIC_SAMPLE && title) agg.samples.push(title.slice(0, 40))
            tree.set(topic, agg)
            if (sub) {
                const s = agg.subs.get(sub) ?? { count: 0, samples: [] }
                s.count += 1
                if (s.samples.length < MAX_TOPIC_SAMPLE && title) s.samples.push(title.slice(0, 40))
                agg.subs.set(sub, s)
            }
        }
        return tree
    }
    let tree = buildTree(v => ({ topic: v.topic, sub: v.subtopic }))
    if (tree.size > 1) {
        await host.checkpoint()
        host.note('正在合并同义主题')
        try {
            const out = await host.callJson<{
                topics?: Array<{
                    name?: string
                    canonical?: string
                    subtopics?: Array<{ name?: string; canonical?: string }>
                }>
            }>([
                { role: 'system', content: consolidateSystem() },
                {
                    role: 'user',
                    content: JSON.stringify(
                        [...tree].map(([name, agg]) => ({
                            name,
                            count: agg.count,
                            subtopics: [...agg.subs].map(([sname, s]) => ({ name: sname, count: s.count })),
                        })),
                    ),
                },
            ])
            const topicMap = new Map<string, string>() // 原主题名 → 规范名
            const subMap = new Map<string, string>() // 原主题/原子主题 → 规范子主题
            for (const t of out?.topics ?? []) {
                const canonical = cleanTopic(t?.canonical)
                if (!t?.name || !canonical) continue
                topicMap.set(t.name, canonical)
                for (const s of t.subtopics ?? []) {
                    const subCanonical = cleanTopic(s?.canonical)
                    if (s?.name && subCanonical && subCanonical !== canonical)
                        subMap.set(`${t.name}/${s.name}`, subCanonical)
                }
            }
            for (const v of verdicts.values()) {
                if (v.use === 'unsure') continue
                // 先取原主题名作键（下面才改写 v.topic），未被合并覆盖的子主题保持原名
                const rawTopic = v.topic
                const rawSub = v.subtopic
                v.topic = topicMap.get(rawTopic) ?? rawTopic
                const mappedSub = rawSub ? subMap.get(`${rawTopic}/${rawSub}`) : undefined
                const sub = mappedSub ?? rawSub
                v.subtopic = sub && sub !== v.topic ? sub : ''
            }
            tree = buildTree(v => ({ topic: v.topic, sub: v.subtopic }))
        } catch {
            // 合并失败不致命：沿用各批原始主题名（仍是合法名称），不中断整理
        }
    }

    // ---------- ②.5 顶层大类编排（D125）：把主题归入少而稳定的大类，主题降为子目录 ----------
    // 只改 tree 的顶层键与 verdicts 的落点键——FolderNode/apply/撤销/预览树零结构改动（复用现有两级树）。
    let taxonomyMeta: TaxonomyMeta | null = null
    if (!preferExistingDirs && tree.size > 0) {
        await host.checkpoint()
        host.note('正在设计顶层大类')
        const result = await runTaxonomy(host, tree, scopeName, categoryCount, fixedTaxonomy)
        if (result) {
            tree = result.applied.tree
            taxonomyMeta = result.meta
            for (const v of verdicts.values()) {
                if (v.use === 'unsure') continue
                const merged = result.applied.resolve(v.topic)
                const cat = result.applied.categoryOf.get(merged) ?? '未归类'
                v.topic = cat
                // 不足 MIN_NEW_FOLDER_ITEMS_FRESH 的主题不建子目录：条目直接落大类
                v.subtopic = result.applied.leafTopics.has(merged) && merged !== cat ? merged : ''
            }
        }
        // result = null：大类输出不可用 → 回退原始主题（与合并失败同口径），任务继续
    }
    for (const v of verdicts.values()) {
        v.topicKey = `t:${v.topic}`
        v.subKey = v.subtopic ? `s:${v.topic}/${v.subtopic}` : null
    }

    // ---------- ③ 与旧目录做语义映射：按稳定 ID 复用库内任意目录，或新建（D94：与来源无关的新建顶级目录；D110：整库范围建在现有目录之下或顶级） ----------
    await host.checkpoint()
    host.note('正在对照库内现有目录，决定复用还是新建')
    const subtree = new Set(library ? [] : store.folderSubtreeIds(task.folder_id))
    const samples = store.folderSampleTitles(3)
    // 候选 = 库内全部普通目录；系统收纳盒、「私人收藏」（敏感内容专用目录）及其后代不可作为落点
    const excluded = new Set<string>()
    for (const f of store.listFolders()) {
        if (f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME) {
            for (const sid of store.folderSubtreeIds(f.id)) excluded.add(sid)
        }
    }
    const pool = new Map<
        string,
        {
            name: string
            count: number
            path: string
            samples: string[]
            top: boolean
            inSource: boolean
            aiCreated: boolean
        }
    >()
    for (const f of store.listFolders()) {
        if (excluded.has(f.id)) continue
        const aiCreated = f.source === 'ai_created'
        const count = store.listBookmarks({ folderId: f.id, limit: 1000 }).length
        // D95：来源目录里之前自动整理建的、不足成组门槛的小目录，正是过细整理的产物，里面的书签本次会被重新归位——
        // 不作为复用候选。否则模型（或同名兜底）一旦选中它，里面的书签就被判成「已在合适位置」，放错的结果原样保留
        // （整库范围没有「来源目录里」这层限制：全库的这类小目录同样不是复用候选）
        if (aiCreated && (library || subtree.has(f.id)) && count < MIN_NEW_FOLDER_ITEMS) continue
        pool.set(f.id, {
            name: f.name,
            count,
            // 候选是全库目录，路径一律从顶级写起（「工作 / 开发 / 前端」），模型才分得清内外
            path: relPathOf(store, f.id, ''),
            samples: samples.get(f.id) ?? [],
            top: !f.parent_id,
            inSource: subtree.has(f.id),
            // D95：之前的自动整理建的目录——可能是放错的结果，要让模型知道别盲目复用
            aiCreated,
        })
    }
    const sourceSamples = library ? [] : (samples.get(root!.id) ?? [])
    const toMap: Array<{ key: string; name: string; count: number; samples: string[] }> = []
    for (const [name, agg] of tree) {
        toMap.push({ key: `t:${name}`, name, count: agg.count, samples: agg.samples })
        for (const [sname, s] of agg.subs) {
            toMap.push({ key: `s:${name}/${sname}`, name: sname, count: s.count, samples: s.samples })
        }
    }
    const reuse = new Map<string, string | null>()
    /** D128：精确复用的顶级大类——允许在其下补建缺失子目录（仍不改旧子目录） */
    const reusedCategoryKeys = new Set<string>()
    /** 一级主题不复用现有目录时建在哪里 */
    const placement = new Map<string, 'inside' | 'top' | 'under'>()
    /** D110：place = under 时，新目录建在这个现有目录之下 */
    const underParent = new Map<string, string>()
    /** D95：一级新建节点的退路——同类太少不值得建目录时，改为归入的这个现有大类（不建目录，书签直接放进去） */
    const fallback = new Map<string, string | null>()
    if (toMap.length > 0 && !preferExistingDirs) {
        // D120 全新分类（已有目录优先=关，默认）：不与现有目录做映射/复用——按内容归纳的主题树本身就是新结构。
        // 整库范围一级主题建顶级；目录范围建在来源目录之下（整理「此目录」的 containment 语义不变）。
        for (const node of toMap) {
            reuse.set(node.key, null)
            if (node.key.startsWith('t:')) {
                placement.set(node.key, library ? 'top' : 'inside')
                fallback.set(node.key, null)
            }
        }
        // D121 同名折叠（全新分类）：主题名与目标位置上的现有目录同名 = 同一个目录
        // （提交期 ensureNode 本来就会同父同名复用），规划期直接转为复用节点——预览树与真实结果一致。
        // 只折「目标位置」上的同名：整库 = 顶级；目录范围 = 来源目录的直接子目录。子主题仅当父已复用时折叠。
        for (const node of toMap) {
            if (!node.key.startsWith('t:')) continue
            const name = node.key.slice(2)
            const hit = library
                ? store.listFolders().find(f => !f.parent_id && f.is_system_inbox !== 1 && f.name === name)
                : store.listFolders().find(f => f.parent_id === root!.id && f.name === name)
            if (hit) reuse.set(node.key, hit.id)
        }
        // D128：全新分类的「精确复用」——顶级大类名与现有顶级目录精确同名/编号前缀/唯一包含时才复用；
        // 不做语义映射（那是已有目录优先模式），避免把旧结构整体拉回来。
        if (library) {
            const folders = store.listFolders()
            for (const [name] of tree) {
                const key = `t:${name}`
                if (reuse.get(key)) continue
                const hit = matchExistingTopFolder(name, folders)
                if (hit) {
                    reuse.set(key, hit)
                    reusedCategoryKeys.add(key)
                }
            }
        }
        for (const [skey, rid] of [...reuse.entries()]) {
            if (!skey.startsWith('t:') || !rid) continue
            for (const node of toMap) {
                if (!node.key.startsWith('s:')) continue
                const subName = node.key.slice(2).split('/').pop() ?? ''
                const child = matchExistingChildFolder(subName, rid, store.listFolders())
                if (child) reuse.set(node.key, child)
            }
        }
    } else if (toMap.length > 0) {
        // 顶级目录与来源子树优先进入提示词（跨根复用的前提是模型看得到其他根），其后按书签数降序
        // 顶级目录与来源子树优先进入提示词（跨根复用的前提是模型看得到其他根），其后按书签数降序
        const rank = (f: { top: boolean; inSource: boolean; count: number }): number[] => [
            f.inSource ? 1 : 0,
            f.top ? 1 : 0,
            f.count,
        ]
        const foldersForPrompt = [...pool]
            .sort((a, b) => {
                const ra = rank(a[1])
                const rb = rank(b[1])
                return rb[0]! - ra[0]! || rb[1]! - ra[1]! || rb[2]! - ra[2]!
            })
            .slice(0, MAX_MAPPING_FOLDERS)
            .map(([id, f]) => ({ id, path: f.path, samples: f.samples, ...(f.aiCreated ? { aiCreated: true } : {}) }))
        let mapped: Map<
            string,
            { reuseId?: string | null; place?: string; parentId?: string | null; fallbackId?: string | null }
        >
        try {
            type MappedNode = {
                key?: string
                reuseId?: string | null
                place?: string
                parentId?: string | null
                fallbackId?: string | null
            }
            const out = await host.callJson<{ nodes?: MappedNode[] }>(
                library
                    ? [
                          { role: 'system', content: libraryMapSystem() },
                          { role: 'user', content: JSON.stringify({ nodes: toMap, folders: foldersForPrompt }) },
                      ]
                    : [
                          { role: 'system', content: mapSystem(root!.name, sourceSamples) },
                          {
                              role: 'user',
                              content: JSON.stringify({ source: root!.name, nodes: toMap, folders: foldersForPrompt }),
                          },
                      ],
                PLAN_MAP_TIMEOUT_MS,
            )
            mapped = new Map((out?.nodes ?? []).map(n => [String(n?.key ?? ''), n ?? {}]))
        } catch (err) {
            // 规划是本次整理的前提：模型无响应时明确失败，不静默退化成「全建新目录」再宣称整理成功。
            // D118（D102⑤）：把底层原因带进任务 error——「无响应」「超时」「限流」的下一步动作不同
            const detail = err instanceof Error ? err.message.slice(0, 160) : '未知错误'
            throw new PlanError('plan_mapping_failed', `目录方案规划失败（${detail}），尚未应用任何调整。可稍后重试。`)
        }
        const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, '')
        const byNorm = new Map<string, string[]>()
        const byPrefix = new Map<string, string[]>()
        for (const [id, f] of pool) {
            byNorm.set(norm(f.name), [...(byNorm.get(norm(f.name)) ?? []), id])
            // D99：编号前缀归一化池（「B1 工具」剥成「工具」）——同名兜底的第二层，唯一才命中
            const pk = stripFolderCodePrefix(f.name)
            byPrefix.set(pk, [...(byPrefix.get(pk) ?? []), id])
        }
        // 模型漏答 place 时的兜底：主题名与来源目录（及其现有子目录）名称毫无共同词元 → 视为无关，建顶级目录。
        // 只看用户自己的目录名——自动整理建过的目录名都是历史主题，算进来会让每个出现过的主题都显得「相关」
        const sourceTokens = new Set<string>()
        if (!library) {
            for (const f of store.listFolders()) {
                if (!subtree.has(f.id) || f.is_system_inbox === 1 || f.source === 'ai_created') continue
                for (const t of nameTokens(f.name)) sourceTokens.add(t)
            }
        }
        const fallbackPlace = (topic: string): 'inside' | 'top' =>
            [...nameTokens(topic)].some(t => sourceTokens.has(t)) ? 'inside' : 'top'
        // D110 整库范围漏答（或仍答 inside）时的兜底：主题名与哪个用户自己的顶级目录共享词元最多且唯一 → 建在它之下；
        // 并列或毫无共同词元 → 顶级。同样只看用户自己的目录名，歧义不猜
        const topTokens = library
            ? store
                  .listFolders()
                  .filter(
                      f => !f.parent_id && f.is_system_inbox !== 1 && f.source !== 'ai_created' && !excluded.has(f.id),
                  )
                  .map(f => ({ id: f.id, tokens: nameTokens(f.name) }))
            : []
        const heuristicParent = (topic: string): string | null => {
            const tokens = nameTokens(topic)
            let best: { id: string; score: number } | null = null
            let tie = false
            for (const f of topTokens) {
                const score = [...tokens].filter(t => f.tokens.has(t)).length
                if (score === 0) continue
                if (!best || score > best.score) {
                    best = { id: f.id, score }
                    tie = false
                } else if (score === best.score) tie = true
            }
            return best && !tie ? best.id : null
        }
        for (const node of toMap) {
            const raw = mapped.get(node.key)
            // 模型是否对这个 key 明确回答了「复用谁」——答了 null 也是回答，不能被同名兜底覆盖
            const answered = raw !== undefined && raw.reuseId !== undefined
            const picked = raw?.reuseId ? String(raw.reuseId) : null
            // 同名兜底只在模型没答这个 key 时启用（来源目录里自动整理建的小目录已在候选筛选里排除）；
            // D99：同名归一未命中时再试编号前缀归一化——同为确定性兜底，歧义（多个候选）不猜
            const sameName = byNorm.get(norm(node.name)) ?? []
            const prefixHits = sameName.length === 0 ? (byPrefix.get(stripFolderCodePrefix(node.name)) ?? []) : []
            reuse.set(
                node.key,
                picked && pool.has(picked)
                    ? picked
                    : !answered && sameName.length === 1
                      ? sameName[0]!
                      : !answered && prefixHits.length === 1
                        ? prefixHits[0]!
                        : null,
            )
            if (node.key.startsWith('s:')) continue
            const fbId = typeof raw?.fallbackId === 'string' ? raw.fallbackId : ''
            if (library) {
                // 明确答 top → 顶级；答 under 且父目录可用 → 建在它之下；其余（漏答 / 父目录无效 / 仍答 inside）→ 名称兜底
                const pid = typeof raw?.parentId === 'string' && pool.has(raw.parentId) ? raw.parentId : null
                const parent =
                    raw?.place === 'under' && pid ? pid : raw?.place === 'top' ? null : heuristicParent(node.name)
                if (parent) {
                    placement.set(node.key, 'under')
                    underParent.set(node.key, parent)
                } else placement.set(node.key, 'top')
                fallback.set(node.key, fbId && pool.has(fbId) ? fbId : null)
            } else {
                placement.set(
                    node.key,
                    raw?.place === 'top' || raw?.place === 'inside' ? raw.place : fallbackPlace(node.name),
                )
                // D95：与来源无关的主题若同类太少不值得建目录，改归模型指定的最接近大类——不能指回来源目录自己或它的子树（那等于没挪）
                fallback.set(node.key, fbId && pool.has(fbId) && !subtree.has(fbId) ? fbId : null)
            }
        }
    }
    const folderNodes: FolderNode[] = []
    const nodeByKey = new Map<string, FolderNode>()
    const folderName = (id: string): string => store.getFolder(id)?.name ?? ''
    // 候选节点先全部建出来：成组门槛（D95）与顶级数量闸（D94）都在 ⑤ 按真实承接数筛，筛掉的节点不落任何变更
    for (const [name, agg] of tree) {
        const key = `t:${name}`
        const reuseId = reuse.get(key) ?? null
        const place = placement.get(key)
        const parent = place === 'under' ? underParent.get(key) : undefined
        const node: FolderNode = reuseId
            ? { key, name: folderName(reuseId), parentKey: null, reuseId, id: reuseId }
            : {
                  key,
                  name,
                  parentKey: null,
                  reuseId: null,
                  id: null,
                  placement: library ? (place === 'under' ? 'under' : 'top') : place === 'top' ? 'top' : 'inside',
                  ...(parent ? { parentId: parent } : {}),
              }
        folderNodes.push(node)
        nodeByKey.set(key, node)
        // 新的二级目录只挂在「新建的一级主题」或「被整理目录自身」之下——不在别处的现有目录里派生子目录
        // （整库范围没有被整理目录：只有新建的一级主题之下可以派生）
        const canCreateSub = !reuseId || reusedCategoryKeys.has(key) || (!library && reuseId === root!.id)
        for (const [sname, s] of agg.subs) {
            const sKey = `s:${name}/${sname}`
            const sReuse = reuse.get(sKey) ?? null
            if (sReuse) {
                const subNode: FolderNode = {
                    key: sKey,
                    name: folderName(sReuse),
                    parentKey: key,
                    reuseId: sReuse,
                    id: sReuse,
                }
                folderNodes.push(subNode)
                nodeByKey.set(sKey, subNode)
            } else if (canCreateSub) {
                const subNode: FolderNode = { key: sKey, name: sname, parentKey: key, reuseId: null, id: null }
                folderNodes.push(subNode)
                nodeByKey.set(sKey, subNode)
            }
            // 不能新建子目录时，该子主题的条目落到所属主题（不越层、不丢条目）
        }
    }

    // ---------- ④ 内容资料：正文取证 → 内容型判定 → 资料分类 ----------
    const contentRows = usable.filter(it => verdicts.get(it.bookmark_id)?.use === 'content')
    const toJudge: JudgeCandidate[] = []
    let evidenced = 0
    for (const it of contentRows) {
        await host.checkpoint()
        host.note(`正在为内容页确认正文 · ${evidenced} / ${contentRows.length}`)
        evidenced += 1
        const bm = store.getBookmark(it.bookmark_id)!
        const v = verdicts.get(it.bookmark_id)!
        const cls = classifyMaterialKind(bm.url_canonical)
        if (!cls) {
            v.use = 'site'
            continue
        }
        if (cls.kind === 'video' || cls.kind === 'image') {
            toJudge.push({
                it,
                bm,
                type: cls.kind,
                signals: cls.signals,
                excerpt: '',
                evidence: 'url_rule',
                fingerprint: null,
            })
            continue
        }
        if (!host.privacyAllowed(bm, 'call_model')) {
            plans.set(it.bookmark_id, skip(it, 'privacy_changed'))
            continue
        }
        let text = textOf(store.getCache(bm.id))
        let evidence: 'cache' | 'crawl' = 'cache'
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            if (!host.privacyAllowed(bm, 'server_fetch')) {
                plans.set(it.bookmark_id, skip(it, 'privacy_changed'))
                continue
            }
            const crawled = await host.crawl(bm.id)
            if (!crawled.ok) {
                plans.set(
                    it.bookmark_id,
                    fail(it, `crawl_failed:${crawled.detail ?? crawled.reason ?? 'unknown'}`.slice(0, 120), 1),
                )
                continue
            }
            text = crawled.text ?? textOf(store.getCache(bm.id))
            evidence = 'crawl'
        }
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            // 正文不足：不能确认为资料，按书签参与主题归位
            v.use = 'site'
            continue
        }
        // 判定缓存优先：同一正文（指纹一致）沿用既有结论，不重问模型（防翻转、省成本）。
        // entry → 留书签参与归位；content → 视同已知资料，只让模型补分类（knownMaterial 语义）。
        const fingerprint = sha256Text(text)
        const cachedVerdict = store.getPageVerdict(it.bookmark_id, fingerprint)
        if (cachedVerdict === 'entry') {
            v.use = 'site'
            continue
        }
        toJudge.push({
            it,
            bm,
            type: cls.kind,
            signals: cls.signals,
            excerpt: text.slice(0, 1200),
            evidence: cachedVerdict === 'content' ? 'verdict_cache' : evidence,
            fingerprint,
        })
    }

    const existingCategories = store.materialFacets(false).categories.map(c => c.category)
    const existingSet = new Set(existingCategories)
    const categories: Array<{ path: string; existedBefore: boolean }> = []
    const categorySet = new Set<string>()
    let judged = 0
    for (const batch of chunk(toJudge, JUDGE_BATCH)) {
        await host.checkpoint()
        host.note(`正在判定内容资料与资料分类 · ${judged} / ${toJudge.length}`)
        // D123 拒收负缓存 + D43 二分隔离（与主题阶段同一实现）：命中缓存不发、肇因落库
        const rejectFps = batch.map(c => rejectFingerprintOf(c.bm.title, c.bm.url_canonical))
        const rejectedBefore = store.getRejectCache(rejectFps)
        const send = batch.filter((_, i) => !rejectedBefore.has(rejectFps[i]!))
        const decidedByRejection = new Set<string>()
        batch.forEach((c, i) => {
            if (!rejectedBefore.has(rejectFps[i]!)) return
            plans.set(c.it.bookmark_id, keep(c.it, 'content_rejected_by_model'))
            decidedByRejection.add(c.it.bookmark_id)
            judged += 1
        })
        const rawByBookmark = new Map<string, JudgeResult | null>()
        if (send.length > 0) {
            const outcome = await runWithIsolation(
                send,
                async slice => {
                    const out = await host.callJson<{ results?: JudgeResult[] }>([
                        { role: 'system', content: judgeSystem() },
                        {
                            role: 'user',
                            content: JSON.stringify({
                                existingCategories: existingCategories.slice(0, 150),
                                items: slice.map((c, i) => ({
                                    index: i,
                                    title: c.bm.title.slice(0, 200),
                                    url: safeUrl(c.bm.url_canonical),
                                    excerpt: c.excerpt,
                                    knownMaterial: c.evidence === 'url_rule' || c.evidence === 'verdict_cache',
                                })),
                            }),
                        },
                    ])
                    return slice.map((c, i) => ({ c, raw: (out.results ?? []).find(r => r?.index === i) ?? null }))
                },
                isolationBudget,
            ).catch(() => null) // 非审核错误（故障 / 限流 / 返回无效）由下面按批如实记失败
            if (!outcome) {
                for (const c of send) {
                    plans.set(c.it.bookmark_id, fail(c.it, 'model_error', 1))
                    decidedByRejection.add(c.it.bookmark_id)
                    judged += 1
                }
            } else {
                for (const { c, raw } of outcome.ok) rawByBookmark.set(c.it.bookmark_id, raw)
                if (outcome.rejected.length > 0) {
                    store.saveRejectCache(
                        outcome.rejected.map(c => ({
                            fingerprint: rejectFingerprintOf(c.bm.title, c.bm.url_canonical),
                            model: modelTag,
                            reason: 'content_rejected_by_model',
                        })),
                    )
                    for (const c of outcome.rejected) {
                        plans.set(c.it.bookmark_id, keep(c.it, 'content_rejected_by_model'))
                        decidedByRejection.add(c.it.bookmark_id)
                        judged += 1
                    }
                }
                for (const c of outcome.abandoned) {
                    plans.set(c.it.bookmark_id, fail(c.it, 'model_error', 1))
                    decidedByRejection.add(c.it.bookmark_id)
                    judged += 1
                }
            }
        }
        for (const c of batch) {
            if (decidedByRejection.has(c.it.bookmark_id)) continue
            judged += 1
            const raw = rawByBookmark.get(c.it.bookmark_id) ?? null
            const v = verdicts.get(c.it.bookmark_id)!
            if (!raw) {
                plans.set(c.it.bookmark_id, fail(c.it, 'model_output_incomplete', 1))
                continue
            }
            const known = c.evidence === 'url_rule' || c.evidence === 'verdict_cache'
            // 网址形态/既有判定已确认的资料无需内容判定；其余必须由模型明确判为内容型（漏判不视为肯定）
            const material = known ? true : raw.material === true
            if (!known && typeof raw.material !== 'boolean') {
                plans.set(c.it.bookmark_id, fail(c.it, 'invalid_model_output', 1))
                continue
            }
            if (!material) {
                v.use = 'site'
                if (c.fingerprint)
                    store.setPageVerdict(
                        c.it.bookmark_id,
                        c.fingerprint,
                        'entry',
                        Number(raw.confidence ?? 0),
                        'organize',
                        raw.reason,
                    )
                continue
            }
            if (!(Number(raw.confidence) >= CONVERT_CONFIDENCE)) {
                plans.set(c.it.bookmark_id, keep(c.it, 'insufficient_evidence'))
                // 方向保守：模型说「是」但把握不足 → 保留书签，结论落库避免下轮翻转
                if (c.fingerprint)
                    store.setPageVerdict(
                        c.it.bookmark_id,
                        c.fingerprint,
                        'entry',
                        Number(raw.confidence ?? 0),
                        'organize',
                        raw.reason,
                    )
                continue
            }
            const category = cleanCategory(raw.category)
            if (!category) {
                plans.set(c.it.bookmark_id, fail(c.it, 'category_invalid', 1))
                continue
            }
            if (c.fingerprint)
                store.setPageVerdict(
                    c.it.bookmark_id,
                    c.fingerprint,
                    'content',
                    Number(raw.confidence ?? 0),
                    'organize',
                )
            plans.set(c.it.bookmark_id, {
                itemId: c.it.id,
                bookmarkId: c.it.bookmark_id,
                decision: 'convert',
                targetKey: null,
                category,
                materialType: c.type,
                reason: 'content_page',
                retryable: 0,
                kind: 'material',
                evidenceRef: c.evidence,
            })
            if (!categorySet.has(category)) {
                categorySet.add(category)
                categories.push({ path: category, existedBefore: existingSet.has(category) })
            }
        }
    }
    // D110：上限按范围分级——整库来源是全库，条目数是一个目录的几十倍
    const categoryCap = library ? MAX_CATEGORIES_LIBRARY : MAX_CATEGORIES
    if (categories.length > categoryCap) {
        throw new PlanError(
            'too_many_categories',
            `资料分类方案过细：拟使用 ${categories.length} 个分类路径，超过单次上限 ${categoryCap}，尚未应用任何调整。`,
        )
    }

    // ---------- ⑤ 书签分支落点：目标与当前是同一目录 ID 才算「已在合适位置」 ----------

    // D119 同义节点归并：模型把多个主题/子主题映射到同一目标时（复用同一现有目录 = reuseId 相同；
    // 或同父同名的新建），提交期 ensureNode 本来就会把它们落进同一个目录——规划必须先合并成同一个节点
    // （判定键与父子引用重写、成组门槛按归并后的真实总数复算），否则预览树呈现 N 个同名节点而应用只有
    // 1 个目录（违背「预览树 = 应用结果」），且成组门槛被同名碎片稀释（D95 失效：每组只数到 1–2 条）。
    {
        const groups = new Map<string, FolderNode>()
        const alias = new Map<string, string>()
        // 第一遍：一级节点归组（复用节点优先作代表——保留节点的 name/id 以真实目录为准）
        for (const n of [...folderNodes]
            .filter(x => !x.parentKey)
            .sort((a, b) => Number(Boolean(b.reuseId)) - Number(Boolean(a.reuseId)))) {
            const g = n.reuseId ? `r:${n.reuseId}` : `t:${n.placement ?? 'top'}:${n.parentId ?? ''}:${n.name}`
            const kept = groups.get(g)
            if (kept) alias.set(n.key, kept.key)
            else groups.set(g, n)
        }
        // 第二遍：二级节点先改指保留父，再按「保留父 + 名字」归组（同组必落同一目录）
        for (const n of folderNodes) {
            if (n.parentKey && alias.has(n.parentKey)) n.parentKey = alias.get(n.parentKey)!
        }
        for (const n of [...folderNodes]
            .filter(x => x.parentKey)
            .sort((a, b) => Number(Boolean(b.reuseId)) - Number(Boolean(a.reuseId)))) {
            const g = n.reuseId ? `r:${n.reuseId}` : `s:${n.parentKey}:${n.name}`
            const kept = groups.get(g)
            if (kept) alias.set(n.key, kept.key)
            else groups.set(g, n)
        }
        // 判定键重写（条目目标、落点推断都消费 verdicts 的 topicKey/subKey）
        for (const v of verdicts.values()) {
            if (alias.has(v.topicKey)) v.topicKey = alias.get(v.topicKey)!
            if (v.subKey && alias.has(v.subKey)) v.subKey = alias.get(v.subKey)!
        }
        // 被并节点移出集合；nodeByKey 只保留代表节点
        const keptKeys = new Set([...groups.values()].map(n => n.key))
        for (let i = folderNodes.length - 1; i >= 0; i--) {
            if (!keptKeys.has(folderNodes[i]!.key)) folderNodes.splice(i, 1)
        }
        nodeByKey.clear()
        for (const n of folderNodes) nodeByKey.set(n.key, n)
    }
    if (!preferExistingDirs) {
        // D120 全新分类：完全拿不准（unsure / 无主题）的条目归入唯一的「未归类」目录——
        // 不再散落旧目录（那会让新旧两套并存、顶级永远清不空）。应用后旧目录自然清空，壳目录一眼可见。
        // D121（第三次修正）：需要「未归类」兜底的 = 无判定 / unsure / 置信低于 fresh 阈值的条目。
        // 不能只看 use——本循环稍后会把低置信条目改写成 site，先检测后改写的顺序依赖这里一并判断置信。
        // 也不看 plans——主题循环已给 unsure 预置 keep 计划，plans.has 恒真会让节点永远建不出来。
        const hasUnclassified = usable.some(it => {
            const v = verdicts.get(it.bookmark_id)
            return !v || v.use === 'unsure' || v.confidence < MOVE_CONFIDENCE_FRESH
        })
        if (hasUnclassified && !nodeByKey.has('t:未归类')) {
            const node: FolderNode = {
                key: 't:未归类',
                name: '未归类',
                parentKey: null,
                reuseId: null,
                id: null,
                placement: library ? 'top' : 'inside',
                ...(library ? {} : {}),
            }
            folderNodes.push(node)
            nodeByKey.set(node.key, node)
        }
        for (const it of usable) {
            const v = verdicts.get(it.bookmark_id)
            // D120：fresh 模式下，有主题但置信不足（< MOVE_CONFIDENCE_FRESH）或完全拿不准的条目一律进「未归类」——
            // 保留原位会让旧目录清不空、新旧并存（用户拍板要脱离旧结构）。主题循环给 unsure 预置了 keep 计划，
            // 这里 plans.delete 让落点阶段按新判定重新分配。
            if (v && v.use !== 'unsure' && v.confidence >= MOVE_CONFIDENCE_FRESH) continue
            verdicts.set(it.bookmark_id, {
                use: 'site',
                topic: '未归类',
                subtopic: '',
                topicKey: 't:未归类',
                subKey: null,
                confidence: 1,
                reason: 'fresh_unclassified',
            })
            plans.delete(it.bookmark_id)
        }
    }

    const moveThreshold = preferExistingDirs ? MOVE_CONFIDENCE : MOVE_CONFIDENCE_FRESH
    const movableKeyOf = (v: RawVerdict): string | null => {
        if (v.use === 'unsure' || !(v.confidence >= moveThreshold)) return null
        const key = v.subKey && nodeByKey.has(v.subKey) ? v.subKey : v.topicKey
        return nodeByKey.has(key) ? key : null
    }
    /** 各节点本轮真正会搬进去的条数（已在目标目录里的不算） */
    const inflowOf = (): Map<string, number> => {
        const inflow = new Map<string, number>()
        for (const it of usable) {
            if (plans.has(it.bookmark_id)) continue
            const v = verdicts.get(it.bookmark_id)
            const key = v ? movableKeyOf(v) : null
            if (!key) continue
            const node = nodeByKey.get(key)!
            const bm = store.getBookmark(it.bookmark_id)
            if (node.id && bm && bm.folder_id === node.id) continue // 已在目标目录里，不算「搬进去」
            inflow.set(key, (inflow.get(key) ?? 0) + 1)
        }
        return inflow
    }
    const dropNode = (key: string): void => {
        const node = nodeByKey.get(key)
        if (!node) return
        nodeByKey.delete(key)
        folderNodes.splice(folderNodes.indexOf(node), 1)
    }
    const newCount = (): number => folderNodes.filter(n => !n.reuseId).length

    /**
     * D95 成组门槛：新目录直接承接的条数不足 MIN_NEW_FOLDER_ITEMS 就不建（复用现有目录不受限）。
     * 在用途与资料判定之后统计，才是「真的会搬进去」的条数。
     *  - 二级新目录不足 → 撤销，条目回流一级主题；
     *  - 一级新目录直接承接不足：没有保住的新子目录 → 不建，条目保留原位；只保住一个 → 连它一起撤销
     *    （空壳归组目录里套一个子目录，同样是三条书签占两层）；保住两个及以上 → 保留（成组的归组目录）。
     */
    const inflow = inflowOf()
    /** 新建节点退为复用现有目录（D95 / D110）：退路可用则节点转为复用并返回 true；复用现有目录不受成组门槛限制 */
    const retireToFallback = (node: FolderNode, fbId: string | null | undefined): boolean => {
        if (!fbId || !pool.has(fbId) || !store.getFolder(fbId)) return false
        node.reuseId = fbId
        node.id = fbId
        node.name = folderName(fbId)
        delete node.placement
        delete node.parentId
        node.fallback = true
        return true
    }
    // D95 成组门槛判定收口到 judgeGrouping（整理预览的复算共用同一内核，处置按模式分级——不是两份拷贝）
    const { tooFew } = judgeGrouping(
        folderNodes,
        nodeByKey,
        inflow,
        'plan',
        node =>
            // 与来源目录无关的主题不留在原地：同类太少不值得建目录时，归入模型指定的最接近大类（转为复用节点，不受门槛限制）。
            // 属于来源目录主题的子方向（inside）本来就属于这里，同类太少就保留原位；整库范围没有 inside，新建节点一律可退到大类。
            // D120：「未归类」是全新分类的兜底 catch-all，条数天然可多可少——豁免成组门槛（否则 2 条就被 D95 撤销，
            // 拿不准的条目重新散落回旧目录，违背 fresh 的本意）
            node.key === 't:未归类'
                ? true
                : retireToFallback(node, node.placement === 'inside' ? null : fallback.get(node.key)),
        // D125：10 条门槛只在「大类编排真的生效」时启用；大类 pass 不可用 → 回退旧语义（3），
        // 与「回退原始主题」同一降级路径——能力不可用时不让整理结果凭空变差。
        { minItems: !preferExistingDirs && taxonomyMeta ? MIN_NEW_FOLDER_ITEMS_FRESH : MIN_NEW_FOLDER_ITEMS },
    )
    // D94：一次整理不能在根级铺出一排新目录——成组之后拟新建的顶级主题按承接数降序只保留前 N 个，其余条目保留原位并说明
    // D120：顶级数量闸按语境分级（见 MAX_NEW_TOP_FOLDERS_FRESH 注释）
    const topCap = preferExistingDirs ? MAX_NEW_TOP_FOLDERS : MAX_NEW_TOP_FOLDERS_FRESH
    const cappedTop = new Set(
        folderNodes
            .filter(n => n.parentKey === null && !n.reuseId && n.placement === 'top')
            .map(n => n.key)
            .sort((a, b) => (inflow.get(b) ?? 0) - (inflow.get(a) ?? 0))
            .slice(topCap),
    )
    for (const key of cappedTop) dropNode(key)
    // D110：上限按范围分级——整库来源是全库，条目数是一个目录的几十倍
    const folderCap = library ? MAX_NEW_FOLDERS_LIBRARY : MAX_NEW_FOLDERS
    const tooMany = new Set<string>()
    if (newCount() > folderCap) {
        // 先做一次受限粗化：放弃新建的二级目录，条目归到所属一级主题
        for (const n of folderNodes.filter(x => x.parentKey !== null && !x.reuseId)) dropNode(n.key)
        if (newCount() > folderCap) {
            if (!library) {
                throw new PlanError(
                    'too_many_folders',
                    `目录方案过细：拟新建 ${newCount()} 个目录，超过单次上限 ${MAX_NEW_FOLDERS}，尚未应用任何调整。`,
                )
            }
            // 整库整理跑一趟要几十分钟，不能因为方案超上限就整次失败、零变更——保留承接最多的目录；
            // 超出的主题退归模型指定的现有大类，没有大类可退的保留原位并说明
            for (const n of folderNodes
                .filter(x => x.parentKey === null && !x.reuseId)
                .sort((a, b) => (inflow.get(b.key) ?? 0) - (inflow.get(a.key) ?? 0))
                .slice(folderCap)) {
                if (!retireToFallback(n, fallback.get(n.key))) {
                    dropNode(n.key)
                    tooMany.add(n.key)
                }
            }
        }
    }

    for (const it of usable) {
        if (plans.has(it.bookmark_id)) continue
        const v = verdicts.get(it.bookmark_id)
        if (!v) {
            plans.set(it.bookmark_id, fail(it, 'model_output_incomplete', 1))
            continue
        }
        if (v.use === 'unsure' || !(v.confidence >= moveThreshold)) {
            plans.set(it.bookmark_id, keep(it, 'insufficient_evidence'))
            continue
        }
        const key = v.subKey && nodeByKey.has(v.subKey) ? v.subKey : v.topicKey
        const node = nodeByKey.get(key) ?? nodeByKey.get(v.topicKey)
        if (!node) {
            // 一级主题本身没有节点：如实给出原因——新建目录数量到上限（顶级 / 整库），或同类太少不值得单独建目录
            plans.set(
                it.bookmark_id,
                keep(
                    it,
                    cappedTop.has(v.topicKey)
                        ? 'new_roots_capped'
                        : tooFew.has(v.topicKey)
                          ? 'too_few_to_group'
                          : tooMany.has(v.topicKey)
                            ? 'new_folders_capped'
                            : 'insufficient_evidence',
                ),
            )
            continue
        }
        const bm = store.getBookmark(it.bookmark_id)!
        if (node.id && bm.folder_id === node.id) {
            plans.set(it.bookmark_id, keep(it, 'already_placed'))
            continue
        }
        plans.set(it.bookmark_id, {
            itemId: it.id,
            bookmarkId: it.bookmark_id,
            decision: 'move',
            targetKey: node.key,
            category: null,
            materialType: null,
            reason: node.fallback ? 'fallback_category' : v.reason || 'topic_match',
            retryable: 0,
            kind: 'bookmark',
            evidenceRef: null,
        })
    }

    // 每条输入都必须有判断：未覆盖的条目按失败收尾（提交阶段据此终结，不留永久 remaining）
    const itemsOut: ItemPlan[] = []
    for (const it of items) {
        itemsOut.push(plans.get(it.bookmark_id) ?? fail(it, 'not_planned', 1))
    }
    return {
        plan: {
            version: 1,
            scope: task.scope,
            rootFolderId: library ? '' : root!.id,
            folderNodes,
            categories,
            topics: [...tree.keys()].slice(0, ORGANIZE_CATEGORY_COUNT_MAX),
            ...(taxonomyMeta ? { taxonomy: taxonomyMeta } : {}),
        },
        items: itemsOut,
    }
}

/** 目录相对被整理目录的路径（显示用：一级 / 二级） */
export function relPathOf(store: Store, folderId: string, rootId: string): string {
    const byId = new Map(store.listFolders().map(f => [f.id, f] as const))
    const names: string[] = []
    const seen = new Set<string>()
    let cur = byId.get(folderId)
    while (cur && !seen.has(cur.id)) {
        seen.add(cur.id)
        names.unshift(cur.name)
        if (cur.id === rootId) break
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
    }
    return names.join(' / ')
}
