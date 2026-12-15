/**
 * HTML 实体解码（D166 提取层修复）：网页提取的正文常带源页面转义的字面量——
 * 命名实体（&nbsp;/&amp;…）与数字实体（&#19979; = 下、&#x1F517; = 🔗）。按字面渲染会
 * 满屏实体噪音，且资源类页面的下载地址/提取码常以实体形态出现——提取时统一解码。
 *
 * 使用边界：只解码 HTML 合法形态（命名白名单 + 十进制/十六进制数字），不猜测；
 * 未识别的实体原样保留（避免把用户正文里的字面 &amp;x 误拆）。
 */

const NAMED: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    ldquo: '\u201c',
    rdquo: '\u201d',
    lsquo: '\u2018',
    rsquo: '\u2019',
    middot: '·',
    hellip: '…',
    mdash: '—',
    ndash: '–',
    times: '×',
    laquo: '«',
    raquo: '»',
    deg: '°',
    plusmn: '±',
    dagger: '†',
    bull: '•',
    ensp: '\u2002',
    emsp: '\u2003',
    thinsp: '\u2009',
    yen: '¥',
    euro: '€',
    pound: '£',
    sect: '§',
    para: '¶',
    copy: '©',
    reg: '®',
    trade: '™',
    larr: '←',
    rarr: '→',
    uarr: '↑',
    darr: '↓',
    harr: '↔',
}

/** HTML 实体解码：命名实体（白名单）+ 十进制/十六进制数字实体。未识别形态原样保留。 */
export function decodeHtmlEntities(raw: string): string {
    return raw.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([a-zA-Z][a-zA-Z0-9]*));/g, (whole, hex, dec, name) => {
        if (hex) {
            const code = Number.parseInt(hex, 16)
            return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole
        }
        if (dec) {
            const code = Number.parseInt(dec, 10)
            return Number.isSafeInteger(code) && code > 0 ? String.fromCodePoint(code) : whole
        }
        return NAMED[name] ?? whole
    })
}
