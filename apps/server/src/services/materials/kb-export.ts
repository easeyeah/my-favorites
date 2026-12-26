/**
 * 知识库导出与资料文档渲染（D158 zip 批量 / D160 单条 Markdown 查看文档）。
 *
 *  - zip 批量导出：每条一个 .md（buildMaterialMarkdown 单一实现，与资料页行内同源），
 *    按「一级/二级」AI 分类分目录 + 根部 index.md 索引；materialWhere 单点筛选，流式无窗口；
 *  - 单条查看文档（D160）：把单条资料的 Markdown 渲染为自包含 HTML（新页签在线查看，
 *    web 注入「下载 .md / 打印存 PDF」工具栏）——文档外壳与批量 HTML 同一份（内联样式、
 *    meta CSP、打印样式、`<!--KB:TOOLBAR-->` 挂载点；下载/打印全走本地 blob）。
 *
 * 流式契约：zip 以 AsyncGenerator 产出，路由用 Readable.from 消费——内存峰值 =
 * 单批行 + 单条 md + 中央目录头，不缓存全集（NAS 内存红线；D104 无窗口）。
 * 空结果由路由前置 countFilteredMaterials 拦截（nothing_to_export），生成器不重复判空。
 * D160 撤净：批量合并单文档（md）与批量 HTML 随「导出知识库只留 zip」下线（含 slim 预扫与
 * kbExportStats 头部统计——零调用方不留尸）。
 */
import { materialBrandMark, materialFavicon } from '../../views/material-brand'
import { readingImages, readingMarkdown } from './reading-images'
import { formatPreviewCode } from './preview-code'
import { createHash } from 'node:crypto'
import { deflateRawSync } from 'node:zlib'
import { PRODUCT_NAME, zipChunks, type ZipEntryInput } from '@mf/shared'
import type { Store } from '../../db/store'
import type { MaterialFilter } from '../../db/store/rows'
import { buildMaterialMarkdown } from './materials'

/** 导出取数批大小：单批 SQLite 行内存可控，批间让出事件循环 */
export const MATERIAL_KB_EXPORT_BATCH = 100

/** 文件/目录名限长：与单条导出 filename* 同口径 */
const SEGMENT_MAX = 60

