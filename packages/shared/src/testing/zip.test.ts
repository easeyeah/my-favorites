import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { crc32, readZipArchive, zipChunks, type ZipEntryInput } from '../domains/content/zip'

async function collect(entries: ZipEntryInput[], deflate?: (d: Uint8Array) => Uint8Array): Promise<Uint8Array> {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const c of zipChunks(entries, deflate)) {
        chunks.push(c)
        size += c.length
    }
    const out = new Uint8Array(size)
    let off = 0
    for (const c of chunks) {
        out.set(c, off)
        off += c.length
    }
    return out
}

describe('zip 写入/读取（D158 知识库导出）', () => {
    it('DEFLATE 模式回环：中文名 + UTF-8 标志 + 内容一致 + CRC 校验通过', async () => {
        const entries: ZipEntryInput[] = [
            { name: 'index.md', content: '# 索引\n', mtime: new Date('2026-12-13T08:00:00') },
            { name: '技术开发/算法/Rust Book.md', content: '---\ntitle: "Rust"\n---\n# Rust Book\n正文'.repeat(50) },
            { name: '未分类/笔记.md', content: '中文内容：知识库导出' },
        ]
        const archive = await collect(entries, d => deflateRawSync(d))
        // ZIP 魔数：局部头 PK\x03\x04 在头部，EOCD PK\x05\x06 在尾 22 字节起
        expect(archive[0]).toBe(0x50)
        expect(archive[1]).toBe(0x4b)
        const tail = archive.length - 22
        expect([...archive.slice(tail, tail + 4)]).toEqual([0x50, 0x4b, 0x05, 0x06])

        const read = readZipArchive(archive, d => inflateRawSync(d))
        expect(read.map(e => e.name)).toEqual(['index.md', '技术开发/算法/Rust Book.md', '未分类/笔记.md'])
        expect(new TextDecoder().decode(read[0]!.content)).toBe('# 索引\n')
        expect(new TextDecoder().decode(read[1]!.content)).toContain('正文')
        expect(new TextDecoder().decode(read[2]!.content)).toBe('中文内容：知识库导出')
    })

    it('STORE 模式（浏览器演示路径）同样回环', async () => {
        const archive = await collect([{ name: 'a/first.md', content: 'store 模式不压缩' }])
        const read = readZipArchive(archive)
        expect(read).toHaveLength(1)
        expect(read[0]!.name).toBe('a/first.md')
        expect(new TextDecoder().decode(read[0]!.content)).toBe('store 模式不压缩')
    })

    it('crc32 对已知向量与空输入稳定', () => {
        expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926)
        expect(crc32(new Uint8Array(0))).toBe(0)
    })

    it('损坏的包如实报错，不解出坏内容', async () => {
        const archive = await collect([{ name: 'x.md', content: 'hello' }], d => deflateRawSync(d))
        // 破坏中央目录里的 CRC 登记 → 读出内容 CRC 不符，拒绝交付
        const cdCrc = archive.length - 22 - (46 + 4) + 16
        const crcBroken = archive.slice()
        crcBroken[cdCrc] = crcBroken[cdCrc]! ^ 0xff
        expect(() => readZipArchive(crcBroken, d => inflateRawSync(d))).toThrow(/crc/)
        // 破坏局部头签名 → 结构性报错
        const sigBroken = archive.slice()
        sigBroken[0] = 0xff
        expect(() => readZipArchive(sigBroken, d => inflateRawSync(d))).toThrow(/local/)
        // 截断 → 找不到 EOCD
        expect(() => readZipArchive(new Uint8Array([1, 2, 3]))).toThrow(/eocd/)
    })

    it('惰性产出：生成器消费到一半即可拿到已产出的帧（背压契约）', async () => {
        const gen = zipChunks([
            { name: 'a.md', content: 'a' },
            { name: 'b.md', content: 'b' },
        ])
        const first = await gen.next()
        expect(first.value![0]).toBe(0x50) // 第一个产出 = 局部头，无需等全集
        await gen.return(undefined)
    })
})
