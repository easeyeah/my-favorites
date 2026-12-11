/**
 * D142 B：popup 自动分类默认选中的置信门槛（单点，D102②）。
 *
 * 缘起：qwmkv.com（陌生域名 + 通用站名）被 LLM 塞「其他 90%」，popup 默认选中首选候选
 * → 错误兜底成默认项。门槛之下不替用户做主：候选区明示「拿不准，请你选」，
 * 主按钮退回「确定收藏到收纳盒」（异步分类有正文取证，比 popup 元数据猜测更准）。
 *
 * 常数即决策（D102④）：0.6 = 「值得默认」与「需要人确认」的分界——
 * 服务端兜底目录 cap 0.5（CATCH_ALL_CONFIDENCE_CAP）天然落在门槛之下。
 */
export const SUGGEST_DEFAULT_CONFIDENCE = 0.6

export function isConfidentCandidate(c: { confidence?: number } | null | undefined): boolean {
    return !!c && (c.confidence ?? 0) >= SUGGEST_DEFAULT_CONFIDENCE
}

/** 默认选中：仅首选候选过阈时返回其 folderId，否则空（不默认） */
export function pickDefaultFolderId(
    candidates: Array<{ folderId: string; confidence?: number }> | null | undefined,
): string {
    const top = candidates?.[0]
    return isConfidentCandidate(top) ? top!.folderId : ''
}