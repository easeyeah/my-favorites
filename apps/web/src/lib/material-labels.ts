/** 资料扫描/转换失败原因 → 人话文案（从 library.tsx 抽出，便于单测与复用）。 */

export function scanReasonLabel(reason: string): string {
    const r = reason || 'crawl_failed'
    if (r.startsWith('privacy')) return '隐私域名：不抓取'
    if (/HTTP 404|\b404\b/.test(r)) return '页面打不开（404）'
    if (/HTTP 403|\b403\b/.test(r)) return '访问被拒绝（403）'
    if (/timeout|timed out/i.test(r)) return '抓取超时'
    if (/ENOTFOUND|ECONN|EHOSTUNREACH/i.test(r)) return '域名无法解析 / 连接失败'
    if (r.startsWith('crawl_failed:')) return `抓取失败：${r.slice('crawl_failed:'.length).slice(0, 60)}`
    if (r === 'content_too_thin') return '正文过少（不像内容页）'
    if (r === 'not_content_page') return '判定为非内容页'
    if (r === 'previously_judged_entry') return '此前已判定为入口页，保留书签'
    if (r === 'judge_llm_unavailable') return 'AI 不可用：未判定，书签保留原位'
    if (r === 'model_output_incomplete') return '模型输出不完整：未判定，书签保留原位'
    if (r === 'low_confidence_kept_bookmark') return '把握不足：保留书签（不转资料）'
    // D100 判定理由码（material-judge 结构化判定产出，随 page_kind_reason 落库）
    if (r === 'repo_entry') return '代码仓库页：README 是项目入口，非独立成篇内容（可右键显式转资料）'
    if (r === 'home_entry') return '官网/工具首页：内容壳'
    if (r === 'list_page') return '列表 / 导航 / 搜索结果页'
    if (r === 'login_page') return '登录页'
    if (r === 'forum_page') return '论坛 / 社区页'
    if (r === 'ambiguous') return '页面形态不明确：保守保留书签'
    return r
}

/** D100 显式转资料失败原因 → 可读文案（前缀形态的抓取失败先人话化再查表） */
export function convertFailText(reason: string): string {
    if (/BodyTooLargeError/i.test(reason))
        return '页面超过抓取大小上限——已用放宽预算重抓仍超限；可在浏览器打开该页让扩展捕获正文后再转'
    if (/^crawl_failed:/i.test(reason)) return `抓取失败：${reason.slice('crawl_failed:'.length, 80)}`
    return CONVERT_FAIL_TEXT[reason] ?? reason
}

/** D100 显式转资料失败原因 → 可读文案 */
export const CONVERT_FAIL_TEXT: Record<string, string> = {
    privacy_domain: '隐私域名/私密书签：永不抓取，不转资料',
    content_too_thin: '抓不到足够正文（可能需要先在浏览器打开该页让扩展捕获）',
    home_entry: '网站首页是入口，不能转成资料',
    material_dismissed: '这条此前被移出过资料库（资料页底部「已移出的资料」可恢复）',
    bookmark_archived: '书签已归档，先取消归档再转资料',
    not_found: '书签不存在（可能已被删除）',
    invalid_url: '链接无法解析，不是可转资料的形态',
    materialize_failed: '资料入库失败，请重试',
}

/**
 * D89 内容页转资料：SSE 逐条进度 + 可随时停止；抓取失败的条目进入「建议丢弃」清单，
 * 归档 / 删除都由用户确认（红线③：系统永不自动删除）。?mock 走模拟流。
 */
