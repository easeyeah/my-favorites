import { sha256Text } from '../../security/hash'
import { type ProtoVerdict } from '../embedding/proto-classify'
import { type BookmarkRow, type FolderRow, type OrganizeTaskItemRow, type OrganizeTaskRow, type OrganizeTaskScope, type Store } from '../../db/store'
import { fail, keep, skip } from './plan-helpers'
import { planWithAi } from './plan-ai'

/**
 * D121：单次主题发现的条目上限（60 = 调用次数减半——同样 token 量级下省每次调用的固定开销；
 * 模型上下文预算内，输出 JSON 长度随条数线性增长仍在 PLAN_LLM_TIMEOUT_MS 内）。
 */
export const PLAN_BATCH = 60
/** D121 主题结论缓存版本：归纳提示词/主题语义变化时 +1，旧缓存自然失效 */
export const TOPIC_CACHE_VERSION = 4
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
export const JUDGE_BATCH = 10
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
export const TOPIC_NAME_MAX = 12
/** D194 同标题、网址、模型下，只有相同规则才能复用主题判断。旧缓存未记录规则，统一失效。 */
export const topicFingerprintOf = (
    title: string,
    url: string,
    model: string,
    rulesHash: string,
    mode: 'prefer_existing' | 'fresh' = 'fresh',
    treeFingerprint = '',
): string => sha256Text(JSON.stringify([TOPIC_CACHE_VERSION, model, rulesHash, title.trim(), url, mode, treeFingerprint]))
export const CATEGORY_LEVEL_MAX = 20
export const MAX_TOPIC_SAMPLE = 4
/** 映射时附带的现有目录上限（顶级目录与来源子树优先，其后按书签数降序；其余目录走确定性同名匹配兜底） */
export const MAX_MAPPING_FOLDERS = 200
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
 * - PLAN_MAP_TIMEOUT_MS（300s）：每页目录映射的超时上限。页大小单独受输入预算约束，完成页落检查点。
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

export interface RawVerdict {
    use: 'site' | 'content' | 'unsure'
    topic: string
    subtopic: string
    topicKey: string
    subKey: string | null
    confidence: number
    reason: string
}

export interface TopicResult {
    evidence?: string
    index?: number
    use?: string
    topic?: string
    subtopic?: string
    confidence?: number
    reason?: string
}

export interface JudgeResult {
    index?: number
    material?: boolean
    confidence?: number
    category?: unknown
    /** D100：判定理由码（material=false 时），随 page_kind_reason 落库 */
    reason?: string
}

export interface JudgeCandidate {
    it: OrganizeTaskItemRow
    bm: BookmarkRow
    type: string
    signals: string[]
    excerpt: string
    evidence: 'cache' | 'crawl' | 'url_rule' | 'verdict_cache'
    /** 正文指纹（sha256）；url_rule 条目无正文为 null——判定写回仅对有指纹的条目生效 */
    fingerprint: string | null
}

export interface SubAgg {
    count: number
    samples: string[]
}
export interface TopicAgg {
    count: number
    samples: string[]
    subs: Map<string, SubAgg>
}

export interface TaxonomyMeta {
    version: number
    count: number
    minItems: number
    source: 'generated' | 'reused'
    categories: Array<{ name: string; description: string }>
}

/** ③ 映射候选目录池条目（原 planWithAi 内联类型，提升为契约） */
export interface PoolEntry {
    name: string
    count: number
    path: string
    samples: string[]
    top: boolean
    inSource: boolean
    aiCreated: boolean
}

/**
 * planWithAi 编排上下文：五阶段共享的状态。
 * 引用类型（Map/数组）各阶段以别名原地读写；tree/taxonomyMeta 由阶段末写回。
 */
export interface PlanContext {
    ambiguousKeys: Set<string>
    vision: import('./agent-vision').OrganizeVision
    host: PlanHost
    task: OrganizeTaskRow
    store: Store
    library: boolean
    root: FolderRow | null | undefined
    scopeName: string
    preferExistingDirs: boolean
    treeFingerprint: string
    categoryCount: number
    fixedTaxonomy: Array<{ name: string; description: string }> | null
    userRules: string[]
    usable: OrganizeTaskItemRow[]
    plans: Map<string, ItemPlan>
    verdicts: Map<string, RawVerdict>
    modelTag: string
    /** D123 二分隔离预算：整个规划阶段共享（正常批次不计，只有拒收后的拆批定位调用计入） */
    isolationBudget: { calls: number }
    tree: Map<string, TopicAgg>
    taxonomyMeta: TaxonomyMeta | null
    pool: Map<string, PoolEntry>
    fallback: Map<string, string | null>
    folderNodes: FolderNode[]
    nodeByKey: Map<string, FolderNode>
    categories: Array<{ path: string; existedBefore: boolean }>
}
