/**
 * D169：导航站外观配置的单一口径——缺省补齐 / 脏判定 / 非默认计数。
 * D170：公开范围——已存范围回填 / 范围比较 / 请求体与防抖键。
 * 预填、「已保存」置灰、请求体三处共用这些纯函数，缺省只在这里写一遍。
 */
import { describe, expect, it } from 'vitest'
import {
    countNonDefault,
    defaultNavConfig,
    defaultNavScope,
    navConfigDiffers,
    normalizeNavConfig,
    sameScope,
    scopeBody,
    scopeKey,
    scopeOf,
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

describe('sameScope：公开范围比较（顺序无关）', () => {
    it('模式相同且当前模式在用的集合相同才相等；模式不同或成员不同即不等', () => {
        expect(
            sameScope(
                { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set(['b', 'a']) },
                { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set(['a', 'b']) },
            ),
        ).toBe(true)
        expect(
            sameScope(
                { mode: 'custom', folderIds: new Set(['a']), excludeFolderIds: new Set() },
                { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set(['a']) },
            ),
        ).toBe(false)
        expect(
            sameScope(
                { mode: 'custom', folderIds: new Set(['a']), excludeFolderIds: new Set() },
                { mode: 'custom', folderIds: new Set(['a', 'c']), excludeFolderIds: new Set() },
            ),
        ).toBe(false)
    })

    it('只比当前模式在用的那份集合——切换模式时保留的另一份不参与（否则保存后恒显示「保存」）', () => {
        // 表单：从指定目录切到全部目录，原目录集合还留着；服务端快照：全部目录、无排除
        expect(
            sameScope(
                { mode: 'all', folderIds: new Set(['a', 'b']), excludeFolderIds: new Set() },
                { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set() },
            ),
        ).toBe(true)
        expect(
            sameScope(
                { mode: 'custom', folderIds: new Set(['a']), excludeFolderIds: new Set(['x']) },
                { mode: 'custom', folderIds: new Set(['a']), excludeFolderIds: new Set() },
            ),
        ).toBe(true)
    })
})

describe('D170 scopeOf：站点已存范围 → 表单值', () => {
    it('全部目录：带回排除目录，不带回集合', () => {
        expect(scopeOf({ mode: 'all', folderIds: ['legacy'], excludeFolderIds: ['x'] })).toEqual({
            mode: 'all',
            folderIds: new Set(),
            excludeFolderIds: new Set(['x']),
        })
    })

    it('指定目录且有选择：存量站点的原范围原样保留（不带回排除目录）', () => {
        expect(scopeOf({ folderIds: ['a', 'b'], excludeFolderIds: ['x'] })).toEqual({
            mode: 'custom',
            folderIds: new Set(['a', 'b']),
            excludeFolderIds: new Set(),
        })
        // 只有逐条书签、没有目录的站点也算「定过范围」
        expect(scopeOf({ bookmarkIds: ['bm1'] }).mode).toBe('custom')
    })

    it('没有站点 / 指定目录但一个都没选 → 按全部目录呈现（默认公开）', () => {
        expect(scopeOf(undefined)).toEqual(defaultNavScope())
        expect(scopeOf({})).toEqual(defaultNavScope())
        expect(scopeOf({ mode: 'custom', folderIds: [], bookmarkIds: [] })).toEqual(defaultNavScope())
    })
})

describe('D170 scopeBody / scopeKey：请求体与防抖键', () => {
    it('请求体只带当前模式那一份集合——预览与发布共用', () => {
        expect(scopeBody({ mode: 'all', folderIds: new Set(['a']), excludeFolderIds: new Set(['x']) })).toEqual({
            scopeMode: 'all',
            excludeFolderIds: ['x'],
        })
        expect(scopeBody({ mode: 'custom', folderIds: new Set(['a']), excludeFolderIds: new Set(['x']) })).toEqual({
            scopeMode: 'custom',
            folderIds: ['a'],
        })
    })

    it('键与集合顺序无关，范围变了键才变', () => {
        const a = scopeKey({ mode: 'custom', folderIds: new Set(['b', 'a']), excludeFolderIds: new Set() })
        const b = scopeKey({ mode: 'custom', folderIds: new Set(['a', 'b']), excludeFolderIds: new Set() })
        const c = scopeKey({ mode: 'all', folderIds: new Set(), excludeFolderIds: new Set(['a', 'b']) })
        expect(a).toBe(b)
        expect(a).not.toBe(c)
    })
})
