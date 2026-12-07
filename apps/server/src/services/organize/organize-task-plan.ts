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
 *
 * 按职责拆分（本文件保持原导出面，消费方零改动）：
 * plan-contract 常数与类型契约 · plan-data 词表数据 · plan-helpers 纯函数助手 · plan-prompts 提示词 ·
 * plan-match 确定性目录复用 · plan-grouping D95 成组门槛 · plan-rule-only 规则降级 · plan-taxonomy D125 大类编排 ·
 * plan-topics ①②②.5 主题归纳 · plan-mapping ③ 目录映射 · plan-materials ④ 内容资料 · plan-placement ⑤ 书签落点 ·
 * plan-ai planWithAi 编排器
 */
export {
    PLAN_BATCH,
    TOPIC_CACHE_VERSION,
    ORGANIZE_CATEGORY_COUNT_DEFAULT,
    ORGANIZE_CATEGORY_COUNT_MIN,
    ORGANIZE_CATEGORY_COUNT_MAX,
    TAXONOMY_MIN_CATEGORY_ITEMS,
    TAXONOMY_VERSION,
    TAXONOMY_FALLBACK_MIN_OVERLAP,
    MIN_NEW_FOLDER_ITEMS_FRESH,
    MOVE_CONFIDENCE,
    MOVE_CONFIDENCE_FRESH,
    CONVERT_CONFIDENCE,
    MAX_NEW_FOLDERS,
    MAX_CATEGORIES,
    MAX_NEW_FOLDERS_LIBRARY,
    MAX_CATEGORIES_LIBRARY,
    MAX_NEW_TOP_FOLDERS,
    MAX_NEW_TOP_FOLDERS_FRESH,
    MIN_NEW_FOLDER_ITEMS,
    PLAN_LLM_TIMEOUT_MS,
    PLAN_MAP_TIMEOUT_MS,
    PlanError,
} from './plan-contract'
export type { FolderNode, TaskPlan, PlanDecision, ItemPlan, PlanOutcome, ChatMessage, PlanHost } from './plan-contract'
export { judgeGrouping, type GroupingOutcome } from './plan-grouping'
export { canonicalTopicName, relPathOf } from './plan-helpers'
export { matchExistingChildFolder, matchExistingTopFolder } from './plan-match'
export { planRuleOnly } from './plan-rule-only'
export { clampCategoryCount, applyTaxonomy, type TaxonomyApplied } from './plan-taxonomy'
export { planWithAi } from './plan-ai'
