/**
 * D166 提取层图片保留：`<img>` → Markdown 图片标记 `![说明](URL)`。
 *
 * 提取层（扩展 Readability / 服务端粗取）只取文本会丢掉页面插图——插图是资料内容的
 * 一部分（封面/示意图/参数图）。提取时转成 md 图片标记：提纯 prompt 要求原样保留、
 * 查看文档渲染为 <img>（外链直连 + no-referrer）、.md 导出原生支持。
 *
 * 噪音过滤（尽量保留的边界）：logo/icon/avatar/banner/sprite 类与显式小尺寸（<120px）
 * 视为站点装饰，不进正文；单页图片标记数封顶（防图片站标记洪水）。
 */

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
    const altText = (alt || '插图').replace(/[[\]]/g, '').trim() || '插图'
    const dest = /[\s()]/.test(src) ? `<${src}>` : src
    return `![${altText}](${dest})`
}

/** 站点装饰图判定：src/alt 特征 + 显式小尺寸（width/height 属性） */
export function isNoiseImage(srcRaw: string, alt: string, width?: number, height?: number): boolean {
    if (/logo|icon|avatar|sprite|banner|qr[-_]?code|\/ad[s]?\/|[_-]ad[s]?[_-]/i.test(`${srcRaw} ${alt}`)) return true
    if (width !== undefined && width > 0 && width < 120) return true
    if (height !== undefined && height > 0 && height < 120) return true
    return false
}

/** 单页图片标记数上限：防图片站标记洪水（D62 涓流口径的静态边界） */
export const MAX_PAGE_IMAGES = 30
