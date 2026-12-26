import { describe, expect, it } from 'vitest'
import { PRODUCT_LOCKUP, PRODUCT_NAME, PRODUCT_NAME_EN } from '../domains/brand'

describe('对外品牌', () => {
    it('使用已定名的藏舟 Favark', () => {
        expect(PRODUCT_NAME).toBe('藏舟')
        expect(PRODUCT_NAME_EN).toBe('Favark')
        expect(PRODUCT_LOCKUP).toBe('藏舟 Favark')
    })
})
