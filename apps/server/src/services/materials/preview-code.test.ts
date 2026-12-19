import { describe, expect, it } from 'vitest'
import { formatPreviewCode } from './preview-code'
import { buildMaterialViewHtml } from './kb-export'

describe('资料预览的代码排版', () => {
    it('C# 按括号层级对齐，忽略字符串和注释中的括号', () => {
        const raw = 'class Demo\n{\n void Run()\n {\n Print("}"); // {\n }\n}'
        expect(formatPreviewCode(raw, 'cs')).toBe('class Demo\n{\n    void Run()\n    {\n        Print("}"); // {\n    }\n}')
        const literal = 'class Demo {\n string s = @"line\n  two";\n}'
        expect(formatPreviewCode(literal, 'csharp')).toBe(literal)
    })
    it('展开嵌套 XML，保留属性、混合内容、CDATA 和不完整的示例', () => {
        expect(formatPreviewCode('<root><item value="a > b"/></root>', 'xml')).toBe('<root>\n    <item value="a > b"/>\n</root>')
        for (const raw of ['<p>a <b>b</b></p>', '<r><![CDATA[ <a/> ]]></r>', '<x><y></x>']) {
            expect(formatPreviewCode(raw, 'xml')).toBe(raw)
        }
    })
    it('JSON 保留长整数、重复键及其顺序', () => {
        expect(formatPreviewCode('{"x":90071992547409931,"x":[]}', 'json')).toBe('{\n  "x": 90071992547409931,\n  "x": []\n}')
    })
    it('保留长围栏中的短围栏和行内字面文本，旧代码位于后续段落之前', () => {
        const html = buildMaterialViewHtml({ l2_clean_text: '~~~~text\n~~~\n~~~~\n    let x = 1\n后续段落。\n\n`**literal**`' }, '/file')
        expect(html).toContain('<pre data-lang="text"><code>~~~</code></pre>')
        expect(html.indexOf('let</span>')).toBeLessThan(html.indexOf('后续段落。'))
        expect(html).toContain('<code>**literal**</code>')
    })
})
