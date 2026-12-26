import { describe, expect, it } from 'vitest'
import { canonicalServiceOrigin, sameServiceOrigin, tokenForServiceOrigin } from '../domains/browser-link'

describe('本机回环服务地址', () => {
    it('localhost 与 IPv6 回环都归一到 127.0.0.1，并保留端口', () => {
        expect(canonicalServiceOrigin('http://localhost:3000')).toBe('http://127.0.0.1:3000')
        expect(canonicalServiceOrigin('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000')
        expect(canonicalServiceOrigin('http://[::1]:3000')).toBe('http://127.0.0.1:3000')
        expect(canonicalServiceOrigin('https://nas.example:9443')).toBe('https://nas.example:9443')
    })

    it('同一回环服务的两种写法视为同一源', () => {
        expect(sameServiceOrigin('http://localhost:3000', 'http://127.0.0.1:3000')).toBe(true)
        expect(sameServiceOrigin('http://localhost:3000', 'http://localhost:3007')).toBe(false)
        expect(sameServiceOrigin('https://a.example', 'https://b.example')).toBe(false)
    })

    it('按回环别名取出已保存令牌', () => {
        const tokens = { 'http://localhost:3000': 'loopback-token' }
        expect(tokenForServiceOrigin(tokens, 'http://127.0.0.1:3000')).toBe('loopback-token')
        expect(tokenForServiceOrigin(tokens, 'http://localhost:3007')).toBe('')
    })
})
