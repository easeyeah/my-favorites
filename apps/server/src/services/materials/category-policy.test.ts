import { expect, it } from 'vitest'
import { resolveMaterialCategory } from './category-policy'

it('单篇可复用已有二级，新二级须有三条资料共同支持', () => {
    const existing = new Set(['开发/前端'])
    expect(resolveMaterialCategory('开发/前端', existing)).toBe('开发/前端')
    expect(resolveMaterialCategory('开发/后端', existing)).toBe('开发')
    expect(resolveMaterialCategory('开发/后端', existing, 2)).toBe('开发')
    expect(resolveMaterialCategory('开发/后端', existing, 3)).toBe('开发/后端')
})
