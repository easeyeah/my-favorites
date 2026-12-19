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
import { decodeHtmlEntities, imageReference, isNoiseImage, isPeripheralImageRegion, mdImageMarker, MAX_PAGE_IMAGES } from '@mf/shared'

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
        // Readability 默认序列化为 HTML 字符串。保留节点才能在剥离 DOM 前读到图注及邻段。
        for (const img of Array.from(clone.querySelectorAll?.('img') ?? [])) {
            for (let el: Element | null = img; el; el = el.parentElement) {
                if (isPeripheralImageRegion([el.localName, el.id, el.className, el.getAttribute('role')].join(' '))) {
                    img.remove()
                    break
                }
            }
        }
        const article = new Readability(clone, { serializer: node => node }).parse()
        // D166：链接保留——textContent 会丢掉全部 <a href>（资源类页面的下载地址/网盘链接
        // 是核心内容），锚点转 Markdown 链接后再取文本；实体解码（源站常输出 &#NNNN; 字面量）。
        const content = (article?.content ?? null) as Element | null
        if (content) {
            // D166 插图保留：<img> → `![alt](src)`（logo/图标/小尺寸装饰过滤；相对地址解析；单页封顶）
            const base = doc.location?.href ?? undefined
            const seenImages = new Set<string>()
            let imageCount = 0
            const num = (v: string | null): number | undefined => {
                const n = Number.parseInt(v ?? '', 10)
                return Number.isFinite(n) ? n : undefined
            }
            for (const img of Array.from(content.querySelectorAll('img'))) {
                const src = img.getAttribute('data-src') || img.getAttribute('data-original') || img.getAttribute('src') || ''
                const caption = img.closest?.('figure')?.querySelector('figcaption')?.textContent?.trim() ?? ''
                const paragraph = img.closest?.('p,figure,li')
                const nearby = [paragraph?.textContent, paragraph?.previousElementSibling?.textContent?.slice(-160)].join(' ')
                const marker = mdImageMarker(
                    src,
                    caption || img.getAttribute('alt') || '',
                    base,
                )
                const drop = !marker || seenImages.has(src) || imageCount >= MAX_PAGE_IMAGES || isNoiseImage(src, img.getAttribute('alt') ?? '', num(img.getAttribute('width')), num(img.getAttribute('height')), caption || (img.closest?.('figure') ? '正文配图' : '') || (imageReference(nearby) ? nearby : ''))
                img.replaceWith((img.ownerDocument ?? doc).createTextNode(drop ? ' ' : '\n\n' + marker + '\n\n'))
                if (marker && !drop) {
                    seenImages.add(src)
                    imageCount += 1
                }
            }
            for (const a of Array.from(content.querySelectorAll('a[href]'))) {
                const href = a.getAttribute('href')
                const text = (a.textContent ?? '').replace(/\s+/g, ' ').trim()
                if (!href) continue
                const md = text.startsWith('![') ? text : text ? `[${text}](${href})` : href
                a.replaceWith((a.ownerDocument ?? doc).createTextNode(md))
            }
            for (const block of Array.from(content.querySelectorAll('p,li,figure,figcaption,h1,h2,h3,h4,pre,br'))) {
                block.after('\n\n')
            }
        }
        const text = decodeHtmlEntities((content?.textContent ?? article?.textContent ?? '').replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim())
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
