import { beforeEach, describe, expect, it, vi } from 'vitest'

const readabilityParse = vi.fn()
vi.mock('@mozilla/readability', () => ({
    Readability: class {
        constructor(_doc: unknown) {}
        parse() {
            return readabilityParse()
        }
    },
}))

import { extractCapture } from './capture-page'

function fakeDoc(opts: { title?: string; bodyText?: string } = {}): Document {
    const text = opts.bodyText ?? '兜底正文内容'
    return {
        title: opts.title ?? '页面标题',
        location: { href: 'https://example.com/a' },
        querySelector: (sel: string) => (sel === 'article' ? { innerText: text } : null),
        body: { innerText: text },
        cloneNode: () => fakeDoc(opts),
    } as unknown as Document
}

beforeEach(() => {
    readabilityParse.mockReset()
})

describe('extractCapture（D97 正文提取）', () => {
    it('Readability 主干提取成功 → readability 模式 + 规范化文本 + article 标题', () => {
        readabilityParse.mockReturnValue({
            title: '文章标题',
            textContent: '这是主干正文。这是一段足够长的内容，用于超过最低阈值。'.repeat(12),
        })
        const r = extractCapture(fakeDoc({ bodyText: '整页噪音' }))
        expect(r.mode).toBe('readability')
        expect(r.text).toContain('这是主干正文。')
        expect(r.title).toBe('文章标题')
    })

    it('主干过短（入口页特征）→ 回退 innerText 整页兜底', () => {
        readabilityParse.mockReturnValue({ title: '官网首页', textContent: '太短' })
        const r = extractCapture(fakeDoc({ bodyText: '整页  兜底\n文本' }))
        expect(r.mode).toBe('innertext')
        expect(r.text).toBe('整页 兜底 文本')
        expect(r.title).toBe('页面标题')
    })

    it('Readability 抛错 → 不外溢，回退 innerText', () => {
        readabilityParse.mockImplementation(() => {
            throw new Error('parse failed')
        })
        const r = extractCapture(fakeDoc({ bodyText: '兜底' }))
        expect(r.mode).toBe('innertext')
        expect(r.text).toBe('兜底')
    })

    it('正文截断 2 万字（与旧口径一致）', () => {
        readabilityParse.mockReturnValue({ title: 't', textContent: '字'.repeat(30000) })
        const r = extractCapture(fakeDoc())
        expect(r.mode).toBe('readability')
        expect((r.text ?? '').length).toBe(20000)
    })

    it('meta/og/favicon 原样透传', () => {
        readabilityParse.mockReturnValue(null)
        const doc = {
            title: 't',
            location: { href: 'https://example.com/a' },
            querySelector: (sel: string) => (sel === 'meta[property="og:image"]' ? { content: '/cover.png' } : null),
            body: { innerText: '兜底' },
            cloneNode: () => doc,
        } as unknown as Document
        const r = extractCapture(doc)
        expect(r.ogImage).toBe('https://example.com/cover.png')
        expect(r.mode).toBe('innertext')
    })
})
