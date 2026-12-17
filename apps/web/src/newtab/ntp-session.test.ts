import { describe, expect, it } from 'vitest'
import { canActivateBoundResult, Generation } from './ntp-session'

describe('ntp-session（返工 F1/F2）', () => {
    it('改词后旧世代 hits 不可激活', () => {
        const g = new Generation()
        const token = g.next()
        expect(
            canActivateBoundResult({
                engine: 'bookmarks',
                query: 'Old',
                boundQuery: 'Old',
                generation: g,
                token,
            }),
        ).toBe(true)
        // 用户改成 New：当帧 invalidate + 清 bound
        g.invalidate()
        expect(
            canActivateBoundResult({
                engine: 'bookmarks',
                query: 'New',
                boundQuery: 'Old',
                generation: g,
                token,
            }),
        ).toBe(false)
        expect(
            canActivateBoundResult({
                engine: 'bookmarks',
                query: 'New',
                boundQuery: null,
                generation: g,
                token: g.current,
            }),
        ).toBe(false)
    })

    it('常用区世代：旧 top 响应票作废后不可写', () => {
        const top = new Generation()
        const t1 = top.next()
        top.invalidate() // 切账号
        const t2 = top.next()
        expect(top.isCurrent(t1)).toBe(false)
        expect(top.isCurrent(t2)).toBe(true)
    })
})
