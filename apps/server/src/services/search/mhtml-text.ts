/**
 * 快照索引用纯文本提取（D175）。
 * 复用查看器的 MHTML→HTML 提取，再剥标签得到可检索纯文本——不存原始 HTML、不执行脚本、不出站。
 */
import { parentPort, workerData } from 'node:worker_threads'
import { openSync, readSync, closeSync, fstatSync } from 'node:fs'

// 与上传共用 20 MiB 预算。单线程逐份解析，先校验实际大小再分配。
export const SNAPSHOT_MAX_BYTES = 20 * 1024 * 1024
/** 提取 MHTML 中第一个 text/html part 的源码 */
export function extractHtmlFromMhtml(mhtml: string): string | null {
    // 分割 boundary
    const boundaryMatch = /boundary="?([^";\r\n]+)"?/i.exec(mhtml)
    if (!boundaryMatch?.[1]) {
        // 非multipart：直接当 HTML 试试
        return /<html|<!doctype/i.test(mhtml) ? mhtml : null
    }
    const parts = mhtml.split(`--${boundaryMatch[1]}`)
    for (const rawPart of parts) {
        const part = rawPart.replace(/^\r?\n/, '') // 去掉 boundary 行后的换行残留
        const headerBlock = part.split('\r\n\r\n')[0] ?? ''
        if (/content-type:\s*text\/html/i.test(headerBlock)) {
            const headerEnd = part.indexOf('\r\n\r\n')
            if (headerEnd < 0) continue
            const headers = part.slice(0, headerEnd)
            const body = part.slice(headerEnd + 4)
            if (/content-transfer-encoding:\s*quoted-printable/i.test(headers)) {
                return decodeQuotedPrintable(body)
            }
            if (/content-transfer-encoding:\s*base64/i.test(headers)) {
                try {
                    return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8')
                } catch {
                    return null
                }
            }
            return body
        }
    }
    return null
}

function decodeQuotedPrintable(input: string): string {
    // =XX 十六进制；= 行尾软换行。字节级解码（UTF-8 多字节内容需 Buffer 组合）
    const soft = input.replace(/=\r?\n/g, '')
    const bytes = Buffer.allocUnsafe(soft.length)
    let used = 0
    for (let i = 0; i < soft.length; i++) {
        if (soft[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(soft.slice(i + 1, i + 3))) {
            bytes[used++] = parseInt(soft.slice(i + 1, i + 3), 16)
            i += 2
        } else {
            bytes[used++] = soft.charCodeAt(i) & 0xff
        }
    }
    return bytes.toString('utf8', 0, used)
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
