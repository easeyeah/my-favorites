import { imageReference, isNoiseImage, MAX_PAGE_IMAGES, mdImageMarker } from '@mf/shared'

const imagePattern = /!\[([^\]\n]*)\]\(\s*(?:<([^>\n]+)>|((?:[^()\s]|\([^()\s]*\))+))(?:[ \t]+["'][^"'\n]*["'])?\s*\)/gi
type Candidate = { id: number; src: string; alt: string; referenced: boolean; noise: boolean }

/** 围栏（含未闭合围栏）、缩进代码和行内代码中的示例保持逐字相同。 */
function outsideCode(text: string, transform: (part: string) => string): string {
    const out: string[] = []
    let prose: string[] = []
    let fence = ''
    function flush() {
        if (!prose.length) return
        const spans = prose.join('').split(/((?<!`)(`+)(?!`)[\s\S]*?(?<!`)\2(?!`))/g)
        spans.forEach((part, i) => { if (i % 3 !== 2) out.push(i % 3 === 0 ? transform(part) : part) })
        prose = []
    }
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
        const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(line)
        if (fence || match || /^( {4}|\t)/.test(line)) {
            flush()
            out.push(line)
            if (!fence && match) fence = match[1]!
            else if (match && match[1]!.startsWith(fence) && !match[2]!.trim()) fence = ''
        } else prose.push(line)
    }
    flush()
    return out.join('')
}

export function readingImages(raw: string) {
    const byUrl = new Map<string, Candidate>()
    const prompt = outsideCode(raw, original => {
        const part = original.replace(/\[(!\[[^\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*\))\]\(https?:\/\/(?:[^()\s]|\([^()\s]*\))+\)/gi, '$1')
        return part.replace(imagePattern, (marker, alt: string, wrapped: string, bare: string, offset: number) => {
            const url = URL.parse(wrapped ?? bare)
            if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) return ''
            const src = url.href.replace(/\(/g, '%28').replace(/\)/g, '%29')
            const before = part.slice(Math.max(0, offset - 160), offset).trimEnd().split(/\n|!\[/).at(-1) ?? ''
            const after = part.slice(offset + marker.length, offset + marker.length + 160).trimStart().split(/\n|!\[/)[0] ?? ''
            const referenced = (alt.trim().length > 0 && after.trim() === alt.trim()) || imageReference([before, alt, after].join(' '))
            let candidate = byUrl.get(src)
            if (!candidate) {
                if (byUrl.size >= MAX_PAGE_IMAGES) return ''
                candidate = { id: byUrl.size + 1, src, alt, referenced, noise: isNoiseImage(src, alt) && !referenced }
                byUrl.set(src, candidate)
            } else if (referenced) {
                candidate.referenced = true
                candidate.noise = false
            }
            return `〔配图${candidate.id}〕`
        })
    })
    return { prompt, candidates: [...byUrl.values()] }
}

export function readingMarkdown(response: string, candidates: Candidate[]): string {
    const used = new Set<number>()
    const markdown = outsideCode(response, part => part
        .replace(imagePattern, '')
        .replace(/!\[[^\]\n]*\](?:\[[^\]\n]*\])?/g, '')
        .replace(/〔配图(\d+)〕/g, (_, n: string) => {
            const id = Number(n)
            const image = candidates.find(c => c.id === id)
            if (!image || image.noise || used.has(id)) return ''
            used.add(id)
            return '\n\n' + mdImageMarker(image.src, image.alt) + '\n\n'
        }))
    const referenced = candidates.filter(image => image.referenced && !used.has(image.id))
    return referenced.length && markdown.trim() ? markdown.trimEnd() + '\n\n### 原文引用的配图\n\n' + referenced.map(c => mdImageMarker(c.src, c.alt)).join('\n\n') : markdown
}
