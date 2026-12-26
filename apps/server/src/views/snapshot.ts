import { parse, serialize, defaultTreeAdapter, html as htmlSpec, type DefaultTreeAdapterTypes as Tree } from 'parse5'
import { partText } from '../services/search/mhtml-text'
import { resourceUrl, SnapshotResources } from './snapshot-resources'
export { extractHtmlFromMhtml } from '../services/search/mhtml-text'

const CONTENT_POLICY = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"
export const SNAPSHOT_VIEW_POLICY = CONTENT_POLICY + '; frame-src about:'
const elements = new Set(('html head body style div span main header footer nav section article aside h1 h2 h3 h4 h5 h6 p pre code blockquote ul ol li dl dt dd figure figcaption img picture source table thead tbody tfoot tr td th caption col colgroup strong b em i s del ins u small sup sub mark br hr wbr details summary a label address time abbr cite kbd samp var q ruby rt rp bdi bdo progress meter').split(' '))
const omitSubtree = new Set('script noscript template iframe frame frameset object embed form textarea select audio video canvas portal fencedframe'.split(' '))
const svgElements = new Set('svg g path rect circle ellipse line polyline polygon defs clipPath mask linearGradient radialGradient stop symbol use title desc text tspan'.split(' '))
const attributes = new Set('class id title lang dir hidden role alt width height colspan rowspan scope start reversed open datetime media type viewBox d fill fill-rule fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-opacity opacity transform preserveAspectRatio x y x1 x2 y1 y2 cx cy r rx ry points offset stop-color clip-path mask gradientUnits gradientTransform'.split(' '))
// Bound recursive tree traversal and the subsequent serializer on malformed/deep documents.
const MAX_TREE_DEPTH = 256
const attr = (el: Tree.Element, name: string) => el.attrs.find(a => a.name === name)?.value ?? ''
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

export function sanitizeSnapshotHtml(source: string, resources = new SnapshotResources()): string {
    const doc = parse(source)
    let base = resources.root?.location ?? ''
    const html = doc.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'html')!
    const head = html.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'head')
    const baseTag = head?.childNodes.find((n): n is Tree.Element => 'tagName' in n && n.tagName === 'base' && !!attr(n, 'href'))
    if (baseTag) base = resourceUrl(attr(baseTag, 'href'), base)
    if (head) head.attrs = []

    function clean(parent: Tree.ParentNode, depth: number) {
        if (depth > MAX_TREE_DEPTH) { parent.childNodes = []; return }
        parent.childNodes = parent.childNodes.filter(node => {
            if (!('tagName' in node)) return node.nodeName === '#text'
            const tag = node.tagName
            if (omitSubtree.has(tag)) return false
            if (tag === 'link') {
                if (!attr(node, 'rel').toLowerCase().split(/\s+/).includes('stylesheet')) return false
                const css = resources.stylesheet(attr(node, 'href'), base)
                if (!css) return false
                node.nodeName = node.tagName = 'style'
                node.attrs = node.attrs.filter(a => a.name === 'media')
                defaultTreeAdapter.insertText(node, css)
                return true
            }
            if (tag === 'style') {
                const css = node.childNodes.map(n => 'value' in n ? n.value : '').join('')
                node.childNodes = []
                defaultTreeAdapter.insertText(node, resources.css(css, base))
            }
            if (node.namespaceURI === htmlSpec.NS.SVG) {
                if (!svgElements.has(tag)) return false
            } else if (!elements.has(tag)) {
                if (!node.childNodes.length) return false
                node.nodeName = node.tagName = 'div'
                node.namespaceURI = htmlSpec.NS.HTML
            }
            const src = attr(node, 'src')
            const candidates = attr(node, 'srcset')
            node.attrs = node.attrs.filter(a => {
                if (a.name === 'style') { a.value = resources.css(a.value, base); return true }
                if (tag === 'use' && a.name === 'href') return /^#[\w.-]+$/.test(a.value)
                return attributes.has(a.name) || a.name.startsWith('data-') || a.name.startsWith('aria-')
            })
            if (tag === 'img' || tag === 'source') {
                if (tag === 'source' && node.parentNode?.nodeName !== 'picture') return false
                const image = src && resources.asset(src, base)
                if (image && tag === 'img') node.attrs.push({ name: 'src', value: image })
                const set: string[] = []
                for (const match of candidates.matchAll(/(?:^|,\s*)([^\s,]+)\s*(\d+(?:\.\d+)?[wx])?(?=\s*(?:,|$))/g)) {
                    const uri = resources.asset(match[1]!, base)
                    if (uri) set.push(uri + (match[2] ? ' ' + match[2] : ''))
                }
                if (set.length) node.attrs.push({ name: 'srcset', value: set.join(', ') })
            }
            clean(node, depth + 1)
            return true
        })
    }
    clean(doc, 0)
    return serialize(doc)
}

/** Isolate archived CSS from viewer controls. Embed the policy in both documents for blob/srcdoc clients. */
export function renderSnapshotViewer(content: string, opts: { snapshotId: string; title: string }): string {
    const policy = (value: string) => '<meta http-equiv="Content-Security-Policy" content="' + value + '">'
    const inner = '<!doctype html>' + content.replace('<head>', '<head>' + policy(CONTENT_POLICY))
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">${policy(SNAPSHOT_VIEW_POLICY)}
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(opts.title)} · 快照</title>
<style>body{margin:0;height:100vh;display:flex;flex-direction:column;font:14px/1.5 system-ui,sans-serif;color:#27272a}
header{display:flex;align-items:center;gap:1rem;padding:.55rem 1rem;background:#f4f4f5}header a{margin-left:auto;color:#4338ca}iframe{flex:1;width:100%;border:0}</style>
</head><body><header><span>页面快照</span><a href="/api/v1/snapshots/${encodeURIComponent(opts.snapshotId)}/download">下载原始 MHTML</a></header>
<iframe sandbox="" referrerpolicy="no-referrer" title="快照内容" srcdoc="${esc(inner)}"></iframe></body></html>`
}

export function buildSnapshotView(mhtml: string, opts: { snapshotId: string; title: string }) {
    const resources = new SnapshotResources(mhtml)
    if (!resources.root) return { ok: false, html: null, reason: 'no_html_part' }
    const html = sanitizeSnapshotHtml(partText(resources.root), resources)
    return { ok: true, html, viewer: renderSnapshotViewer(html, opts) }
}
