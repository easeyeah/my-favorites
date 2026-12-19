/** 阅读预览的空白排版。仅处理边界明确的语法；未知/不完整的代码保持原样。 */
const MAX_PREVIEW_DEPTH = 64 // 防止异常嵌套放大渲染输出
const INDENT_WIDTH = 4

function indentXml(raw: string): string {
    // 混合文本、CDATA、注释和保留空白的 XML 不改写。
    const tag = /<([/]?)([\w:.-]+)(?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*([/]?)>/g
    if (/xml:space\s*=/.test(raw)) return raw
    const names: string[] = []
    const lines: string[] = []
    let end = 0
    for (const m of raw.matchAll(tag)) {
        if (raw.slice(end, m.index).trim()) return raw
        if (m[1] && names.pop() !== m[2]) return raw
        lines.push(' '.repeat(names.length * INDENT_WIDTH) + m[0])
        if (!m[1] && !m[3]) names.push(m[2]!)
        if (names.length > MAX_PREVIEW_DEPTH) return raw
        end = m.index + m[0].length
    }
    return lines.length && !names.length && !raw.slice(end).trim() ? lines.join('\n') : raw
}

function indentCSharp(raw: string): string {
    // 多行字符串、注释、预处理器和跨行表达式中的原始文本须保真。
    if (/@\$?"|"{3}|\/\*|^\s*#/m.test(raw)) return raw
    let depth = 0
    const lines: string[] = []
    for (const line of raw.split('\n')) {
        const text = line.trim()
        const syntax = text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/.*$/g, '')
        const leading = syntax.match(/^[})\]]+/)?.[0].length ?? 0
        if (leading > depth) return raw
        lines.push(text ? ' '.repeat((depth - leading) * INDENT_WIDTH) + text : '')
        for (const char of syntax) {
            if ('{(['.includes(char)) depth++
            if ('})]'.includes(char)) depth--
            if (depth < 0 || depth > MAX_PREVIEW_DEPTH) return raw
        }
    }
    return depth === 0 ? lines.join('\n') : raw
}

function indentJson(raw: string): string {
    try { JSON.parse(raw) } catch { return raw }
    // 保留字面量、重复键和大整数原文，JSON.parse 只验证语法。
    const tokens = raw.match(/"(?:\\.|[^"\\])*"|[{}[\],:]|[^\s{}[\],:]+/g) ?? []
    let depth = 0
    let out = ''
    const newline = () => '\n' + ' '.repeat(depth * 2)
    for (const [i, token] of tokens.entries()) {
        if (token === '{' || token === '[') {
            out += token
            if (++depth > MAX_PREVIEW_DEPTH) return raw
            if (!['}', ']'].includes(tokens[i + 1] ?? '')) out += newline()
        } else if (token === '}' || token === ']') {
            depth--
            if (!['{', '['].includes(tokens[i - 1] ?? '')) out += newline()
            out += token
        } else if (token === ',') out += ',' + newline()
        else out += token === ':' ? ': ' : token
    }
    return out
}

export function formatPreviewCode(raw: string, language: string): string {
    switch (language.toLowerCase()) {
        case 'xml': return indentXml(raw)
        case 'cs': case 'c#': case 'csharp': return indentCSharp(raw)
        case 'json': return indentJson(raw)
        default: return raw
    }
}
