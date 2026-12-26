import { mhtmlParts, partBytes, partText, SNAPSHOT_MAX_BYTES, type MhtmlPart } from '../services/search/mhtml-text'

const imageType = /^image\/(?:png|jpeg|gif|webp|avif|svg\+xml|bmp|x-icon|vnd\.microsoft\.icon)$/i
const fontType = /^(?:font\/(?:woff2?|ttf|otf)|application\/(?:font-woff|x-font-woff))$/i
// A small archive may reference one large asset thousands of times. Bound the expanded inline resources.
const MAX_INLINE_CHARS = SNAPSHOT_MAX_BYTES * 2
const MAX_IMPORT_DEPTH = 8

export function resourceUrl(value: string, base: string): string {
    try { return new URL(value, base || undefined).href.split('#')[0]! }
    catch { return value }
}

export class SnapshotResources {
    root?: MhtmlPart
    private parts = new Map<string, MhtmlPart>()
    private encoded = new Map<MhtmlPart, string>()
    private remaining = MAX_INLINE_CHARS

    constructor(mhtml = '') {
        for (const part of mhtmlParts(mhtml)) {
            if (part.type === 'text/html') {
                this.root ??= part
                continue
            }
            if (part.type !== 'text/css' && !imageType.test(part.type) && !fontType.test(part.type)) continue
            if (part.location) this.parts.set(resourceUrl(part.location, this.root?.location ?? ''), part)
            if (part.id) this.parts.set('cid:' + part.id, part)
        }
    }

    private take(text: string): string {
        if (text.length > this.remaining) return ''
        this.remaining -= text.length
        return text
    }

    asset(value: string, base: string, allowFont = false): string {
        if (/^data:/i.test(value)) {
            const mime = /^data:([^;,]+)/i.exec(value)?.[1] ?? ''
            return imageType.test(mime) || (allowFont && fontType.test(mime)) ? this.take(value) : ''
        }
        const part = this.parts.get(resourceUrl(value, base))
        if (!part || !(imageType.test(part.type) || (allowFont && fontType.test(part.type)))) return ''
        let uri = this.encoded.get(part)
        if (!uri) {
            uri = 'data:' + part.type + ';base64,' + partBytes(part).toString('base64')
            this.encoded.set(part, uri)
        }
        return this.take(uri)
    }

    stylesheet(href: string, base: string, parents: MhtmlPart[] = []): string {
        const url = resourceUrl(href, base)
        const part = this.parts.get(url)
        if (part?.type !== 'text/css' || parents.includes(part) || parents.length >= MAX_IMPORT_DEPTH) return ''
        const css = this.take(partText(part))
        return this.css(css, /^https?:/i.test(url) ? url : base, [...parents, part])
    }

    css(css: string, base: string, parents: MhtmlPart[] = []): string {
        // Chromium normally flattens imports. Resolve remaining quoted/url imports relative to their own sheet.
        const reference = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)|"([^"]*)"|'([^']*)')\s*([^;{}]*);|url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi
        return css.replace(reference, (_, d, s, bare, dq, sq, media, ud, us, ub) => {
            if (media !== undefined) {
                const imported = this.stylesheet(d ?? s ?? bare ?? dq ?? sq, base, parents)
                return media.trim() && imported ? '@media ' + media + '{' + imported + '}' : imported
            }
            const value = String(ud ?? us ?? ub).trim()
            if (/^#[\w.-]+$/.test(value)) return 'url(' + value + ')'
            return 'url("' + this.asset(value, base, true).replace(/["\\\r\n]/g, c => '%' + c.charCodeAt(0).toString(16)) + '")'
        }).replace(/<(?=\/style[\s/>])/gi, '\\3c ')
    }
}
