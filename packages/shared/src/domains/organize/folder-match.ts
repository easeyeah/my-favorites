/**
 * D99 统一落点解析：自动分类信号（规则类目 / LLM category / 域名偏好缓存 / 整理主题名）
 * → 库内已有目录。所有自动归位路径共用同一副「复用梯子」，本地已有目录优先——
 * 找不到才轮到各路径自己的新建门槛（收纳盒 D71、整理任务 D94/D95）。
 * 本模块只回答「库内有没有现成落点」，不决定要不要新建目录。
 */
import { stripFolderCodePrefix } from './classify-rules'

/**
 * D144：层级类目名拆分唯一口径——模型输出 / 手动输入里的「娱乐\\视频」「A > B」按常见
 * 分隔符切成段，供层级复用与逐级建子目录消费（popup 新建、收纳盒落点共用）。
 * 连字符/点号不算分隔符（属于目录名本身），空段丢弃。
 */
const CATEGORY_SEPARATOR = /\s*(?:->|→|\/|／|\\|＼|›|»|>|＞)\s*/

export function splitCategoryPath(raw: string): string[] {
    return raw
        .split(CATEGORY_SEPARATOR)
        .map(seg => seg.trim())
        .filter(Boolean)
}

/** 候选目录的最小形状（store FolderRow / 各计划路径目录行的公共子集） */
export interface CategoryFolderCandidate {
    id: string
    name: string
    parent_id: string | null
    is_system_inbox?: number | null
}

/**
 * ① 精确名：全层级首个命中。调用方传 listFolders 的结果（D111 按名称排序，名称分不出先后时
 * 仍是 sort 序）——同名多行时与 findFolderByName 取到同一行（先建的在前）
 */
export function matchFolderExact<T extends CategoryFolderCandidate>(
    folders: readonly T[],
    name: string,
): T | undefined {
    const want = name.trim()
    if (!want) return undefined
    return folders.find(f => !f.is_system_inbox && f.name === want)
}

/**
 * ② 编号前缀归一化：在给定集合内剥「单字母+可选数字」前缀对比，唯一才命中（歧义不猜）。
 * 候选集合由调用方给定——全库口径传顶级目录，范围解析（子树/兄弟）传范围内的目录。
 */
export function matchFolderByCodePrefix<T extends CategoryFolderCandidate>(
    folders: readonly T[],
    name: string,
): T | undefined {
    const trimmed = name.trim()
    const want = stripFolderCodePrefix(trimmed)
    if (!want) return undefined
    let hit: T | undefined
    for (const f of folders) {
        if (f.is_system_inbox || f.name === trimmed) continue
        if (stripFolderCodePrefix(f.name) === want) {
            if (hit) return undefined // 两个候选剥前缀后同名：歧义，不猜
            hit = f
        }
    }
    return hit
}

/**
 * 全库标准口径（收纳盒规则/LLM 归位、popup suggest、域名偏好）：
 * 精确名（全层级）→ 顶级编号前缀 → 层级路径复用最深已有节点 → 唯一叶子名。
 */
export function matchCategoryFolderGlobally<T extends CategoryFolderCandidate>(
    folders: readonly T[],
    category: string,
): T | undefined {
    const direct =
        matchFolderExact(folders, category) ??
        matchFolderByCodePrefix(
            folders.filter(f => f.parent_id === null),
            category,
        )
    if (direct) return direct

    const segments = splitCategoryPath(category)
    if (segments.length < 2) return undefined

    let current: T | undefined
    let candidates = folders.filter(f => f.parent_id === null)
    for (const segment of segments) {
        const hit =
            matchFolderExact(candidates, segment) ??
            matchFolderByCodePrefix(candidates, segment)
        if (!hit) break
        current = hit
        candidates = folders.filter(f => f.parent_id === hit.id)
    }

    if (current) return current

    const leaf = segments.at(-1)
    return leaf
        ? matchFolderExact(folders, leaf) ?? matchFolderByCodePrefix(folders, leaf)
        : undefined
}

/**
 * D157：LLM freeSuggestion.primary → 本地顶级领域目录（语义锚定）。
 * 模型的一级类目是通用词（「开发技术」「云通信」），与用户目录名（「开发」「影音」）存在
 * 包含/同义关系——精确名与编号前缀之外，追加「唯一包含归一」：查询包含目录名、或目录名包含查询
 * （双方剥编号前缀后 ≥2 字），同层唯一才命中，歧义不猜。只用于语义锚定（freeSuggestion → 本地
 * 领域父级），不用于落点解析主梯子（那边保持精确/前缀/层级三档，避免模糊匹配扩大误伤面）。
 */
export function matchDomainLoose<T extends CategoryFolderCandidate>(
    folders: readonly T[],
    name: string,
): T | undefined {
    const q = stripFolderCodePrefix(name.trim())
    if (q.length < 2) return undefined
    const topLevel = folders.filter(f => f.parent_id === null && !f.is_system_inbox)
    const direct = matchFolderExact(topLevel, q) ?? matchFolderByCodePrefix(topLevel, q)
    if (direct) return direct
    let hit: T | undefined
    for (const f of topLevel) {
        const n = stripFolderCodePrefix(f.name)
        if (n.length < 2) continue
        if (q.includes(n) || n.includes(q)) {
            if (hit) return undefined // 两个目录都被包含归一命中：歧义不猜
            hit = f
        }
    }
    return hit
}
