/**
 * D169：导航站外观配置的单一口径——缺省补齐 / 脏判定 / 非默认计数 / 目录集合比较。
 * 预填、「已保存」置灰、请求体三处共用这些纯函数，缺省只在这里写一遍。
 */
import { describe, expect, it } from 'vitest'
import {
    countNonDefault,
    defaultNavConfig,
    navConfigDiffers,
    normalizeNavConfig,
    sameFolderIds,
} from './nav-config'

describe('normalizeNavConfig：缺键补缺省', () => {
    it('空配置 → 全缺省（与服务端渲染缺省同口径：布尔默认开，semanticSearch 默认关）', () => {
        expect(normalizeNavConfig(undefined)).toEqual(defaultNavConfig())
        expect(normalizeNavConfig(null)).toEqual(defaultNavConfig())
        expect(normalizeNavConfig({})).toEqual(defaultNavConfig())
        expect(normalizeNavConfig({}).semanticSearch).toBe(false)
        expect(normalizeNavConfig({}).showSummary).toBe(true)
    })

    it('已存值原样保留，缺键才补', () => {
        const cfg = normalizeNavConfig({ themeColor: '#059669', showSummary: false, itemSort: 'click' })
        expect(cfg.themeColor).toBe('#059669')
        expect(cfg.showSummary).toBe(false)
        expect(cfg.itemSort).toBe('click')
        expect(cfg.themeMode).toBe('system')
        expect(cfg.customCards).toEqual([])
    })

    it('每次返回新对象（作 state 初值不共享引用）', () => {
        expect(defaultNavConfig()).not.toBe(defaultNavConfig())
        expect(defaultNavConfig().customCards).not.toBe(defaultNavConfig().customCards)
    })
})

describe('navConfigDiffers：脏判定', () => {
    it('相同 → 无差异；任一键不同 → 有差异', () => {
        const a = defaultNavConfig()
        expect(navConfigDiffers(a, defaultNavConfig())).toBe(false)
        expect(navConfigDiffers({ ...a, themeMode: 'dark' }, a)).toBe(true)
        expect(navConfigDiffers({ ...a, semanticSearch: true }, a)).toBe(true)
    })

    it('自定义卡片按内容比较（增删与顺序都算差异）', () => {
        const base = defaultNavConfig()
        const one = { ...base, customCards: [{ title: 'A', url: 'https://a.example' }] }
        expect(navConfigDiffers(one, base)).toBe(true)
        const two = { ...one, customCards: [...one.customCards, { title: 'B', url: 'https://b.example' }] }
        const swapped = { ...two, customCards: [...two.customCards].reverse() }
        expect(navConfigDiffers(swapped, two)).toBe(true)
        expect(navConfigDiffers(one, { ...one, customCards: [...one.customCards] })).toBe(false)
    })
})

describe('countNonDefault：高级区非默认项数', () => {
    it('缺省 0；基础区（主题色 / 明暗）不计入；高级区每键计 1，卡片有内容计 1', () => {
        const base = defaultNavConfig()
        expect(countNonDefault(base)).toBe(0)
        expect(countNonDefault({ ...base, themeColor: '#059669', themeMode: 'dark' })).toBe(0)
        expect(countNonDefault({ ...base, groupSort: 'click', semanticSearch: true })).toBe(2)
        expect(countNonDefault({ ...base, customCards: [{ title: 'A', url: 'https://a.example' }] })).toBe(1)
    })
})

describe('sameFolderIds：目录集合比较（顺序无关）', () => {
    it('顺序无关；数量或成员不同即不等', () => {
        expect(sameFolderIds(new Set(['b', 'a']), ['a', 'b'])).toBe(true)
        expect(sameFolderIds(new Set(['a']), ['a', 'b'])).toBe(false)
        expect(sameFolderIds(new Set(['a', 'c']), ['a', 'b'])).toBe(false)
        expect(sameFolderIds(new Set(), [])).toBe(true)
    })
})
