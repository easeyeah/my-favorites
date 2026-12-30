/** D283：分类取证先去掉页头页脚和导航，再优先用正文地标。
 *  1200 字预算若被语言切换、Download 导航吃光，模型只能看见安装入口，
 *  会把软件官网锁成「软件下载」。资料抓取仍走 extractPageSnippet 全文口径（D166）。 */
import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { extractPageSnippet } from './crawl'

/** 正文地标至少要有这么多可见文字，才丢掉 chrome 后的其余页面。 */
export const CLASSIFY_MAIN_MIN_CHARS = 80

const CHROME_TAGS = new Set(['nav', 'header', 'footer', 'aside'])
const CHROME_ROLES = new Set(['navigation', 'banner', 'contentinfo', 'complementary'])

function isElement(node: Tree.Node): node is Tree.Element {
    return 'tagName' in node
}

function attr(el: Tree.Element, name: string): string {
    return el.attrs.find(a => a.name === name)?.value ?? ''
}

function rolesOf(el: Tree.Element): string[] {
    return attr(el, 'role').toLowerCase().split(/\s+/).filter(Boolean)
}

function isChrome(el: Tree.Element): boolean {
    if (CHROME_TAGS.has(el.tagName)) return true
    return rolesOf(el).some(role => CHROME_ROLES.has(role))
}

function textOf(node: Tree.Node): string {
    if (node.nodeName === '#text' && 'value' in node) return node.value
    if (!('childNodes' in node)) return ''
    return node.childNodes.map(textOf).join(' ')
}

function visibleChars(node: Tree.Node): number {
    return textOf(node).replace(/\s+/g, ' ').trim().length
}

function removeChrome(parent: Tree.ParentNode): void {
    parent.childNodes = parent.childNodes.filter(node => !(isElement(node) && isChrome(node)))
    for (const node of parent.childNodes) {
        if (isElement(node)) removeChrome(node)
    }
}

function findFirst(parent: Tree.ParentNode, pred: (el: Tree.Element) => boolean): Tree.Element | null {
    for (const node of parent.childNodes) {
        if (!isElement(node)) continue
        if (pred(node)) return node
        const hit = findFirst(node, pred)
        if (hit) return hit
    }
    return null
}

function findBody(doc: Tree.Document): Tree.Element | null {
    const html = doc.childNodes.find((n): n is Tree.Element => isElement(n) && n.tagName === 'html')
    return html?.childNodes.find((n): n is Tree.Element => isElement(n) && n.tagName === 'body') ?? null
}

function classifyHead(html: string): string {
    const title = /<title\b[^>]*>[\s\S]*?<\/title>/i.exec(html)?.[0] ?? ''
    const metas = [...html.matchAll(/<meta\b[^>]*>/gi)]
        .map(m => m[0])
        .filter(tag => /(?:name|property)=["'](?:og:)?description["']/i.test(tag))
    return title + metas.join('')
}

function isMainLandmark(el: Tree.Element): boolean {
    return el.tagName === 'main' || rolesOf(el).includes('main')
}

/** 分类专用 HTML：保留标题和描述，去掉导航类区块，正文地标足够长时只取该地标。 */
export function prepareClassifyHtml(html: string): string {
    const doc = parse(html)
    removeChrome(doc)
    const main = findFirst(doc, isMainLandmark)
    const body = findBody(doc)
    const source =
        main && visibleChars(main) >= CLASSIFY_MAIN_MIN_CHARS
            ? serialize(main)
            : body
              ? serialize(body)
              : serialize(doc)
    return `<html><head>${classifyHead(html)}</head><body>${source}</body></html>`
}

export function extractClassifySnippet(
    html: string,
    maxChars: number,
    baseUrl?: string,
): { title: string | null; description: string | null; text: string } {
    const prepared = prepareClassifyHtml(html)
    const snippet = extractPageSnippet(prepared, maxChars, baseUrl)
    // 标题已单独取证。剥标签后 head 文字会混进正文，下载页会变成「Download · 产品名」开头。
    const text = extractPageSnippet(prepared.replace(/<head\b[\s\S]*?<\/head>/i, ' '), maxChars, baseUrl).text
    return { title: snippet.title, description: snippet.description, text }
}
