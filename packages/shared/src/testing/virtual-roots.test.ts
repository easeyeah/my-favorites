import { describe, expect, it } from 'vitest'
import {
    VIRTUAL_BOOKMARK_ROOT_TITLES,
    classifyBookmarkRoot,
    filterItemsByRootScope,
    isBrowserPermanentFolderId,
    isVirtualBookmarkRootTitle,
    isVirtualLibraryFolderName,
    normalizeFolderPath,
    stripVirtualRootPrefix,
} from '../index'

describe('D55 书签树虚拟顶层（浏览器平台差异回归锁）', () => {
    it('Chrome/Edge 中英文第一层虚拟名全部识别', () => {
        for (const t of [
            '书签栏',
            '收藏夹栏',
            '收藏夹',
            '链接',
            '其他书签',
            '其他收藏夹',
            'Bookmarks Bar',
            'Bookmarks bar', // Chrome 英文小写 b
            'Favorites Bar',
            'Favorites bar', // Edge 英文实测大小写
            'Favorites',
            'Links',
            'Other bookmarks',
            'Other favorites',
            '移动收藏夹',
            '移动书签',
            '手机书签',
            'Mobile Bookmarks',
            'Mobile bookmarks',
            'Mobile favorites',
            '书签工具栏',
            '',
        ]) {
            expect(isVirtualBookmarkRootTitle(t, 0)).toBe(true)
        }
    })

    it('标准根 id 优先于标题：classifyBookmarkRoot 不依赖大小写', () => {
        expect(classifyBookmarkRoot({ id: '1', title: 'Favorites bar' })).toBe('bar')
        expect(classifyBookmarkRoot({ title: 'Favorites bar' })).toBe('bar')
        expect(classifyBookmarkRoot({ title: 'bookmarks bar' })).toBe('bar')
    })

    it('仅第一层按标题判定：真实层级允许同名文件夹（「开发」「未整理」等是合法业务目录）', () => {
        expect(isVirtualBookmarkRootTitle('收藏夹栏', 1)).toBe(false)
        expect(isVirtualBookmarkRootTitle('未整理', 0)).toBe(false) // 「未整理」不是任何浏览器的虚拟根标题
        expect(isVirtualBookmarkRootTitle('开发', 0)).toBe(false)
    })

    it('集合封闭：不得把业务目录名混入虚拟名', () => {
        for (const biz of ['开发', '未整理', '私人收藏', '前端']) {
            expect(VIRTUAL_BOOKMARK_ROOT_TITLES.has(biz)).toBe(false)
        }
    })
})

describe('normalizeFolderPath（D116：Netscape 文件通道剥虚拟根，与树通道同一语义）', () => {
    it('剥掉开头连续的虚拟根：收藏夹栏/书签栏链式剥净', () => {
        expect(normalizeFolderPath(['收藏夹栏', '待阅读'])).toEqual(['待阅读'])
        expect(normalizeFolderPath(['移动收藏夹', '手机同步'])).toEqual(['手机同步'])
        expect(normalizeFolderPath(['Bookmarks Bar', '技术', '前端'])).toEqual(['技术', '前端'])
        expect(normalizeFolderPath(['收藏夹栏', '其他书签', '开发'])).toEqual(['开发']) // 连续虚拟根链
        expect(normalizeFolderPath(['收藏夹栏'])).toEqual([])
    })

    it('第 2 层及以后的同名目录保留（与 isVirtualBookmarkRootTitle 仅第一层判定一致）', () => {
        expect(normalizeFolderPath(['收藏夹栏', '技术', '链接'])).toEqual(['技术', '链接'])
        expect(normalizeFolderPath(['链接', '开发'])).toEqual(['开发']) // 第一层「链接」是 Edge 虚拟名
    })

    it('schema 上限截断：深度 16、目录名 256（与扩展通道 clampPath 同口径）', () => {
        const deep = Array.from({ length: 20 }, (_, i) => `L${i}`)
        expect(normalizeFolderPath(deep)).toHaveLength(16)
        expect(normalizeFolderPath(['x'.repeat(300)])[0]).toHaveLength(256)
    })
})

describe('classifyBookmarkRoot / filterItemsByRootScope（D145 导入范围）', () => {
    it('标准根 id 优先归类；未知 id 落标题本地化变体', () => {
        expect(classifyBookmarkRoot({ id: '1' })).toBe('bar')
        expect(classifyBookmarkRoot({ id: '2' })).toBe('other')
        expect(classifyBookmarkRoot({ id: '3' })).toBe('other')
        expect(classifyBookmarkRoot({ id: '3', title: '移动收藏夹' })).toBe('other')
        expect(classifyBookmarkRoot({ title: '收藏夹栏' })).toBe('bar')
        expect(classifyBookmarkRoot({ title: 'Other bookmarks' })).toBe('other')
        expect(classifyBookmarkRoot({ title: '移动收藏夹' })).toBe('other')
        expect(classifyBookmarkRoot({ title: '我的项目' })).toBeNull() // 真实用户目录不归任何标准根
        expect(isBrowserPermanentFolderId('0')).toBe(true)
        expect(isBrowserPermanentFolderId('3')).toBe(true)
        expect(isBrowserPermanentFolderId('12')).toBe(false)
        expect(isVirtualLibraryFolderName('移动收藏夹')).toBe(true)
        expect(isVirtualLibraryFolderName('开发')).toBe(false)
        expect(stripVirtualRootPrefix(['移动收藏夹', '开发'])).toEqual({ path: ['开发'], dropped: 1 })
    })

    it('filterItemsByRootScope：all 全保；收窄只留对应段；无容器裸链接只在 all 保留', () => {
        const items = [
            { folderPath: ['收藏夹栏', '开发'], url: 'a' },
            { folderPath: ['其他收藏夹', '囤积'], url: 'b' },
            { folderPath: [], url: 'c' },
        ]
        expect(filterItemsByRootScope(items, 'all')).toHaveLength(3)
        expect(filterItemsByRootScope(items, 'bar').map(i => i.url)).toEqual(['a'])
        expect(filterItemsByRootScope(items, 'other').map(i => i.url)).toEqual(['b'])
    })
})
