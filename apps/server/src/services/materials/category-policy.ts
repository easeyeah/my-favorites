/** 单篇直接归入大类；至少三份资料共享主题，才值得在整理预览中独立成组。 */
export const MIN_NEW_MATERIAL_SUBCATEGORY_ITEMS = 3
/** 与整理任务共用输入预算，分面按使用次数排序，约束随模型请求发送的词表大小。 */
export const MATERIAL_CATEGORY_CONTEXT_LIMIT = 150
export const MATERIAL_CATEGORY_GUIDANCE =
    'category 为一至两级数组。优先原样复用语义相符的已有分类，单篇通常只给一个稳定的大类。没有合适的已有分类时优先考虑技术开发、商业财经、生活服务、学习教育、创意设计、娱乐内容或工具资源。专有名词、工具名和具体技术优先作为标签。'

export function resolveMaterialCategory(path: string, existing: ReadonlySet<string>, support = 1): string {
    if (existing.has(path) || support >= MIN_NEW_MATERIAL_SUBCATEGORY_ITEMS) return path
    return path.split('/')[0]!
}