/** 条目清洗：去文件系统非法字符与控制字符、掐首尾空白（含 Windows 结尾点空格）、限长 */
function sanitizeSegment(raw: string): string {
    return raw
        .replace(/[\\/:*?"<>|\p{C}]/gu, '')
        .trim()
        .slice(0, SEGMENT_MAX)
        .replace(/[. ]+$/, '')
}

interface KbRow extends Record<string, unknown> {
    id: string
    type: string
    category: string | null
    title: string
    url_canonical: string
    url_raw: string
    created_at: string
    l1_summary: string | null
    l1_tags: unknown
    l2_text: string | null
    l2_clean_text: string | null
    snapshot_count: number
}

/** 逐批拉库的条目流（zip 唯一取数路径；与列表共用 materialWhere 单点） */
async function* exportRows(store: Store, filter: MaterialFilter): AsyncGenerator<KbRow> {
    for (let offset = 0; ; offset += MATERIAL_KB_EXPORT_BATCH) {
        const rows = store.listMaterialsForExport(filter, MATERIAL_KB_EXPORT_BATCH, offset)
        for (const r of rows) yield r as unknown as KbRow
        if (rows.length < MATERIAL_KB_EXPORT_BATCH) return
    }
}

/** category（"一级/二级"）→ 归档目录路径段；清洗后空段剔除，整体为空落「未分类」 */
function dirOf(category: string | null): string {
    const segs = (category ?? '')
        .split('/')
        .map(sanitizeSegment)
        .filter(Boolean)
    return segs.length > 0 ? segs.join('/') : '未分类'
}

interface KbIndex {
    total: number
    counts: Map<string, number>
    listing: Map<string, string[]>
}

/** 逐条登记统计（zip index 专用聚合） */
function tally(index: KbIndex, m: KbRow, dir: string, line: string): void {
    index.total += 1
    index.counts.set(dir, (index.counts.get(dir) ?? 0) + 1)
    const list = index.listing.get(dir) ?? []
    list.push(line)
    index.listing.set(dir, list)
}

function headerLines(total: number): string[] {
    return [`> 导出自 ${PRODUCT_NAME} 资料库 · ${new Date().toISOString()} · 共 ${total} 条`]
}

function tocSections(index: KbIndex): string[] {
    const lines = ['## 分类分布', '']
    for (const [dir, count] of index.counts) lines.push(`- ${labelOf(dir)}（${count}）`)
    lines.push('', '## 文件清单', '')
    for (const [dir, items] of index.listing) {
        lines.push(`### ${labelOf(dir)}`, '')
        lines.push(...items, '')
    }
    return lines
}

/** 分组展示名（目录路径 → 「一级 / 二级」） */
function labelOf(dir: string): string {
    return dir === '未分类' ? '未分类' : dir.split('/').join(' / ')
}

/** zip 条目流：逐条产出 <分类目录>/<标题>.md，末尾以累计统计产出 index.md */
async function* kbZipEntries(store: Store, filter: MaterialFilter): AsyncGenerator<ZipEntryInput> {
    const mtime = new Date()
    const index: KbIndex = { total: 0, counts: new Map(), listing: new Map() }
    const usedByDir = new Map<string, Set<string>>()
    for await (const m of exportRows(store, filter)) {
        const dir = dirOf(m.category)
        const base = sanitizeSegment(String(m.title ?? ''))
        let name = base ? `${base}.md` : `material-${m.id}.md`
        const used = usedByDir.get(dir) ?? new Set<string>()
        usedByDir.set(dir, used)
        if (used.has(name)) name = `${base || 'material'}-${m.id.slice(0, 8)}.md`
        used.add(name)
        const url = String(m.url_raw ?? m.url_canonical ?? '')
        tally(index, m, dir, `- ${String(m.title ?? '')} — ${url}`)
        yield { name: `${dir}/${name}`, content: buildMaterialMarkdown(m), mtime }
    }
    const lines = ['# 资料知识库索引', '', ...headerLines(index.total), '', ...tocSections(index)]
    yield { name: 'index.md', content: lines.join('\n'), mtime }
}

export function kbZipChunks(store: Store, filter: MaterialFilter): AsyncGenerator<Uint8Array> {
    return zipChunks(kbZipEntries(store, filter), d => deflateRawSync(d))
}

// ---------- 资料文档渲染（D160 单条在线查看；批量 HTML 已随「只留 zip」撤净） ----------

const HTML_ESCAPE: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (raw: string): string => raw.replace(/[&<>"']/g, c => HTML_ESCAPE[c]!)

/**
 * 提取正文常带源页面的 HTML 实体字面量（&nbsp;/&amp;/&lt;…）——按字面渲染会满屏 &nbsp; 噪音
 * （D161 排版整改根因）。展示前先解码常见命名实体再转义：呈现与源页面一致的字符。
 */
const NAMED_ENTITIES: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    ldquo: '\u201c',
    rdquo: '\u201d',
    middot: '·',
    hellip: '…',
    mdash: '—',
    times: '×',
}
function clean(raw: string): string {
    const decoded = raw.replace(
        /&(?:nbsp|amp|lt|gt|quot|apos|#39|ldquo|rdquo|middot|hellip|mdash|times);/g,
        m => NAMED_ENTITIES[m.slice(1, -1)] ?? m,
    )
    return escapeHtml(decoded)
}

/**
 * 自包含 HTML 文档外壳（内联样式、零外链）。工具栏由服务端直接渲染（D161：签名下载链接 +
 * 打印按钮——web 打开真实 URL 即得完整文档，无 blob、无注入步骤）；meta CSP 管住页签；
 * 打印样式（@page 边距、工具栏隐藏、条目不跨页断行）。
 */
const KB_HTML_STYLE = `
:root { color-scheme: only light }
* { box-sizing: border-box }
html { -webkit-text-size-adjust: 100% }
body { font: 16px/1.8 -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif; color: #30343b; background: #fff; margin: 0 }
.kb-card { max-width: 52rem; margin: 0 auto; padding: 0 clamp(20px, 5vw, 48px) 64px; overflow-wrap: anywhere }
h1 { font-size: clamp(1.6rem, 3.5vw, 2.1rem); line-height: 1.35; letter-spacing: -.02em; margin: 0 0 14px; color: #202328 }
article { margin: 26px 0 0 }
.kb-meta { color: #8e8e93; font-size: 12px; margin: 0 0 20px; padding-bottom: 16px; border-bottom: 1px solid #f0f0f2; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px }
.kb-chip { display: inline-block; background: #eef2ff; color: #4f46e5; border-radius: 999px; padding: 2px 11px; font-size: 12px }
.kb-chip.gray { background: #f4f4f6; color: #52525b }
blockquote { margin: 0 0 20px; padding: 12px 18px; border-left: 3px solid #4f46e5; background: #f6f7ff; color: #4b5563; border-radius: 0 12px 12px 0; font-size: 13.5px }
.kb-note { color: #8e8e93; font-size: 13px; background: #fafafa; border-radius: 10px; padding: 10px 16px }
.kb-pure { display: inline-block; color: #4f46e5; background: #eef2ff; border-radius: 999px; padding: 3px 12px; font-size: 12px; margin: 0 0 16px }
.kb-outline { margin: 0 0 28px; padding: 12px 16px; background: #f7f7f9; border-radius: 8px; font-size: 14px }
.kb-outline summary { cursor: pointer; font-weight: 600; color: #30343b }
.kb-outline ul { list-style: none; padding: 0; margin: 8px 0 0; display: grid; gap: 3px }
.kb-outline a { display: block; padding: 3px 0; color: #4338ca; text-decoration: none }
.kb-outline a:hover { text-decoration: underline }
.kb-outline li[data-level="3"] { padding-inline-start: 16px }
.kb-body [id^="kb-section-"] { scroll-margin-top: 6rem }
@media (max-width: 600px) { .kb-body [id^="kb-section-"] { scroll-margin-top: 9rem } }
.kb-body p { margin: 0 0 1em; text-align: start }
.kb-body .kb-h { font-weight: 700; font-size: 15px; color: #141517; margin: 24px 0 10px; text-align: left; padding-left: 10px; border-left: 3px solid #4f46e5 }
.kb-body pre { background: #f6f8fa; border: 1px solid #e5e7eb; border-radius: 6px; padding: 12px 16px; overflow-x: auto; margin: 1em 0 1.4em; tab-size: 4 }
.kb-body pre code { display: block; font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #24292f; white-space: pre; background: none; padding: 0; border-radius: 0 }
.kb-body pre[data-lang]::before { content: attr(data-lang); display: block; color: #637083; font: 11px/1.4 ui-monospace, monospace; margin-bottom: 8px }
.tok-key { color: #0550ae }
.tok-str { color: #116329 }
.tok-num { color: #953800 }
.tok-kw { color: #cf222e }
.tok-com { color: #6e7781; font-style: italic }
.tok-method { color: #8250df; font-weight: 600 }
.kb-body h2 { font-size: 1.45rem; font-weight: 700; color: #141517; margin: 26px 0 12px; padding-bottom: .25em; border-bottom: 1px solid #e7e9ed; line-height: 1.45 }
.kb-body h3 { font-size: 1.18rem; font-weight: 700; color: #141517; margin: 20px 0 10px }
.kb-body h4, .kb-body h5 { font-size: 14px; font-weight: 700; color: #26272b; margin: 16px 0 8px }
.kb-body table { width: 100%; border-collapse: collapse; margin: 0 0 16px; font-size: 12.5px }
.kb-body th { background: #f6f7f9; text-align: left; font-weight: 600; padding: 8px 12px; border: 1px solid #e4e7eb; color: #141517 }
.kb-body td { padding: 8px 12px; border: 1px solid #e4e7eb; vertical-align: top }
.kb-body tbody tr:nth-child(even) { background: #fafbfc }
.kb-body hr { border: none; border-top: 1px solid #e4e7eb; margin: 22px 0 }
.kb-body ul, .kb-body ol { margin: 0 0 14px; padding-left: 20px }
.kb-body li { margin: 5px 0 }
.kb-body li::marker { color: #4f46e5 }
.kb-body code { font: 88% "SF Mono", ui-monospace, Menlo, Consolas, monospace; background: #f0f1f3; border-radius: 5px; padding: 1px 5px }
.kb-src { margin-top: 30px; font-size: 13px; color: #6b7280; border-top: 1px solid #eceef0; padding-top: 14px; word-break: break-all }
.kb-src a { color: #4f46e5; text-decoration: none }
.kb-toolbar { position: sticky; top: 0; z-index: 9; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 12px clamp(16px, 3vw, 48px); margin: 0 0 32px; background: rgba(255,255,255,.94); backdrop-filter: blur(8px); border-bottom: 1px solid #eceef0 }
.kb-label { display: inline-flex; align-items: center; gap: 8px; white-space: nowrap; font-size: 13px; font-weight: 600; color: #4f46e5; margin-right: auto }
.kb-toolbar a, .kb-toolbar button { font: 13px/1 -apple-system, "PingFang SC", sans-serif; padding: 8px 14px; border-radius: 9px; border: 1px solid #d8d8dc; background: #fff; color: #26272b; cursor: pointer; text-decoration: none; transition: background .15s }
.kb-toolbar a:hover { background: #f4f4f6 }
.kb-toolbar button { background: #4f46e5; border-color: #4f46e5; color: #fff }
.kb-toolbar button:hover { background: #4338ca }
#reformat { background: white; color: #26272b; border-color: #d8d8dc }
#reformat:disabled { color: #71717a; cursor: wait }
#reformat-status { font-size: 13px; color: #52525b }
#reformat-status:empty { display: none }
.kb-progress { display: none; position: absolute; inset: auto 0 0; height: 3px; overflow: hidden; background: #e4e4e7; pointer-events: none }
.kb-toolbar:has(#reformat:disabled) .kb-progress { display: block }
.kb-progress::after { content: ""; display: block; width: 36%; height: 100%; background: #4f46e5; animation: kb-processing 1.45s ease-in-out infinite }
@keyframes kb-processing { from { transform: translateX(-100%) } to { transform: translateX(280%) } }
@media (prefers-reduced-motion: reduce) {
  .kb-progress::after { animation: none; width: 100% }
  .kb-wait .kb-spin { animation: none }
}
.kb-image-placeholder { display: inline-flex; vertical-align: middle; flex-direction: column; align-items: center; justify-content: center; gap: 8px; box-sizing: border-box; width: min(100%, 16rem); min-height: 5rem; padding: 12px; background: #f4f4f5; color: #52525b; border-radius: 8px; font-size: 13px; text-align: center; overflow-wrap: anywhere }
.kb-image-placeholder::before { content: ""; width: 24px; height: 24px; background: center / contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%2371717a' stroke-width='1.5' stroke-linejoin='round'%3E%3Crect x='3' y='3' width='18' height='18' rx='3'/%3E%3Ccircle cx='8.5' cy='8.5' r='1.5'/%3E%3Cpath d='m3 17 5-5 4 4 4-6 5 7'/%3E%3C/svg%3E") }
.kb-body figure .kb-image-placeholder { display: flex; width: 100%; min-height: 8rem }
.kb-hint { color: #666; font-size: 12px }
.kb-body figure { margin: 1em 0 1.5em }
.kb-body figure img { display: block; margin: auto }
.kb-body figcaption { margin-top: .4em; color: #626872; text-align: center; font-size: .85em }
.kb-images summary { cursor: pointer; color: #626872 }
.kb-body img { max-width: 100%; height: auto }
.kb-table { overflow-x: auto }
@media (max-width: 600px) { .kb-hint { display: none } .kb-toolbar { gap: 6px } .kb-toolbar a, .kb-toolbar button { padding: 8px } }
@media print {
  .kb-toolbar, .kb-outline { display: none }
  @page { margin: 18mm 16mm }
  body { background: #fff; padding: 0; font-size: 11.5pt }
  .kb-card { max-width: none; margin: 0; border-radius: 0; box-shadow: none; padding: 0 }
  h1 { font-size: 18pt }
  h1, h2, h3 { break-after: avoid }
  .kb-src a { color: inherit }
  .kb-body p { text-align: left }
  .kb-body pre, .kb-body pre code { white-space: pre-wrap; overflow: visible; overflow-wrap: anywhere }
  .kb-body th, .kb-body td { border: 1px solid #d4d4d8 }
}
`

const materialBrandLabel = `<span class="kb-label">${materialBrandMark}资料库 · 查看文档</span>`

function kbHtmlDocHead(title: string): string {
    return [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'self\' \'unsafe-inline\'; connect-src \'self\'; img-src \'self\' https: data:">',
        materialFavicon,
        `<title>${clean(title)}</title>`,
        `<style>${KB_HTML_STYLE}</style>`,
        '</head>',
        '<body>',
    ].join('\n')
}

/**
 * D164 代码语法高亮（零依赖小分词器，覆盖知识库最常见的形态：JSON / bash / http / js）。
 * 单遍正则交替切分（字符串/注释/数字/标识符），逐段转义后按类别包 span——先分词后转义，
 * 任何输入都不会产生未转义的 HTML（注入安全）。语言按围栏标注优先、内容嗅探兜底。
 */
const CSHARP_KEYWORDS = new Set('namespace using public private protected internal interface struct enum static void string int bool readonly partial override virtual abstract sealed this base get set value async await var out ref in params where is as foreach lock'.split(' '))
const CODE_KEYWORDS = new Set(
    'const let var function return if else for while do switch case break continue import export from as new class extends async await try catch finally throw typeof instanceof of in and or not true false null undefined None True False def self print echo printf'.split(' '),
)

export type CodeLang = 'json' | 'bash' | 'js' | 'http' | 'xml' | 'csharp'

/** 语言嗅探：围栏标注优先（```json/```bash…），否则按内容特征 */
function sniffCodeLang(code: string, lang?: string): CodeLang {
    const hint = (lang ?? '').toLowerCase()
    if (['csharp','c#','cs'].includes(hint)) return 'csharp'
    if (hint === 'xml') return 'xml'
    if (hint === 'javascript') return 'js'
    if (hint === 'json' || hint === 'bash' || hint === 'shell' || hint === 'sh' || hint === 'js' || hint === 'javascript' || hint === 'http') {
        return hint === 'shell' || hint === 'sh' ? 'bash' : (hint as CodeLang)
    }
    const t = code.trim()
    if (/^[{[]/.test(t)) return 'json'
    if (/\bHTTP\/\d/.test(code) || /^(?:GET|POST|PUT|DELETE|PATCH)\s/m.test(code)) return 'http'
    if (/\b(?:curl|wget|sudo|apt|brew|docker\s)\b/.test(code) || /^\s*#(?!!)/m.test(code)) return 'bash'
    return 'js'
}

/** 单遍分词：返回带 span 标记的已转义 HTML（token 类别见样式 .tok-*） */
export function highlightCode(raw: string, langHint?: string): string {
    const kind = sniffCodeLang(raw, langHint)
    if (kind === 'xml') {
        return raw.split(/(<!--[\s\S]*?-->|<\/?[\w:.-]+|"(?:[^"]*)"|'(?:[^']*)'|[\w:.-]+(?=\s*=))/g)
            .map((part, i) => i % 2 ? `<span class="${part.startsWith('<!--') ? 'tok-com' : part.startsWith('<') ? 'tok-kw' : /^["']/.test(part) ? 'tok-str' : 'tok-key'}">${escapeHtml(part)}</span>` : escapeHtml(part)).join('')
    }
    const pattern =
        /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|((?<!:)(?<!:)\/\/[^\n]*|(?<![:/])#[^\n]*|\/\*[\s\S]*?\*\/)|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_][\w$]*)\b/g
    let out = ''
    let last = 0
    for (const m of raw.matchAll(pattern)) {
        const idx = m.index ?? 0
        out += escapeHtml(raw.slice(last, idx))
        const [full, str, com, num, word] = m
        const after = raw.slice((m.index ?? 0) + full.length)
        if (str) {
            // JSON 里紧随冒号的双引号串 = 键（tok-key），其余为值（tok-str）
            const isKey = kind === 'json' && /^\s*:/.test(after)
            out += `<span class="${isKey ? 'tok-key' : 'tok-str'}">${escapeHtml(full)}</span>`
        } else if (com) {
            // # 注释仅 bash/http；// 与块注释 js/http；json 无注释形态
            const isComment = kind === 'json' ? false : com.startsWith('#') ? kind !== 'js' : true
            out += isComment ? `<span class="tok-com">${escapeHtml(full)}</span>` : escapeHtml(full)
        } else if (num) {
            out += `<span class="tok-num">${escapeHtml(full)}</span>`
        } else if (word) {
            if (CODE_KEYWORDS.has(word) || (kind === 'csharp' && CSHARP_KEYWORDS.has(word)) || (kind === 'json' && /^(?:true|false|null)$/.test(word))) {
                out += `<span class="tok-kw">${escapeHtml(full)}</span>`
            } else if (kind === 'http' && /^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|HTTP)$/i.test(word)) {
                out += `<span class="tok-method">${escapeHtml(full)}</span>`
            } else {
                out += escapeHtml(full)
            }
        } else {
            out += escapeHtml(full)
        }
        last = idx + full.length
    }
    out += escapeHtml(raw.slice(last))
    return out
}

/** URL 自动链接（作用于已转义文本；剪掉句尾标点，链接文本复用转义串，&amp; 由浏览器解码） */
function autolink(escaped: string): string {
    return escaped.replace(/https?:\/\/[^\s<>"']+/g, m => {
        let href = m
        let tail = ''
        while (/[。，、；！？）》」"']$/.test(href)) {
            tail = href.slice(-1) + tail
            href = href.slice(0, -1)
        }
        return `<a href="${href}" target="_blank" rel="noreferrer">${href}</a>${tail}`
    })
}

/**
 * 正文 Markdown 渲染（D165）：l2_clean_text 的输出契约从"纯文本"升级为"标准 Markdown"——
 * 存储即 md，查看渲染 / .md 导出 / 未来消费面共用同源。渲染器覆盖提纯输出会产生的形态子集
 * （围栏代码/ATX 标题/表格/列表/引用/水平线/段落 + 行内粗斜体/行内代码/链接/URL 自动链接），
 * 并保留纯文本时代的兜底（代码特征行 → pre、短标题行 → kb-h）——存量纯文本提纯版无需重洗即可正常渲染。
 * 全部内容经 clean()（实体解码+转义），md 链接用占位符防 autolink 二次处理，无注入面。
 */
function inlineHtml(raw: string): string {
    let s = clean(raw).replace(/\x00/g, '')
    const stash: string[] = []
    const stashHtml = (html: string): string => {
        stash.push(html)
        return `\u0000${stash.length - 1}\u0000`
    }
    s = s.replace(/`([^`]+)`/g, (_, c) => stashHtml(`<code>${c}</code>`))
    // D166 插图先行：![alt](https://…) → <img>（必须在 md 链接之前，否则 [alt](src) 被链接规则吃掉图片退化为链接）
    s = s.replace(/!\[([^\]]*)\]\((https:[^)\s]+)\)/g, (_, alt: string, src: string) =>
        stashHtml(`<img src="${src}" alt="${alt}" loading="lazy" referrerpolicy="no-referrer">`))
    // md 链接 [text](url) → <a> 占位——防止 autolink 对 href 里的 URL 二次包一层
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, text, href) => /^https?:\/\//i.test(href) ? stashHtml(`<a href="${href}" target="_blank" rel="noreferrer">${text}</a>`) : text)
    s = autolink(s)
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>')
    s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => stash[Number(n)] ?? '')
    return s
}

/** 代码行启发：缩进/命令/JSON 片段/高符号密度（提取文本没有可靠的代码边界，靠特征识别）。
 * 实体字面量（&nbsp;/&amp;…）先剥掉再数符号——源站转义过的普通句子不是代码（D163 实测误判）。 */
function looksLikeCode(line: string): boolean {
    const t = line.trim()
    if (!t || t.length > 300) return false
    if (/^```/.test(t)) return true
    const stripped = t.replace(/&\w+;/g, ' ')
    if (/^(?:curl|wget|npm|pnpm|yarn|pip|git|docker|kubectl|node|python|java|go|make|ssh|cd|ls|export|sudo|\$)\b/i.test(stripped)) return true
    if (/^(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\S+/i.test(stripped)) return true
    if (/^[{}[\]"']/.test(stripped)) return true
    if (/^[)}\]],?$/.test(stripped)) return true
    if (/^["'][^"']+"\s*:/.test(stripped)) return true
    const symbols = (stripped.match(/[{}();=|<>&]/g) ?? []).length
    if (symbols >= 4 && symbols >= stripped.length * 0.18) return true
    if (/^(?:    |\t)/.test(line)) return true
    return false
}

function bodyToHtml(text: string): { outline: string; html: string } {
    const lines = text.split(/\r\n?|\n/)
    const out: string[] = []
    let para: string[] = []
    const sections: { id: string; label: string; level: number }[] = []
    let list: { ordered: boolean; start: number; items: string[] } | null = null
    let quote: string[] | null = null
    let code: string[] | null = null
    let fenceLang: string | undefined
    let fence = ''
    let table: { header: string[]; rows: string[][] } | null = null

    const flushPara = () => {
        for (const line of para) {
            // 纯文本兜底（无 md 标记的存量提纯版）：代码特征行 → pre、短标题行 → kb-h、其余成段
            if (looksLikeCode(line)) {
                flushList()
                flushQuote()
                out.push(`<pre data-lang="${sniffCodeLang(line)}"><code>${highlightCode(line, sniffCodeLang(line))}</code></pre>`)
                continue
            }
            const isShortTitle = line.length <= 40 && !/[。，！？；,.]$/.test(line) && !/^[-*•·\d]/.test(line)
            if (isShortTitle && (line.endsWith('：') || line.endsWith(':') || line.length <= 24)) {
                flushList()
                flushQuote()
                out.push(`<p class="kb-h">${inlineHtml(line)}</p>`)
                continue
            }
            out.push(`<p>${inlineHtml(line)}</p>`)
        }
        para = []
    }
    const flushList = () => {
        if (!list) return
        const tag = list.ordered ? 'ol' : 'ul'
        const start = list.ordered && list.start !== 1 ? ` start="${list.start}"` : ''
        out.push(`<${tag}${start}>${list.items.map(i => `<li>${inlineHtml(i)}</li>`).join('')}</${tag}>`)
        list = null
    }
    const flushQuote = () => {
        if (!quote) return
        out.push(`<blockquote>${quote.map(q => inlineHtml(q)).join('<br/>')}</blockquote>`)
        quote = null
    }
    const flushCode = () => {
        if (!code) return
        const langAttr = fenceLang ? ` data-lang="${escapeHtml(fenceLang)}"` : ''
        out.push(`<pre${langAttr}><code>${highlightCode(formatPreviewCode(code.join('\n'), fenceLang ?? ''), fenceLang)}</code></pre>`)
        code = null
        fenceLang = undefined
    }
    const flushTable = () => {
        if (!table) return
        const cell = (v: string, tag: string) => `<${tag}>${inlineHtml(v)}</${tag}>`
        out.push(
            `<div class="kb-table"><table><thead><tr>${table.header.map(h => cell(h, 'th')).join('')}</tr></thead><tbody>` +
                table.rows.map(r => `<tr>${r.map(v => cell(v, 'td')).join('')}</tr>`).join('') +
                '</tbody></table></div>',
        )
        table = null
    }
    const flushAll = () => {
        flushPara()
        flushList()
        flushQuote()
        flushTable()
        flushCode()
    }

    /** 表格分隔行：| --- | :---: | 形态 */
    const isTableSeparator = (line: string): boolean => /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line) || /^\s*\|?(\s*:-+\s*\|)+\s*:?-+\s*\|?\s*$/.test(line)
    const parseRow = (line: string): string[] =>
        line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i] ?? ''
        const t = rawLine.trim()

        if (fence) {
            if (t.startsWith(fence) && t.split(fence[0]!).join('').trim() === '') {
                flushCode()
                fence = ''
                fenceLang = undefined
            } else {
                code?.push(rawLine)
            }
            continue
        }
        const fenceMatch = t.match(/^(`{3,}|~{3,})[ \t]*([^\s`~]*).*$/)
        if (fenceMatch) {
            flushAll()
            fence = fenceMatch[1]!
            fenceLang = fenceMatch[2] || undefined
            code = []
            continue
        }
        if (code && (!t || !looksLikeCode(rawLine))) flushCode()
        if (table && (!t.includes('|') || !t)) flushTable()
        const figure = /^!\[([^\]\n]*)\]\((https:\/\/[^)\s]+)\)$/.exec(t)
        if (figure) {
            flushAll()
            const caption = figure[1] && figure[1] !== '插图' ? `<figcaption>${clean(figure[1])}</figcaption>` : ''
            out.push(`<figure>${inlineHtml(t)}${caption}</figure>`)
            let next = i + 1
            while (next < lines.length && !lines[next]!.trim()) next++
            if (caption && lines[next]?.trim() === figure[1]) i = next
            continue
        }
        if (!t) {
            flushPara()
            flushList()
            flushQuote()
            continue
        }
        // Markdown 表格：当前行含 | 且下一行是分隔行
        if (t.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1] ?? '')) {
            flushAll()
            table = { header: parseRow(t), rows: [] }
            i += 1 // 跳过分隔行
            continue
        }
        if (table && t.includes('|')) {
            table.rows.push(parseRow(t))
            continue
        }
        const heading = t.match(/^(#{1,4})\s+(.+)$/)
        if (heading) {
            flushAll()
            // 层级映射：模型主小节层级 ## → h2（文档标题占 h1），### → h3，#### → h4，# 视为 ## 同级
            const level = Math.min(Math.max(heading[1]!.length, 2), 4)
            const id = level < 4 ? `kb-section-${sections.length + 1}` : ''
            if (id) sections.push({ id, label: heading[2]!, level })
            const anchor = id ? ` id="${id}"` : ''
            out.push(`<h${level}${anchor}>${inlineHtml(heading[2]!)}</h${level}>`)
            continue
        }
        if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(t)) {
            flushAll()
            out.push('<hr/>')
            continue
        }
        if (/^>\s?/.test(t)) {
            flushPara()
            flushList()
            quote = quote ?? []
            quote.push(t.replace(/^>\s?/, ''))
            continue
        }
        const listMatch = t.match(/^([-*•]|\d{1,2}[.、)])\s+(.+)$/)
        if (listMatch && !looksLikeCode(t)) {
            flushPara()
            flushQuote()
            const ordered = /^\d/.test(listMatch[1]!)
            if (list && list.ordered !== ordered) flushList()
            list = list ?? { ordered, start: ordered ? Number.parseInt(listMatch[1]!, 10) : 1, items: [] }
            list.items.push(listMatch[2]!)
            continue
        }
        // 非 md 结构行 → 纯文本兜底层（代码特征行/短标题行/段落）
        if (looksLikeCode(rawLine)) {
            flushPara()
            flushList()
            flushQuote()
            code = code ?? []
            code.push(rawLine)
            fenceLang = undefined
            continue
        }
        const isShortTitle = t.length <= 40 && !/[。，！？；,.]$/.test(t) && !/^[-*•·\d]/.test(t)
        if (isShortTitle && (t.endsWith('：') || t.endsWith(':') || t.length <= 24)) {
            flushPara()
            flushList()
            flushQuote()
            out.push(`<p class="kb-h">${inlineHtml(t)}</p>`)
            continue
        }
        flushList()
        flushQuote()
        para.push(t.replace(/[ \t]{2,}/g, ' '))
    }
    flushAll()
    const links = sections.map(({ id, level, label }) =>
        `<li data-level="${level}"><a href="#${id}">${clean(label.replace(/[*`]/g, ''))}</a></li>`)
    const outline = sections.length >= 3
        ? `<details class="kb-outline"><summary>文章目录</summary><nav aria-label="文章目录"><ul>${links.join('')}</ul></nav></details>`
        : ''
    return { outline, html: out.join('\n') }
}

const KB_MEDIA_NOTE: Record<string, string> = {
    video: '<p class="kb-note">视频收藏：仅存元数据，不下载视频本体。</p>',
    image: '<p class="kb-note">图片收藏：主图已在资料库本地留档。</p>',
}

function kbEntryHtml(m: KbRow, anchorId: string | null, heading: 'h1' | 'h3'): string {
    const tags = Array.isArray(m.l1_tags) ? (m.l1_tags as unknown[]).map(String) : []
    const typeLabel = m.type === 'video' ? '视频' : m.type === 'image' ? '图片' : '文章'
    let host = ''
    try {
        host = new URL(m.url_canonical).hostname.replace(/^www\./, '')
    } catch {
        /* 非法 URL 保持空 host */
    }
    const open = anchorId ? `<article class="kb-entry" id="${anchorId}">` : '<article class="kb-entry">'
    const parts = [open, `<${heading}>${clean(String(m.title ?? ''))}</${heading}>`]
    const metaSpans = [
        `<span>${escapeHtml(typeLabel)}</span>`,
        host ? `<span>${escapeHtml(host)}</span>` : '',
        m.created_at ? `<span>收藏于 ${escapeHtml(String(m.created_at).slice(0, 10))}</span>` : '',
    ]
    if (m.category) metaSpans.push(`<span class="kb-chip">${clean(String(m.category))}</span>`)
    for (const tag of tags) metaSpans.push(`<span class="kb-chip gray">${clean(tag)}</span>`)
    parts.push(`<p class="kb-meta">${metaSpans.filter(Boolean).join('')}</p>`)
    const summary = typeof m.l1_summary === 'string' ? m.l1_summary.trim() : ''
    if (summary) parts.push(`<blockquote>${clean(summary)}</blockquote>`)
    const note = KB_MEDIA_NOTE[String(m.type ?? '')]
    if (note) parts.push(note)
    // D162 渲染优先级：AI 提纯版优先（与 md/zip 导出同一偏好），badge 告知用户内容形态
    const cleanBody = typeof m.l2_clean_text === 'string' ? m.l2_clean_text.trim() : ''
    const raw = typeof m.l2_text === 'string' ? m.l2_text.trim() : ''
    const original = readingImages(raw)
    const body = cleanBody || (original.candidates.length ? readingMarkdown(original.prompt, original.candidates) : raw)
    if (cleanBody) parts.push('<p class="kb-pure">✨ 本文已 AI 提纯——已去除导航/页脚等噪音，仅保留核心内容</p>')
    if (body) {
        const { html, outline } = bodyToHtml(body)
        if (outline) parts.push(outline)
        parts.push(`<div class="kb-body">\n${html}\n</div>`)
    }
    if (original.candidates.length) {
        const selected = new Set(readingImages(body).candidates.map(c => c.src))
        const omitted = original.candidates.filter(c => !selected.has(c.src))
        if (omitted.length) {
            const links = omitted.map(c => `<li><a href="${escapeHtml(c.src)}" target="_blank" rel="noreferrer">${escapeHtml(c.alt || '原图')} · ${c.id}</a></li>`)
            parts.push(`<details class="kb-images"><summary>其他原文图片（${omitted.length}）</summary><ul>${links.join('')}</ul></details>`)
        }
    }
    const source = String(m.url_raw ?? m.url_canonical ?? '')
    parts.push(
        `<p class="kb-src">原文：<a href="${escapeHtml(source)}" target="_blank" rel="noreferrer">${clean(source)}</a></p>`,
        '</article>',
    )
    return parts.join('\n')
}

/**
 * 单条资料查看文档（D160/D161）：h1 标题 + 元信息行 + 摘要 + 全文/媒体说明 + 原文链接。
 * 工具栏由服务端直接渲染（`mdHref` = 签名下载链接；打印按钮 `window.print`）——web 打开
 * 真实 URL 即得完整文档，无 blob、无注入步骤。`<title>` = 资料标题（打印 PDF 的默认文件名）。
 */
export function materialReadingSnapshot(m: Record<string, unknown>) {
    const html = kbEntryHtml(m as KbRow, null, 'h1')
    return { html, revision: createHash('sha256').update(html).digest('hex') }
}

export function buildMaterialViewHtml(m: Record<string, unknown>, mdHref: string, owner = '', pending = false): string {
    const row = m as KbRow
    const title = String(row.title ?? '')
    const { html, revision } = materialReadingSnapshot(row)
    const toolbar = [
        '<header class="kb-toolbar">',
        materialBrandLabel,
        ...(row.type === 'article' && row.id && row.l2_text
            ? [`<button type="button" id="reformat" data-id="${escapeHtml(String(row.id))}" data-owner="${escapeHtml(owner)}" data-pending="${pending}">重新整理</button><span id="reformat-status" role="status" aria-live="polite"></span>`] : []),
        `<a href="${escapeHtml(mdHref)}">下载 Markdown</a>`,
        '<button type="button" onclick="window.print()">打印 / 存为 PDF</button>',
        '<span class="kb-hint">PDF 在打印对话框选「目的地：另存为 PDF」生成</span>',
        '<span class="kb-progress" aria-hidden="true"></span>',
        '</header>',
    ].join('')
    return [kbHtmlDocHead(title), toolbar, '<script type="module" src="/material-preview.js"></script>', `<main class="kb-card" data-reading-revision="${revision}">`, html, '\n</main>\n</body>\n</html>\n'].join('\n')
}

/**
 * D162 「AI 提纯中」等待页：无 JS（meta refresh 自动重开同一链接），提纯完成后查看路由
 * 直接返回干净文档——用户全程可见「AI 正在处理」的状态。
 */
export function buildMaterialCleaningPage(title: string): string {
    return [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '<meta charset="utf-8">',
        '<meta name="viewport" content="width=device-width, initial-scale=1">',
        '<meta http-equiv="refresh" content="2">',
        materialFavicon,
        `<title>${clean(title)} — AI 提纯中</title>`,
        `<style>${KB_HTML_STYLE}
.kb-wait { display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 60vh; text-align: center }
.kb-spin { width: 42px; height: 42px; border-radius: 50%; border: 3px solid #e4e4e7; border-top-color: #4f46e5; animation: kbspin 1s linear infinite; margin-bottom: 22px }
@keyframes kbspin { to { transform: rotate(360deg) } }
.kb-wait h1 { font-size: 19px; margin: 0 0 8px }
.kb-wait p { color: #6b7280; font-size: 13.5px; margin: 0 }
@media print { .kb-wait { display: none } }
</style>`,
        '</head>',
        '<body>',
        `<header class="kb-toolbar">${materialBrandLabel}</header>`,
        '<div class="kb-card">',
        '<div class="kb-wait">',
        '<div class="kb-spin" role="status" aria-label="AI 提纯中"></div>',
        `<h1>AI 正在提纯正文…</h1>`,
        `<p>${clean(title)}</p>`,
        '<p>正在去除导航/页脚等噪音，仅保留核心内容——完成后本页将自动刷新为提纯结果。</p>',
        '</div>',
        '</div>',
        '</body>',
        '</html>',
    ].join('\n')
}
