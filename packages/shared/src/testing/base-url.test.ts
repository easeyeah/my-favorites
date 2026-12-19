import { describe, expect, it } from 'vitest'
import { baseUrlFromBookmark } from '../index'

describe('baseUrlFromBookmark', () => {
    it('抽出 host 与 https 根路径，丢掉路径和参数', () => {
        expect(baseUrlFromBookmark('https://GitHub.com/foo/bar?tab=readme')).toEqual({
            host: 'github.com',
            baseUrl: 'https://github.com/',
        })
    })

    it('保留非默认端口，拒绝非 http(s)', () => {
        expect(baseUrlFromBookmark('http://docs.example.com:8443/a')).toEqual({
            host: 'docs.example.com:8443',
            baseUrl: 'https://docs.example.com:8443/',
        })
        expect(baseUrlFromBookmark('javascript:alert(1)')).toBeNull()
        expect(baseUrlFromBookmark('')).toBeNull()
    })
})
