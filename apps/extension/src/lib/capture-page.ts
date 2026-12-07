/**
 * 页面正文捕获（D97 前置改造：Readability 主干提取 + innerText 兜底）。
 *
 * 背景：旧捕获取 document.body.innerText——整页所有文字（导航/侧栏/页脚/cookie
 * 横幅全在），官网营销文案把判定与向量的输入质量拉垮。Readability 在浏览器
 * live DOM 上跑（零 DOM 库依赖），抽不出主干本身就是「入口页」信号。
 *
 * 运行约束：本模块被未列出脚本 capture-extractor.ts 以 files 方式注入执行——
 * MV3 隔离世界禁 eval，@mozilla/readability 不能经 executeScript func 序列化。
 */
import { Readability } from '@mozilla/readability'

export interface PageCaptureResult {
    title: string
    description: string | null
    favicon: string | null
    text: string | null
    ogImage: string | null
    /** readability = 主干提取成功；innertext = 回退整页文本（旧口径） */
    mode: 'readability' | 'innertext'
}

/** 主干提取的最低可接受正文长度（低于则视为抽不出 → 回退） */
const MIN_ARTICLE_CHARS = 200

export function extractCapture(doc: Document): PageCaptureResult {
    const meta = (sel: string): string | null => (doc.querySelector(sel) as HTMLMetaElement | null)?.content ?? null
    const description = meta('meta[name="description"]') ?? meta('meta[property="og:description"]')
    const favicon = (doc.querySelector('link[rel~="icon"]') as HTMLLinkElement | null)?.href ?? null
    // og:image 作为视频封面/文章封面/图片主图线索（绝对 URL 上行，服务端 server_fetch 落盘）
    const ogRaw = meta('meta[property="og:image"]') ?? meta('meta[name="twitter:image"]')
    let ogImage: string | null = null
    if (ogRaw) {
        try {
            ogImage = new URL(ogRaw, doc.location?.href ?? undefined).toString()
        } catch {
            ogImage = null
        }
    }

    // 主干提取：克隆文档（Readability.parse 会改写 DOM，不能动 live 页面）
    try {
        const clone = doc.cloneNode(true) as Document
        const article = new Readability(clone).parse()
        const text = (article?.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (text.length >= MIN_ARTICLE_CHARS) {
            return {
                title: article?.title || doc.title,
                description,
                favicon,
                text: text.slice(0, 20000),
                ogImage,
                mode: 'readability',
            }
        }
    } catch {
        // 非文章页/受限结构：走兜底（抽不出主干本身是入口页特征）
    }

    // 兜底：旧口径 innerText（需要布局，必须用 live 文档）
    const root = doc.querySelector('article') ?? doc.body
    const text = (root?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 20000)
    return {
        title: doc.title,
        description,
        favicon,
        text: text || null,
        ogImage,
        mode: 'innertext',
    }
}
