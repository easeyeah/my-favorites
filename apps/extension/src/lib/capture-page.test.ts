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

describe('D166 提取层链接保留与实体解码', () => {
    /** 可变正文 + 可替换锚点的假 content（模拟「替换锚点后 textContent 变化」的真实 DOM 行为） */
    function fakeReadableContent(initial: string, anchors: Array<{ href: string; label: string }>) {
        let text = initial
        const nodes = anchors.map(a => ({
            getAttribute: () => a.href,
            textContent: a.label,
            ownerDocument: { createTextNode: (t: string) => ({ data: t }) },
            replaceWith: (node: { data: string }) => {
                text = text.replace(a.label, node.data)
            },
        }))
        return {
            querySelectorAll: (sel: string) => (sel === 'a[href]' ? nodes : []),
            get textContent() {
                return text
            },
        }
    }

    it('Readability 路径：<a href> 转 Markdown 链接保留（下载地址不再丢失），实体解码为可读字符', () => {
        const content = fakeReadableContent(
            '这是一份资料分享文章的正文段落，内容足够长以通过主干提取的最低字符门槛。'.repeat(8) +
                '🔗 &#19979;&#36733;&#22320;&#22336; 夸克网盘 百度网盘 提取码: zapu',
            [
                { href: 'https://pan.quark.cn/s/abc123', label: '夸克网盘' },
                { href: 'https://pan.baidu.com/s/xyz', label: '百度网盘' },
            ],
        )
        readabilityParse.mockReturnValue({ title: '资料分享', content })
        const r = extractCapture(fakeDoc({ bodyText: '整页噪音' }))
        expect(r.mode).toBe('readability')
        // 锚点 → Markdown 链接（href 保留 = 下载地址不再丢失）
        expect(r.text).toContain('[夸克网盘](https://pan.quark.cn/s/abc123)')
        expect(r.text).toContain('[百度网盘](https://pan.baidu.com/s/xyz)')
        // 数字实体解码为可读中文（&#19979; = 下）
        expect(r.text).toContain('🔗 下载地址')
        expect(r.text).toContain('提取码: zapu')
        expect(r.text).not.toContain('&#')
    })

    it('D166 插图保留：<img> → md 图片标记（去重 + 噪音/小尺寸过滤，替换后锚点不受影响）', () => {
        const text0 = '这是一份带插图的资料分享文章正文，内容足够长以通过主干提取的最低字符门槛。'.repeat(6) + '（插图位）后续说明文字。'
        let text = text0
        const mk = (src: string, alt: string, w?: string, h?: string) => ({
            getAttribute: (n: string) =>
                n === 'src' ? src : n === 'alt' ? alt : n === 'width' ? (w ?? null) : n === 'height' ? (h ?? null) : null,
            textContent: '',
            ownerDocument: { createTextNode: (t: string) => ({ data: t }) },
            replaceWith: (node: { data: string }) => {
                // 模拟「标记插入到 img 所在位置」：插到占位符前，占位符保留给后续节点
                text = text.replace('（插图位）', `${node.data}（插图位）`)
            },
        })
        const content = {
            querySelectorAll: (sel: string) =>
                sel === 'img'
                    ? [
                          mk('https://cdn.example.com/cover.jpg', '资料封面'),
                          mk('/icon.png', '', '16', '16'),
                          mk('https://cdn.example.com/cover.jpg', '资料封面'),
                      ]
                    : [],
            get textContent() {
                return text
            },
        }
        readabilityParse.mockReturnValue({ title: '带图资料', content })
        const r = extractCapture(fakeDoc({ bodyText: '整页噪音' }))
        expect(r.mode).toBe('readability')
        // 去重：同一 src 只保留一个标记；噪音图标（/icon.png）被过滤
        expect((r.text?.match(/!\[资料封面\]/g) ?? []).length).toBe(1)
        expect(r.text).toContain('![资料封面](https://cdn.example.com/cover.jpg)')
        expect(r.text).not.toContain('/icon.png')
        expect(r.text).toContain('后续说明文字')
    })

    it('命名实体解码：字面 &amp; 呈现为 &', () => {
        const content = fakeReadableContent(
            '标题含 A&amp;B 的长文正文，用于验证命名实体解码路径，内容需要足够长才行。'.repeat(8),
            [],
        )
        readabilityParse.mockReturnValue({ title: 't', content })
        const r = extractCapture(fakeDoc({ bodyText: '整页噪音' }))
        expect(r.mode).toBe('readability')
        expect(r.text).toContain('A&B')
        expect(r.text).not.toContain('&amp;')
    })
})
