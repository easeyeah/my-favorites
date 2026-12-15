import { describe, expect, it } from 'vitest'
import { decodeHtmlEntities } from '../domains/content/entities'

describe('decodeHtmlEntities（D166 提取层实体解码）', () => {
    it('数字实体：十进制与十六进制解码（资源页下载地址场景）', () => {
        expect(decodeHtmlEntities('&#19979;&#36733;&#22320;&#22336;')).toBe('下载地址')
        expect(decodeHtmlEntities('&#x1F517;')).toBe('🔗')
        expect(decodeHtmlEntities('&#22840;&#20811;')).toBe('夸克')
    })

    it('命名实体白名单解码；未识别形态原样保留（不误拆用户正文）', () => {
        expect(decodeHtmlEntities('A&amp;B&nbsp;C')).toBe('A&B C')
        expect(decodeHtmlEntities('&copy; 2024 &mdash; 好')).toBe('© 2024 — 好')
        expect(decodeHtmlEntities('&notanentity; &amp;x')).toBe('&notanentity; &x')
    })
})
