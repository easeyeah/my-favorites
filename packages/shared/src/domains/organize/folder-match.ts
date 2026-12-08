/**
 * D99 统一落点解析：自动分类信号（规则类目 / LLM category / 域名偏好缓存 / 整理主题名）
 * → 库内已有目录。所有自动归位路径共用同一副「复用梯子」，本地已有目录优先——
 * 找不到才轮到各路径自己的新建门槛（收纳盒 D71、整理任务 D94/D95）。
 * 本模块只回答「库内有没有现成落点」，不决定要不要新建目录。
 */
import { stripFolderCodePrefix } from './classify-rules'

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

    const segments = category
        .split(/[\/／]/)
        .map(part => part.trim())
        .filter(Boolean)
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
