import { describe, expect, it } from 'vitest'
import { extractPageSnippet } from './crawl'
import { CLASSIFY_MAIN_MIN_CHARS, extractClassifySnippet, prepareClassifyHtml } from './classify-snippet'
import { SUGGEST_SNIPPET_CHARS } from './suggest'

const productHome =
    '<html><head><title>PhoneBridge · Your Android phone and your PC, working as one</title>' +
    '<meta name="description" content="Notifications, texts and calls on your PC. Files and clipboard both ways.">' +
    '</head><body>' +
    '<header><nav>' +
    '<a href="features">Features</a><a href="docs">Docs</a><a href="download">Download</a>' +
    '<details><summary>English</summary>Deutsch 日本語 简体中文 繁體中文 Türkçe Português Español Français Русский 한국어 العربية</details>' +
    '</nav></header>' +
    '<main id="main"><h1>Your Android phone and your PC, working as one.</h1>' +
    '<p>Notifications, texts and calls on your PC. Files and clipboard both ways. Your phone\'s screen in a window.</p>' +
    '<a href="download">Download</a> <a href="https://github.com/example/phonebridge">Source on GitHub</a>' +
    '</main>' +
    '<footer>Help Privacy Language</footer>' +
    '</body></html>'

const downloadPortal =
    '<html><head><title>软件园 - 免费软件下载</title>' +
    '<meta name="description" content="提供 Windows 软件安装包下载与校验">' +
    '</head><body>' +
    '<nav><a href="/">首页</a><a href="/download">下载</a></nav>' +
    '<main><p>选择操作系统和版本，下载绘图软件安装包并校验签名。</p></main>' +
    '</body></html>'

describe('extractClassifySnippet', () => {
    it('导航和语言切换不再占满分类摘录，正文用途仍在', () => {
        const raw = extractPageSnippet(productHome, SUGGEST_SNIPPET_CHARS)
        expect(raw.text).toContain('Deutsch')
        expect(raw.text).toContain('Download')

        const snippet = extractClassifySnippet(productHome, SUGGEST_SNIPPET_CHARS)
        expect(snippet.title).toContain('working as one')
        expect(snippet.description).toContain('Notifications, texts and calls')
        expect(snippet.text).toContain('working as one')
        expect(snippet.text).toContain('Files and clipboard both ways')
        expect(snippet.text).not.toContain('Deutsch')
        expect(snippet.text).not.toContain('简体中文')
        expect(snippet.text).not.toContain('Features')
        expect(snippet.text).not.toContain('Help Privacy')
    })

    it('分类正文不再重复页面标题，避免下载页摘录以 Download 开头', () => {
        const html =
            '<html><head><title>Download · PhoneBridge</title>' +
            '<meta name="description" content="Download PhoneBridge for Android and Windows.">' +
            '</head><body><main><p>Install PhoneBridge on your PC and phone, then pair them to read notifications.</p></main></body></html>'
        const snippet = extractClassifySnippet(html, SUGGEST_SNIPPET_CHARS)
        expect(snippet.title).toBe('Download · PhoneBridge')
        expect(snippet.text).toContain('pair them to read notifications')
        expect(snippet.text.startsWith('Download')).toBe(false)
        expect(snippet.text).not.toContain('Download · PhoneBridge')
    })

    it('真正的软件下载站去掉导航后，安装包用途仍留在正文', () => {
        const snippet = extractClassifySnippet(downloadPortal, SUGGEST_SNIPPET_CHARS)
        expect(snippet.description).toContain('安装包下载')
        expect(snippet.text).toContain('下载绘图软件安装包并校验签名')
        expect(snippet.text).not.toContain('首页')
    })

    it('没有足够长的正文地标时，仍去掉页头页脚后取剩余正文', () => {
        const html =
            '<html><head><title>短页</title></head><body>' +
            '<header>站点导航 Download English</header>' +
            '<main>短</main>' +
            '<p>把手机通知同步到电脑，并双向传送文件。</p>' +
            '<footer>版权</footer>' +
            '</body></html>'
        expect('短'.length).toBeLessThan(CLASSIFY_MAIN_MIN_CHARS)
        const prepared = prepareClassifyHtml(html)
        expect(prepared).toContain('把手机通知同步到电脑')
        expect(prepared).not.toContain('站点导航')
        expect(prepared).not.toContain('版权')
    })

    it('资料抓取口径保持原样，分类剥离不影响 extractPageSnippet', () => {
        const raw = extractPageSnippet(productHome, 20_000)
        expect(raw.text).toContain('Deutsch')
        expect(raw.text).toContain('[Download](download)')
    })
})
