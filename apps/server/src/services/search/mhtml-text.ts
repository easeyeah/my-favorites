/**
 * 快照索引用纯文本提取（D175）。
 * 复用查看器的 MHTML→HTML 提取，再剥标签得到可检索纯文本——不存原始 HTML、不执行脚本、不出站。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { openSync, readSync, closeSync, fstatSync } from 'node:fs'

// 与上传共用 20 MiB 预算。单线程逐份解析，先校验实际大小再分配。
export const SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024
/** Chromium pageCapture emits a flat multipart/related archive. Keep resource bodies encoded until used. */
export interface MhtmlPart {
    type: string
    location: string
    id: string
    charset: string
    encoding: string
    body: string
}

export function* mhtmlParts(source: string): Generator<MhtmlPart> {
    const headerEnd = /\r?\n\r?\n/.exec(source)
    const headers = source.slice(0, headerEnd?.index ?? 0)
    const boundary = /\bboundary\s*=\s*(?:"([^"]+)"|([^\s;]+))/i.exec(headers)
    if (!boundary) {
        if (/<html|<!doctype/i.test(source)) {
            yield { type: 'text/html', location: '', id: '', encoding: '', charset: 'utf-8', body: source }
        }
        return
    }
    const delimiter = '--' + (boundary[1] ?? boundary[2])
    const marker = '\n' + delimiter
    let start = source.indexOf(marker)
    while (start >= 0) {
        const after = start + marker.length
        if (source.startsWith('--', after)) break
        const next = source.indexOf(marker, after)
        const part = source.slice(after, next < 0 ? undefined : next).replace(/^\r?\n/, '').replace(/\r$/, '')
        start = next
        const separator = /\r?\n\r?\n/.exec(part)
        if (!separator) continue
        const fields = new Map<string, string>()
        for (const line of part.slice(0, separator.index).replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
            const colon = line.indexOf(':')
            if (colon > 0) fields.set(line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim())
        }
        const contentType = fields.get('content-type') ?? ''
        yield {
            type: contentType.split(';')[0]!.trim().toLowerCase(),
            location: fields.get('content-location') ?? '',
            id: (fields.get('content-id') ?? '').replace(/^<|>$/g, ''),
            encoding: (fields.get('content-transfer-encoding') ?? '').toLowerCase(),
            charset: /charset=["']?([^"'\s;]+)/i.exec(contentType)?.[1] ?? 'utf-8',
            body: part.slice(separator.index + separator[0].length),
        }
    }
}

export function partBytes(part: MhtmlPart): Buffer {
    if (part.encoding === 'base64') return Buffer.from(part.body, 'base64')
    if (part.encoding === 'quoted-printable') {
        const bytes = part.body.replace(/=\r?\n/g, '').replace(/=([a-f\d]{2})/gi, (_, hex: string) =>
            String.fromCharCode(parseInt(hex, 16)))
        return Buffer.from(bytes, 'latin1')
    }
    return Buffer.from(part.body, 'utf8')
}

export function partText(part: MhtmlPart): string {
    if (!['base64', 'quoted-printable'].includes(part.encoding)) return part.body
    const bytes = partBytes(part)
    try { return new TextDecoder(part.charset).decode(bytes) }
    catch { return bytes.toString('utf8') }
}

/** 提取 MHTML 中第一个 text/html part 的源码 */
export function extractHtmlFromMhtml(mhtml: string): string | null {
    for (const part of mhtmlParts(mhtml)) {
        if (part.type === 'text/html') return partText(part)
    }
    return null
}

/** 单份快照正文索引上限（字符）。依据：NAS 内存与 LIKE 扫描成本；超长截断仍可命中前部。 */
export const SNAPSHOT_INDEX_MAX_CHARS = 100_000

export type MhtmlTextResult =
    | { ok: true; text: string; truncated: boolean }
    | { ok: false; reason: 'no_html_part' | 'empty_text' | 'decode_failed' }

/** HTML → 纯文本：去脚本/样式块、剥标签、折叠空白、截断 */
export function htmlToPlainText(html: string, maxChars = SNAPSHOT_INDEX_MAX_CHARS): string {
    let s = html
    s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
    s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ')
    s = s.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    s = s.replace(/<!--[\s\S]*?-->/g, ' ')
    s = s.replace(/<[^>]+>/g, ' ')
    s = decodeBasicEntities(s)
    s = s.replace(/\s+/g, ' ').trim()
    if (s.length > maxChars) return s.slice(0, maxChars)
    return s
}

function decodeBasicEntities(s: string): string {
    return s
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/g, "'")
        .replace(/&#(\d+);/g, (_, n) => {
            const code = Number(n)
            return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ' '
        })
}

/** MHTML 字节/文本 → 可索引纯文本。损坏/无 HTML 部分如实失败，不抛。 */
export function extractPlainTextFromMhtml(mhtml: string): MhtmlTextResult {
    try {
        const html = extractHtmlFromMhtml(mhtml)
        if (!html) return { ok: false, reason: 'no_html_part' }
        const text = htmlToPlainText(html)
        if (!text) return { ok: false, reason: 'empty_text' }
        return {
            ok: true,
            text,
            truncated: text.length >= SNAPSHOT_INDEX_MAX_CHARS,
        }
    } catch {
        return { ok: false, reason: 'decode_failed' }
    }
}

// 独立 worker 入口。只接收主进程复核过的文件路径，MHTML 始终仅作数据。
if (parentPort && workerData?.snapshotParser) {
    const port = parentPort
    port.on('message', ({ path, size }: { path: string; size: number }) => {
        try {
            if (size < 0 || size > SNAPSHOT_MAX_BYTES) return port.postMessage({ ok: false, reason: 'invalid_size' })
            const fd = openSync(path, 'r')
            try {
                if (fstatSync(fd).size !== size) return port.postMessage({ ok: false, reason: 'size_changed' })
                const buf = Buffer.allocUnsafe(size)
                let offset = 0
                while (offset < size) {
                    const n = readSync(fd, buf, offset, size - offset, null)
                    if (!n) throw Error('short read')
                    offset += n
                }
                port.postMessage(extractPlainTextFromMhtml(buf.toString('utf8')))
            } finally {
                closeSync(fd)
            }
        } catch {
            port.postMessage({ ok: false, reason: 'read_error' })
        }
    })
}
