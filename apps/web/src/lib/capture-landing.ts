/**
 * D143：系统分享（Web Share Target，GET 模式）落地解析——把 /?url=&text=&title= 归一为
 * `#bookmarks?add=` 落地（与 bookmarklet 共用同一落地消费点，D102②）。
 * 分享内容形态不稳定：优先 url 参数，其次从 text 中提取首个 http(s) 链接；都不含则视为无效分享。
 */
export function shareParamsToAdd(search: string): { url: string; title?: string } | null {
    const qs = new URLSearchParams(search)
    const explicit = (qs.get('url') ?? '').trim()
    const validExplicit = /^https?:\/\//i.test(explicit) ? explicit : ''
    const text = qs.get('text') ?? ''
    const fromText = /https?:\/\/[^\s"'<>]+/i.exec(text)?.[0] ?? ''
    const url = validExplicit || fromText
    if (!url) return null
    const title = (qs.get('title') ?? '').trim()
    return { url, ...(title ? { title } : {}) }
}