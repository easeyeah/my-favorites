/**
 * SQLite LIKE 字面量匹配（D175）。
 * 旧实现剥掉 %/_ 后，仅含通配符的查询会变成 %% 匹配全库——统一检索与旧 /search 共用本函数。
 * ESCAPE 字符固定为反斜杠，与 SQL `ESCAPE '\\'` 配套。
 */
export const LIKE_ESCAPE_CHAR = '\\'

/** 去掉首尾空白后构造 `%escaped%`；空串返回 null（调用方应直接返回空结果，禁止全库） */
export function likeContainsPattern(q: string): string | null {
    const t = q.trim()
    if (!t) return null
    return `%${escapeLikeLiteral(t)}%`
}

/** 转义 % _ \，使它们在 LIKE 中按字面匹配 */
export function escapeLikeLiteral(raw: string): string {
    return raw.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}
