import { describe, expect, it } from 'vitest'
import { escapeLikeLiteral, likeContainsPattern } from '../domains/content/search-like'

describe('likeContainsPattern（D175）', () => {
    it('空白与空串不产生全库模式', () => {
        expect(likeContainsPattern('')).toBeNull()
        expect(likeContainsPattern('   ')).toBeNull()
        expect(likeContainsPattern('\t\n')).toBeNull()
    })

    it('把 % _ \\ 当字面量转义', () => {
        expect(escapeLikeLiteral('100%_off\\x')).toBe('100\\%\\_off\\\\x')
        expect(likeContainsPattern('%')).toBe('%\\%%')
        expect(likeContainsPattern('_')).toBe('%\\_%')
        expect(likeContainsPattern('a%b_c')).toBe('%a\\%b\\_c%')
    })

    it('保留中英文与空白内部字符', () => {
        expect(likeContainsPattern('从零构建')).toBe('%从零构建%')
        expect(likeContainsPattern(' hello world ')).toBe('%hello world%')
    })
})
