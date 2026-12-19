import { describe, expect, it } from 'vitest'
import { extractImages } from './extract-images'
import { readingImages, readingMarkdown } from './reading-images'

describe('图文阅读版', () => {
    it('保留示例图与下载链接，剔除外围组件', () => {
        const text = extractImages('<nav><img src="/bad"></nav><figure><img src="/logo.png" width="24" height="24"><figcaption>图1 品牌示例</figcaption></figure><aside class="related"><img src="/bad"></aside><a href="/download">下载</a>', 'https://example.org/')
        expect(text).toContain('https://example.org/logo.png')
        expect(text).toContain('href="/download"')
        expect(text).not.toContain('/bad')
    })
    it('仅恢复原图编号，去重并保留代码和原文有明确引用的步骤图', () => {
        const code = ['````md', '```', '![示例](https://example.org/code)', '````'].join('\n')
        const raw = ['网页页眉', '![logo](https://example.org/logo)', '目录', '按下图完成设置', '[![截图](https://example.org/a(1))](https://example.org/full)', code].join('\n')
        const { prompt, candidates } = readingImages(raw)
        expect(candidates).toHaveLength(2)
        expect(prompt).not.toContain('/full')
        expect(candidates[0]?.noise).toBe(true)
        const body = readingMarkdown('正文\n〔配图1〕\n〔配图2〕\n〔配图2〕\n![新图](https://example.org/new)\n' + code, candidates)
        expect(body).toContain(code)
        expect(body).not.toMatch(/example.org\/(logo|new)/)
        expect(body.match(/a%281%29/g)).toHaveLength(1)
        expect(readingMarkdown('已整理的教程正文', candidates)).toContain('原文引用的配图')
    })
})
