import { describe, expect, it } from 'vitest'
import { shareParamsToAdd } from './capture-landing'

describe('D143 shareParamsToAdd（Web Share Target 落地解析）', () => {
    it('优先取 url 参数并带标题', () => {
        const got = shareParamsToAdd('?url=https%3A%2F%2Fexample.com%2Fa&title=Example')
        expect(got).toEqual({ url: 'https://example.com/a', title: 'Example' })
    })

    it('url 缺失时从 text 提取首个 http(s) 链接', () => {
        const got = shareParamsToAdd('?text=%E7%9C%8B%E8%BF%99%E4%B8%AA%20https%3A%2F%2Fexample.com%2Fb%20%E4%B8%8D%E9%94%99')
        expect(got?.url).toBe('https://example.com/b')
    })

    it('非 http(s) 的 url 参数不采信，回退 text', () => {
        const got = shareParamsToAdd('?url=javascript%3Aalert(1)&text=https%3A%2F%2Fexample.com%2Fc')
        expect(got?.url).toBe('https://example.com/c')
    })

    it('无有效链接返回 null（普通页面加载不受影响）', () => {
        expect(shareParamsToAdd('')).toBeNull()
        expect(shareParamsToAdd('?mock')).toBeNull()
        expect(shareParamsToAdd('?text=hello%20world')).toBeNull()
    })
})