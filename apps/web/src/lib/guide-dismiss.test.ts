import { afterEach, describe, expect, it } from 'vitest'
import { guideDismissKey, isGuideDismissed, setGuideDismissed } from './guide-dismiss'

describe('guide-dismiss 按账号隔离', () => {
    afterEach(() => {
        localStorage.clear()
    })

    it('甲关闭不影响乙；切回甲仍保持关闭', () => {
        expect(isGuideDismissed('alice')).toBe(false)
        expect(isGuideDismissed('bob')).toBe(false)
        setGuideDismissed('alice', true)
        expect(isGuideDismissed('alice')).toBe(true)
        expect(isGuideDismissed('bob')).toBe(false)
        expect(localStorage.getItem(guideDismissKey('alice'))).toBe('1')
        expect(localStorage.getItem(guideDismissKey('bob'))).toBeNull()
        setGuideDismissed('bob', true)
        expect(isGuideDismissed('alice')).toBe(true)
        expect(isGuideDismissed('bob')).toBe(true)
    })

    it('无 userId 时走兼容键，不污染账号键', () => {
        setGuideDismissed(undefined, true)
        expect(isGuideDismissed(undefined)).toBe(true)
        expect(isGuideDismissed('alice')).toBe(false)
    })
})
