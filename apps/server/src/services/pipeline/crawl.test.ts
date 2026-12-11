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
        expect(s.text).toContain('电视剧 综艺 动漫')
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