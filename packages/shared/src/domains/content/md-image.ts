/** 正文捕获使用的 Markdown 图片标记、上下文信号和采集上限。 */

/** 非外链形态（data:/javascript:/相对路径无法解析时）不保留 */
export function mdImageMarker(srcRaw: string, alt: string, baseUrl?: string): string {
    let src = srcRaw.trim()
    if (!src) return ''
    if (baseUrl) {
        try {
            src = new URL(src, baseUrl).toString()
        } catch {
            /* 解析失败保持原值，后续 https 校验兜底 */
        }
    }
    if (!/^https?:\/\//i.test(src)) return ''
    const altText = (alt || '插图').replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim() || '插图'
    const dest = src.replace(/[()\s<>]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
    return `![${altText}](${dest})`
}

/** 站点装饰图判定：src/alt 特征 + 显式小尺寸（width/height 属性） */
export function isNoiseImage(srcRaw: string, alt: string, width?: number, height?: number, context = ''): boolean {
    if (context.trim()) return false // 原文图注或明确引用优先于文件名与尺寸

    if (/(?:^|[^a-z])(?:logo|icon|avatar|sprite|banner|qr[-_]?code|ads?)(?:[^a-z]|$)/i.test(`${srcRaw} ${alt}`)) return true
    if (width && height && width <= 32 && height <= 32 && !alt.trim()) return true
    return false
}

/** 单页图片标记数上限：防图片站标记洪水（D62 涓流口径的静态边界） */
export const MAX_PAGE_IMAGES = 30


/** 常见页面组件的语义名称；只影响该区域的图片，正文和下载链接照常提取。 */
export function isPeripheralImageRegion(name: string): boolean {
    return /(?:^|[\s_-])(?:nav|navigation|footer|banner|advertisement|sidebar|related|recommend(?:ed|ations)?|social|share|avatar|author-bio)(?:$|[\s_-])/i.test(name)
}

export function imageReference(text: string): boolean {
    return /如图|见图|下图|上图|所示|图\s*[一二三四五六七八九十\d]|截图|示意图|扫码|扫描.{0,6}二维码|\b(?:figure|fig\.|screenshot|diagram)\s*\d*/i.test(text)
}
