/** D245：从收藏网址抽出基础网址。只保留 host 与站点根，不保留路径、查询和用户信息。 */

export interface BaseUrlRecord {
    /** URL host，小写，含非默认端口 */
    host: string
    /** 站点基础网址，固定 https 根路径 */
    baseUrl: string
}

export function baseUrlFromBookmark(raw: string): BaseUrlRecord | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null
    let parsed: URL
    try {
        parsed = new URL(raw.trim())
    } catch {
        return null
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.host.toLowerCase()
    if (!host) return null
    return { host, baseUrl: `https://${host}/` }
}
