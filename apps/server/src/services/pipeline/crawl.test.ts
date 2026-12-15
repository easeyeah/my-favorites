/** D142：extractPageSnippet 共享提取（crawlOne 取证与 suggest 内容增强共用，D102 收口） */
import { describe, expect, it } from 'vitest'
import { extractPageSnippet } from './crawl'

describe('extractPageSnippet', () => {
    const html =
        '<html><head><title>  七五网 - 高清影视  </title>' +
        '<meta name="description" content="在线电影电视剧">' +
        '</head><body><script>var x = 1</script><style>.a{color:red}</style>' +
        '<h1>最新电影</h1><p>电视剧  综艺\n动漫</p></body></html>'

    it('title 去空白、description 取 meta、正文剥脚本样式与标签并折叠空白', () => {
        const s = extractPageSnippet(html, 1200)
        expect(s.title).toBe('七五网 - 高清影视')
        expect(s.description).toBe('在线电影电视剧')
        expect(s.text).toContain('最新电影')
        expect(s.text).toContain('电视剧 综艺\n动漫') // D165 起 \n 结构保留（md 契约需要段落边界）
        expect(s.text).not.toContain('var x')
        expect(s.text).not.toContain('color:red')
        expect(s.text).not.toContain('<')
    })

    it('og:description 兜底；无 title/description 时为 null', () => {
        const s = extractPageSnippet(
            '<meta property="og:description" content="OG 描述"><p>正文</p>',
            1200,
        )
        expect(s.title).toBeNull()
        expect(s.description).toBe('OG 描述')
        expect(s.text).toContain('正文')
    })

    it('maxChars 截断正文（suggest 1200 / crawlOne 20k 各取所需）', () => {
        const long = '<p>' + '字'.repeat(5000) + '</p>'
        expect(extractPageSnippet(long, 1200).text).toHaveLength(1200)
        expect(extractPageSnippet(long, 20_000).text).toHaveLength(5000)
    })
})
describe('D166 链接保留与实体解码', () => {
    it('extractPageSnippet：<a href> 转 Markdown 链接、实体解码（下载地址不再丢失）', () => {
        const htmlWithLinks =
            '<html><head><title>资料分享</title></head><body>' +
            '<p>正文段落。</p>' +
            '<p>&#128279; &#19979;&#36733;&#22320;&#22336; <a href="https://pan.quark.cn/s/abc123">&#22840;&#20811;&#32593;&#30424;</a> ' +
            '<a href="https://pan.baidu.com/s/xyz">&#30334;&#24230;&#32593;&#30424;</a> &#25552;&#21462;&#30721;: zapu</p>' +
            '<p>版权所有 © 2024</p>' +
            '</body></html>'
        const r = extractPageSnippet(htmlWithLinks, 1200)
        expect(r.text).toContain('[夸克网盘](https://pan.quark.cn/s/abc123)')
        expect(r.text).toContain('[百度网盘](https://pan.baidu.com/s/xyz)')
        expect(r.text).toContain('🔗 下载地址')
        expect(r.text).toContain('提取码: zapu')
        expect(r.text).toContain('版权所有 © 2024')
        expect(r.text).not.toContain('&#')
    })
})


describe('D166 图片标记保留', () => {
    it('<img> → Markdown 图片标记（logo/图标/小尺寸装饰过滤，相对地址按页面 URL 解析）', () => {
        const html =
            '<html><head><title>资料页</title></head><body>' +
            '<img src="/static/logo.png" alt="站点logo" width="80">' +
            '<img src="https://cdn.example.com/cover.jpg" alt="资料封面">' +
            '<img src="https://cdn.example.com/diagram.png" alt="参数图解" width="800" height="600">' +
            '<img src="/icon.png" width="16" height="16">' +
            '<img src="https://cdn.example.com/chart.png" alt="图表">' +
            '<p>正文段落。</p>' +
            '</body></html>'
        const r = extractPageSnippet(html, 20000, 'https://example.com/posts/9119')
        // logo/小图标被过滤；内容插图保留为 md 标记，相对地址按页面 URL 解析为绝对
        expect(r.text).toContain('![资料封面](https://cdn.example.com/cover.jpg)')
        expect(r.text).toContain('![参数图解](https://cdn.example.com/diagram.png)')
        expect(r.text).toContain('![图表](https://cdn.example.com/chart.png)')
        expect(r.text).not.toContain('logo.png')
        expect(r.text).not.toContain('/icon.png')
        // 图片标记数封顶（MAX_PAGE_IMAGES）
    })
})
