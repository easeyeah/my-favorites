import { imageReference, isNoiseImage, isPeripheralImageRegion, MAX_PAGE_IMAGES, mdImageMarker } from '@mf/shared'

/** 粗取路径在剥掉标签前读取布局语义；逐个处理标签，不吞掉被排除图片旁的链接。 */
export function extractImages(html: string, base?: string): string {
    const stack: { name: string; peripheral: boolean; figure: boolean }[] = []
    const open = new Map<string, number>()
    const seen = new Set<string>()
    let last = 0
    let nearby = ''
    const tokens = /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi
    return html.replace(tokens, (tag: string, offset: number) => {
        const text = html.slice(last, offset).trim()
        if (text) nearby = text.slice(-160)
        last = offset + tag.length
        const name = /^<\/?([\w:-]+)/.exec(tag)?.[1]?.toLowerCase()
        if (!name) return ' '
        if (tag.startsWith('</')) {
            if (open.has(name)) {
                let closed: string
                do {
                    closed = stack.pop()!.name
                    const count = open.get(closed)! - 1
                    if (count) open.set(closed, count)
                    else open.delete(closed)
                } while (closed !== name)
            }
            return /^(p|li|figure|figcaption|h[1-6])$/.test(name) ? tag + '\n\n' : tag
        }
        const attrs = new Map<string, string>()
        for (const m of tag.matchAll(/\s+([^=\s/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
            attrs.set(m[1]!.toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '')
        }
        const attr = (key: string) => attrs.get(key) ?? ''
        const parent = stack.at(-1)
        const peripheral = parent?.peripheral || isPeripheralImageRegion([name, attr('role'), attr('id'), attr('class')].join(' '))
        const figure = parent?.figure || name === 'figure'
        if (name === 'img') {
            const src = attr('data-src') || attr('data-original') || attr('src')
            const alt = attr('alt')
            if (peripheral || isNoiseImage(src, alt, Number(attr('width')), Number(attr('height')), figure || imageReference(nearby + ' ' + alt) ? '正文配图' : '')) return ' '
            const marker = mdImageMarker(src, alt, base)
            if (!marker || seen.has(src) || seen.size >= MAX_PAGE_IMAGES) return ' '
            seen.add(src)
            return '\n\n' + marker + '\n\n'
        }
        if (!/^(area|base|br|col|embed|hr|input|link|meta|param|source|track|wbr)$/.test(name) && !tag.endsWith('/>')) {
            stack.push({ name, peripheral, figure })
            open.set(name, (open.get(name) ?? 0) + 1)
        }
        return tag
    })
}
