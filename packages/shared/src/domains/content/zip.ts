/**
 * ZIP 归档写入/读取（D158 资料库知识库导出）：纯 TS 帧格式实现，零 npm 依赖。
 *
 * 分工与依赖：
 *  - 帧头/中央目录/CRC32 在这里单一实现，两端共享（服务端导出 + web 演示模式，D103 同一实现）；
 *  - 压缩算法注入：服务端传 zlib.deflateRawSync（method 8），浏览器演示模式省略 = STORE（method 0，
 *    演示库体量下无损体验）；本包不 import node:zlib——web bundle 禁 Node 内置模块；
 *  - 读取器只服务导出包校验与测试：只读本写入器产出的帧形态（无 data descriptor、无加密、无 zip64），
 *    遇到不支持的形态如实抛错，不静默解出坏内容。
 */

export interface ZipEntryInput {
    /** 归档内路径（UTF-8）；撞名去重是调用方责任 */
    name: string
    content: string | Uint8Array
    mtime?: Date
}

/** 压缩注入：服务端 zlib.deflateRawSync；省略 = STORE 不压缩 */
export type ZipDeflate = (data: Uint8Array) => Uint8Array
/** 解压注入（读取器）：入参压缩数据与登记的未压缩尺寸，调用方校验长度 */
export type ZipInflate = (data: Uint8Array, uncompressedSize: number) => Uint8Array

export interface ZipEntryRead {
    name: string
    content: Uint8Array
}

const UTF8_FLAG = 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8
/** EOCD 单 record 上限：超过必须走 zip64，本写入器不支持——如实报错而非产出坏包 */
const MAX_ENTRIES = 65_535

let crcTableCache: Uint32Array | undefined

function crcTable(): Uint32Array {
    if (crcTableCache) return crcTableCache
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
        t[n] = c
    }
    crcTableCache = t
    return t
}

export function crc32(data: Uint8Array): number {
    const t = crcTable()
    let c = 0xffffffff
    for (let i = 0; i < data.length; i++) c = t[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
}

function dosDateTime(d: Date): { dosTime: number; dosDate: number } {
    const year = Math.max(1980, d.getFullYear())
    return {
        dosTime: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
        dosDate: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    }
}

/**
 * 流式产出 ZIP 帧（局部头/条目数据/中央目录/EOCD）。entries 惰性消费——调用方
 * （服务端逐条拉库）保持背压，内存峰值 = 单条目 + 中央目录头，不缓存全集。
 */
export async function* zipChunks(
    entries: AsyncIterable<ZipEntryInput> | Iterable<ZipEntryInput>,
    deflate?: ZipDeflate,
): AsyncGenerator<Uint8Array> {
    const enc = new TextEncoder()
    const central: Uint8Array[] = []
    let offset = 0
    let count = 0
    for await (const entry of entries) {
        const nameBytes = enc.encode(entry.name)
        const raw = typeof entry.content === 'string' ? enc.encode(entry.content) : entry.content
        const data = deflate ? deflate(raw) : raw
        const crc = crc32(raw)
        const { dosTime, dosDate } = dosDateTime(entry.mtime ?? new Date())
        const method = deflate ? METHOD_DEFLATE : METHOD_STORE
        const local = new Uint8Array(30 + nameBytes.length)
        const lv = new DataView(local.buffer)
        lv.setUint32(0, 0x04034b50, true)
        lv.setUint16(4, 20, true) // version needed
        lv.setUint16(6, UTF8_FLAG, true)
        lv.setUint16(8, method, true)
        lv.setUint16(10, dosTime, true)
        lv.setUint16(12, dosDate, true)
        lv.setUint32(14, crc, true)
        lv.setUint32(18, data.length, true)
        lv.setUint32(22, raw.length, true)
        lv.setUint16(26, nameBytes.length, true)
        local.set(nameBytes, 30)
        yield local
        yield data

        const cd = new Uint8Array(46 + nameBytes.length)
        const cv = new DataView(cd.buffer)
        cv.setUint32(0, 0x02014b50, true)
        cv.setUint16(4, 20, true) // version made by
        cv.setUint16(6, 20, true) // version needed
        cv.setUint16(8, UTF8_FLAG, true)
        cv.setUint16(10, method, true)
        cv.setUint16(12, dosTime, true)
        cv.setUint16(14, dosDate, true)
        cv.setUint32(16, crc, true)
        cv.setUint32(20, data.length, true)
        cv.setUint32(24, raw.length, true)
        cv.setUint16(28, nameBytes.length, true)
        cv.setUint32(42, offset, true)
        cd.set(nameBytes, 46)
        central.push(cd)
        offset += local.length + data.length
        count += 1
        if (count > MAX_ENTRIES) {
            throw new Error(`zip64_not_supported_over_${MAX_ENTRIES}_entries`)
        }
    }
    let cdSize = 0
    for (const c of central) {
        cdSize += c.length
        yield c
    }
    const eocd = new Uint8Array(22)
    const ev = new DataView(eocd.buffer)
    ev.setUint32(0, 0x06054b50, true)
    ev.setUint16(8, count, true)
    ev.setUint16(10, count, true)
    ev.setUint32(12, cdSize, true)
    ev.setUint32(16, offset, true)
    yield eocd
}

/**
 * 读取本写入器产出的 ZIP（导出包校验/测试）。逐条目做 CRC 校验与解压后长度校验，
 * 坏包如实抛错。inflate 仅在归档含 DEFLATE 条目时必须提供。
 */
export function readZipArchive(data: Uint8Array, inflate?: ZipInflate): ZipEntryRead[] {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
    const dec = new TextDecoder()
    // 从尾部找 EOCD（容忍注释；本写入器不写注释，扫描窗取规范上限）
    let eocd = -1
    const minEocd = Math.max(0, data.length - 22 - 65_536)
    for (let i = data.length - 22; i >= minEocd; i--) {
        if (view.getUint32(i, true) === 0x06054b50) {
            eocd = i
            break
        }
    }
    if (eocd < 0) throw new Error('zip_eocd_not_found')
    // EOCD：sig(4) 起始磁盘(2)@4 CD起始磁盘(2)@6 本盘条目(2)@8 总条目(2)@10 CD尺寸(4)@12 CD偏移(4)@16
    const count = view.getUint16(eocd + 10, true)
    const cdOffset = view.getUint32(eocd + 16, true)

    const entries: ZipEntryRead[] = []
    let p = cdOffset
    for (let n = 0; n < count; n++) {
        if (view.getUint32(p, true) !== 0x02014b50) throw new Error('zip_central_header_corrupt')
        const method = view.getUint16(p + 10, true)
        const crc = view.getUint32(p + 16, true)
        const csize = view.getUint32(p + 20, true)
        const usize = view.getUint32(p + 24, true)
        const nameLen = view.getUint16(p + 28, true)
        const localOffset = view.getUint32(p + 42, true)
        const name = dec.decode(data.subarray(p + 46, p + 46 + nameLen))

        if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('zip_local_header_corrupt')
        const localNameLen = view.getUint16(localOffset + 26, true)
        const extraLen = view.getUint16(localOffset + 28, true)
        const dataStart = localOffset + 30 + localNameLen + extraLen
        const compressed = data.subarray(dataStart, dataStart + csize)
        let content: Uint8Array
        if (method === METHOD_STORE) {
            content = compressed
        } else if (method === METHOD_DEFLATE) {
            if (!inflate) throw new Error('zip_inflate_required')
            content = inflate(compressed, usize)
            if (content.length !== usize) throw new Error(`zip_size_mismatch:${name}`)
        } else {
            throw new Error(`zip_method_unsupported:${method}`)
        }
        if (crc32(content) !== crc) throw new Error(`zip_crc_mismatch:${name}`)
        entries.push({ name, content })
        p += 46 + nameLen
    }
    return entries
}
