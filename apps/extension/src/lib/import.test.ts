/**
 * 引导导入展平单测（2026-11-23 自主评审 R1–R7 回归锁）。
 *  R1 多级目录层级必须保留——旧实现按「path 是否为空」判虚拟根，逐层命中同一条件，
 *     所有书签 folderPath 恒为 []（目录结构全丢）；本文件第 1 例即该缺陷的回归断言。
 *  R2 只跳过第一层虚拟根，第 2 层同名目录（如「链接」）仍是用户目录
 *  R3 只导入 http(s)
 *  R4 标题 / 目录名 / 目录深度按服务端 schema 上限截断（否则一条超限让整批 100 条 400）
 *  R5 addedAt 透传（毫秒，兼容秒级脏数据）
 *  R6 Netscape 通道剥虚拟根（否则凭空建出「书签栏」目录）
 */
import { describe, expect, it } from 'vitest'
import { bookmarkIngestItem } from '@mf/shared'
import { flattenBookmarkTree, normalizeFolderPath, normalizeIngestItem, type BookmarkImportItem, type TreeNode } from './import'

const rootWith = (children: TreeNode[]): TreeNode[] => [{ id: '0', title: '', children }]

describe('flattenBookmarkTree（F1.1 通道1）', () => {
    it('R1：保留多级目录层级，虚拟根（书签栏/其他书签）不入路径', () => {
        const items = flattenBookmarkTree(
            rootWith([
                {
                    id: '1',
                    title: '书签栏',
                    children: [
                        {
                            id: '10',
                            title: '开发',
                            children: [
                                {
                                    id: '11',
                                    title: '前端',
                                    children: [{ id: '12', title: 'MDN', url: 'https://developer.mozilla.org/' }],
                                },
                            ],
                        },
                    ],
                },
                { id: '2', title: '其他书签', children: [{ id: '20', title: '根书签', url: 'https://example.org/' }] },
            ]),
        )

        expect(items.map(i => i.folderPath)).toEqual([['开发', '前端'], []])
        expect(items[0]?.title).toBe('MDN')
        expect(items[0]?.browserId).toBe('12')
        expect(items).toEqual([
            { url: 'https://developer.mozilla.org/', title: 'MDN', folderPath: ['开发', '前端'], browserId: '12', root: 'bar', browserFolderIds: ['10', '11'] },
            { url: 'https://example.org/', title: '根书签', folderPath: [], browserId: '20', root: 'other', browserFolderIds: [] },
        ])
    })

    it('R2：第一层虚拟根名跳过，第 2 层同名目录保留（D55 仅第一层判定）', () => {
        const items = flattenBookmarkTree(
            rootWith([
                {
                    id: '1',
                    title: '收藏夹栏',
                    children: [
                        {
                            id: '10',
                            title: '链接',
                            children: [{ id: '11', title: '站', url: 'https://a.test/' }],
                        },
                    ],
                },
            ]),
        )

        expect(items).toHaveLength(1)
        expect(items[0]?.folderPath).toEqual(['链接'])
        expect(items[0]?.root).toBe('bar')
        expect(items[0]?.browserFolderIds).toEqual(['10'])
    })

    it('R3：只导入 http(s)，chrome:// 与扩展页跳过', () => {
        const items = flattenBookmarkTree(
            rootWith([
                {
                    id: '1',
                    title: '书签栏',
                    children: [
                        { id: '10', title: '设置', url: 'chrome://settings/' },
                        { id: '11', title: '扩展', url: 'chrome-extension://abc/welcome.html' },
                        { id: '12', title: '站点', url: 'https://ok.test/' },
                        { id: '13', title: '明文', url: 'http://plain.test/' },
                    ],
                },
            ]),
        )

        expect(items.map(i => i.url)).toEqual(['https://ok.test/', 'http://plain.test/'])
    })

    it('R4：超长标题 / 目录名 / 目录深度按 schema 上限截断（不炸整批）', () => {
        const longTitle = '长'.repeat(600)
        const longFolder = '目'.repeat(300)
        let deep: TreeNode = { id: 'leaf', title: '叶子', url: 'https://deep.test/' }
        for (let i = 19; i >= 0; i--) deep = { id: `f${i}`, title: `层${i}`, children: [deep] }

        const items = flattenBookmarkTree(
            rootWith([
                { id: '1', title: '书签栏', children: [{ id: '10', title: longFolder, children: [deep] }] },
                { id: '2', title: '其他书签', children: [{ id: '20', title: longTitle, url: 'https://long.test/' }] },
            ]),
        )

        // 16 层上限：超长目录占第 1 层，其后还能再带 15 层（层0…层14）
        expect(items[0]?.folderPath).toHaveLength(16)
        expect(items[0]?.folderPath[0]).toHaveLength(256)
        expect(items[0]?.folderPath[15]).toBe('层14')
        expect(items[0]?.browserFolderIds).toEqual(['10', ...Array.from({ length: 15 }, (_, i) => `f${i}`)])
        expect(items[0]?.root).toBe('bar')
        expect(items[1]?.title).toHaveLength(200)
    })

    it('R5：dateAdded 透传为 ISO（毫秒，兼容秒级）', () => {
        const ms = Date.UTC(2023, 6, 22, 4, 26, 40)
        const items = flattenBookmarkTree(
            rootWith([
                {
                    id: '1',
                    title: '书签栏',
                    children: [
                        { id: '10', title: '毫秒', url: 'https://ms.test/', dateAdded: ms },
                        { id: '11', title: '秒', url: 'https://s.test/', dateAdded: Math.floor(ms / 1000) },
                        { id: '12', title: '脏值', url: 'https://bad.test/', dateAdded: Number.NaN },
                    ],
                },
            ]),
        )

        expect(items[0]?.addedAt).toBe(new Date(ms).toISOString())
        expect(items[1]?.addedAt).toBe(new Date(ms).toISOString())
        expect(items[2]?.addedAt).toBeUndefined()
    })

    it('无标题书签以 URL 兜底（schema 要求 title 非空）', () => {
        const items = flattenBookmarkTree(
            rootWith([
                { id: '1', title: '书签栏', children: [{ id: '10', title: '  ', url: 'https://untitled.test/' }] },
            ]),
        )
        expect(items[0]?.title).toBe('https://untitled.test/')
    })
})

describe('normalizeFolderPath（Netscape 通道 R6）', () => {
    it('剥掉开头的虚拟根，其余层级保留', () => {
        expect(normalizeFolderPath(['书签栏', '开发'])).toEqual(['开发'])
        expect(normalizeFolderPath(['Bookmarks Bar'])).toEqual([])
        expect(normalizeFolderPath(['收藏夹栏', '工具', '书签栏'])).toEqual(['工具', '书签栏'])
    })

    it('空名与超长名归一', () => {
        expect(normalizeFolderPath(['开发', '   '])).toEqual(['开发'])
        expect(normalizeFolderPath(['目'.repeat(300)])[0]).toHaveLength(256)
    })
})

describe('normalizeIngestItem', () => {
    it('可选字段缺省时不写入空值（避免 schema 边界歧义）', () => {
        const item = normalizeIngestItem({ url: 'https://a.test/', title: 'A', folderPath: [] })
        expect(item).toEqual({ url: 'https://a.test/', title: 'A', folderPath: [] })
    })
})

describe('flattenBookmarkTree 导入范围（D145）', () => {
    const tree = (): TreeNode[] =>
        rootWith([
            {
                id: '1',
                title: '书签栏',
                children: [
                    { id: '11', title: '开发', children: [{ id: '12', title: 'MDN', url: 'https://developer.mozilla.org/' }] },
                ],
            },
            { id: '2', title: '其他书签', children: [{ id: '20', title: '其他页', url: 'https://other.example/' }] },
            { id: '3', title: '移动书签', children: [{ id: '30', title: '手机页', url: 'https://mobile.example/' }] },
        ])

    it('scope=all 保留全部三棵标准根', () => {
        const items = flattenBookmarkTree(tree(), 'all')
        expect(items.map(i => i.url)).toHaveLength(3)
        expect(items).toEqual([
            { url: 'https://developer.mozilla.org/', title: 'MDN', folderPath: ['开发'], browserId: '12', root: 'bar', browserFolderIds: ['11'] },
            { url: 'https://other.example/', title: '其他页', folderPath: [], browserId: '20', root: 'other', browserFolderIds: [] },
            { url: 'https://mobile.example/', title: '手机页', folderPath: [], browserId: '30', root: 'other', browserFolderIds: [] },
        ])
    })

    it('scope=bar 只收书签栏（含其多级子目录），路径仍剥虚拟根', () => {
        const items = flattenBookmarkTree(tree(), 'bar')
        expect(items).toHaveLength(1)
        expect(items[0]!.url).toBe('https://developer.mozilla.org/')
        expect(items[0]!.folderPath).toEqual(['开发'])
        expect(items[0]!.root).toBe('bar')
        expect(items[0]!.browserFolderIds).toEqual(['11'])
    })

    it('scope=other 收其他 + 移动书签（id 2/3 均归 other）', () => {
        const items = flattenBookmarkTree(tree(), 'other')
        const urls = items.map(i => i.url).sort()
        expect(urls).toEqual(['https://mobile.example/', 'https://other.example/'])
        expect(items.map(i => ({ root: i.root, folderPath: i.folderPath, browserFolderIds: i.browserFolderIds }))).toEqual([
            { root: 'other', folderPath: [], browserFolderIds: [] },
            { root: 'other', folderPath: [], browserFolderIds: [] },
        ])
    })

    it('无 id 时按标题归类（英文浏览器本地化变体）', () => {
        const items = flattenBookmarkTree(
            rootWith([
                { id: 'r1', title: 'Bookmarks Bar', children: [{ id: 'a', title: 'x', url: 'https://bar-x.example/' }] },
                { id: 'r2', title: 'Other favorites', children: [{ id: 'b', title: 'y', url: 'https://other-y.example/' }] },
            ]),
            'bar',
        )
        expect(items.map(i => i.url)).toEqual(['https://bar-x.example/'])
        expect(items[0]!.root).toBe('bar')
        expect(items[0]!.browserFolderIds).toEqual([])
    })
})

/** D152：目录来源是根归属 + 真实逐级 ID，目录名称相同不代表同一目录。 */
describe('D152 浏览器导入目录来源', () => {
    it('默认保留跨根与同名兄弟的不同 ID 链，标准容器按 ID 分类且不入路径/身份', () => {
        const branch = (parentId: string, childId: string, bookmarkId: string): TreeNode => ({
            id: parentId, title: '开发', children: [{
                id: childId, title: '前端', children: [{ id: bookmarkId, title: '站', url: `https://same.test/${bookmarkId}` }],
            }],
        })
        const tree = rootWith([
            { id: '1', title: '本地化工具栏', children: [branch('10', '11', '12'), branch('20', '21', '22')] },
            { id: '2', title: '书签栏', children: [branch('30', '31', '32')] },
            { id: '3', title: '移动收藏夹', children: [branch('40', '41', '42')] },
        ])
        const saved = structuredClone(tree)
        const expected: BookmarkImportItem[] = [
            { url: 'https://same.test/12', title: '站', folderPath: ['开发', '前端'], browserId: '12', root: 'bar', browserFolderIds: ['10', '11'] },
            { url: 'https://same.test/22', title: '站', folderPath: ['开发', '前端'], browserId: '22', root: 'bar', browserFolderIds: ['20', '21'] },
            { url: 'https://same.test/32', title: '站', folderPath: ['开发', '前端'], browserId: '32', root: 'other', browserFolderIds: ['30', '31'] },
            { url: 'https://same.test/42', title: '站', folderPath: ['开发', '前端'], browserId: '42', root: 'other', browserFolderIds: ['40', '41'] },
        ]
        expect(flattenBookmarkTree(tree)).toEqual(expected)
        expect(flattenBookmarkTree(tree, 'bar')).toEqual(expected.slice(0, 2))
        expect(flattenBookmarkTree(tree, 'other')).toEqual(expected.slice(2))
        expect(tree).toEqual(saved)
    })

    it('树上 trim/空名穿透与 MAX16 截断同步作用于 ID 链，保留节点父子对应', () => {
        const names = ['  开发  ', '   ', '  ' + '目'.repeat(300) + '  ', ...Array.from({ length: 18 }, (_, i) => `层${i}`)]
        let node: TreeNode = { id: 'leaf', title: '叶子', url: 'https://aligned.test/' }
        for (let i = names.length - 1; i >= 0; i--) node = { id: `folder-${i}`, title: names[i], children: [node] }
        const tree = rootWith([{ id: '1', title: '收藏夹栏', children: [node] }])
        const saved = structuredClone(tree)
        const items = flattenBookmarkTree(tree)
        expect(items).toEqual([{
            url: 'https://aligned.test/', title: '叶子', browserId: 'leaf', root: 'bar',
            folderPath: ['开发', '目'.repeat(256), ...Array.from({ length: 14 }, (_, i) => `层${i}`)],
            browserFolderIds: ['folder-0', 'folder-2', ...Array.from({ length: 14 }, (_, i) => `folder-${i + 3}`)],
        }])
        expect(tree).toEqual(saved)
    })

    it('fixture 缺任一级真实目录 ID 时不伪造或错配，无 ID 容器仍按标题识根', () => {
        const tree = rootWith([{
            title: '收藏夹栏', children: [
                { title: '缺父ID', children: [{ id: '11', title: '子目录', children: [{ id: '12', title: 'A', url: 'https://missing.test/a' }] }] },
                { id: '20', title: '缺子ID', children: [{ title: '子目录', children: [{ id: '22', title: 'B', url: 'https://missing.test/b' }] }] },
                { id: '30', title: '完整', children: [{ id: '31', title: 'C', url: 'https://complete.test/' }] },
            ],
        }])
        expect(flattenBookmarkTree(tree)).toEqual([
            { url: 'https://missing.test/a', title: 'A', folderPath: ['缺父ID', '子目录'], browserId: '12', root: 'bar' },
            { url: 'https://missing.test/b', title: 'B', folderPath: ['缺子ID', '子目录'], browserId: '22', root: 'bar' },
            { url: 'https://complete.test/', title: 'C', folderPath: ['完整'], browserId: '31', root: 'bar', browserFolderIds: ['30'] },
        ])
    })

    it('无法识别的第一层仅 all 收录，不按目录名称猜根归属', () => {
        const tree = rootWith([{ id: '10', title: '用户目录', children: [{ id: '11', title: '站', url: 'https://unknown-root.test/' }] }])
        expect(flattenBookmarkTree(tree)).toEqual([{
            url: 'https://unknown-root.test/', title: '站', folderPath: ['用户目录'], browserId: '11',
        }])
        expect(flattenBookmarkTree(tree, 'bar')).toEqual([])
        expect(flattenBookmarkTree(tree, 'other')).toEqual([])
    })

    it('未知根直接输入的 flatten 产物须过 shared schema，保持 legacy 路径且不造根/身份链', () => {
        const tree: TreeNode[] = [{ id: 'folder-x', title: 'Work', children: [{ id: 'leaf-x', title: 'x', url: 'https://x.test' }] }]
        const saved = structuredClone(tree)
        const items = flattenBookmarkTree(tree)
        expect(items.map(item => bookmarkIngestItem.safeParse(item).success)).toEqual([true])
        expect(items).toEqual([{ url: 'https://x.test', title: 'x', folderPath: ['Work'], browserId: 'leaf-x' }])
        expect(items.map(normalizeIngestItem)).toEqual(items)
        expect(tree).toEqual(saved)
    })

    it('未知根裸链接也不输出无 root 的空身份链，flatten 产物须过 shared schema', () => {
        const items = flattenBookmarkTree([{ id: 'leaf-x', title: 'x', url: 'https://x.test' }])
        expect(items.map(item => bookmarkIngestItem.safeParse(item).success)).toEqual([true])
        expect(items).toEqual([{ url: 'https://x.test', title: 'x', folderPath: [], browserId: 'leaf-x' }])
    })

    it('id0 非空 wrapper 按 ID 剥除，三档来源识根优先 ID 且 flatten 产物须过 shared schema', () => {
        const tree: TreeNode[] = [{ id: '0', title: '其他收藏夹', children: [
            { id: '1', title: '本地化工具栏', children: [{ id: 'folder-bar', title: 'Work', children: [{ id: 'leaf-bar', title: 'b', url: 'https://bar.test' }] }] },
            { id: '2', title: '书签栏', children: [{ id: 'folder-other', title: 'Work', children: [{ id: 'leaf-other', title: 'o', url: 'https://other.test' }] }] },
            { id: '3', title: '移动书签', children: [{ id: 'leaf-mobile', title: 'm', url: 'https://mobile.test' }] },
        ] }]
        const saved = structuredClone(tree)
        const expected: BookmarkImportItem[] = [
            { url: 'https://bar.test', title: 'b', folderPath: ['Work'], browserId: 'leaf-bar', root: 'bar', browserFolderIds: ['folder-bar'] },
            { url: 'https://other.test', title: 'o', folderPath: ['Work'], browserId: 'leaf-other', root: 'other', browserFolderIds: ['folder-other'] },
            { url: 'https://mobile.test', title: 'm', folderPath: [], browserId: 'leaf-mobile', root: 'other', browserFolderIds: [] },
        ]
        expect(flattenBookmarkTree(tree)).toEqual(expected)
        for (const scope of ['all', 'bar', 'other'] as const) {
            const items = flattenBookmarkTree(tree, scope)
            expect(items).toEqual(scope === 'all' ? expected : expected.filter(item => item.root === scope))
            expect(items.map(item => bookmarkIngestItem.safeParse(item).success)).toEqual(items.map(() => true))
        }
        expect(tree).toEqual(saved)
    })

    it('normalize 两次保留元数据、原标题/时间/节点身份，归一过程不修改输入', () => {
        const item: BookmarkImportItem = {
            url: 'https://metadata.test/', title: '  标题  ', folderPath: ['  开发  ', '前端'],
            root: 'other', browserFolderIds: ['10', '11'], browserId: '12', addedAt: '2023-07-22T04:26:40.000Z',
        }
        const saved = structuredClone(item)
        const normalized = normalizeIngestItem(item)
        expect(normalized).toEqual({ ...item, title: '标题', folderPath: ['开发', '前端'] })
        expect(normalizeIngestItem(normalized)).toEqual(normalized)
        expect(item).toEqual(saved)
        expect(normalized.folderPath).not.toBe(item.folderPath)
        expect(normalized.browserFolderIds).not.toBe(item.browserFolderIds)
    })

    it('显式路径先按原上限截断再剔空名，目录 ID 必须取同一批索引且二次归一不丢', () => {
        const path = ['  开发  ', '   ', '  ' + '目'.repeat(300), ...Array.from({ length: 18 }, (_, i) => `层${i}`)]
        const ids = path.map((_, i) => `folder-${i}`)
        const normalized = normalizeIngestItem({ url: 'https://clamp.test/', title: '站', folderPath: path, root: 'bar', browserFolderIds: ids })
        expect(normalized).toEqual({
            url: 'https://clamp.test/', title: '站', root: 'bar',
            folderPath: ['开发', '目'.repeat(256), ...Array.from({ length: 13 }, (_, i) => `层${i}`)],
            browserFolderIds: ['folder-0', 'folder-2', ...Array.from({ length: 13 }, (_, i) => `folder-${i + 3}`)],
        })
        expect(normalizeIngestItem(normalized)).toEqual(normalized)
        expect(path).toHaveLength(21)
        expect(ids).toHaveLength(21)
    })

    it('HTML/legacy 条目没有元数据时不补假 root 或目录 ID', () => {
        const item = normalizeIngestItem({ url: 'https://legacy.test/', title: '  旧条目  ', folderPath: normalizeFolderPath(['书签栏', '开发']), addedAt: '2023-07-22T04:26:40.000Z' })
        expect(item).toEqual({ url: 'https://legacy.test/', title: '旧条目', folderPath: ['开发'], addedAt: '2023-07-22T04:26:40.000Z' })
        expect(normalizeIngestItem(item)).toEqual(item)
    })

    it.each([
        { label: 'root 枚举无效', root: 'mobile' },
        { label: 'ID 链缺级', browserFolderIds: [] },
        { label: 'ID 链多级', browserFolderIds: ['10', '11'] },
        { label: 'ID 链不是数组', browserFolderIds: '10' },
        { label: '目录 ID 为空', browserFolderIds: [''] },
        { label: '目录 ID 只有空白', browserFolderIds: ['  '] },
        { label: '目录 ID 不是字符串', browserFolderIds: [10] },
        ...['0', '1', '2', '3'].map(id => ({ label: `平台容器 ${id} 不是真实目录`, browserFolderIds: [id] })),
        { label: '目录 ID 超 schema 上限', browserFolderIds: ['x'.repeat(65)] },
    ])('显式来源无效不能静默丢弃：$label', ({ label: _label, ...metadata }) => {
        const item = { url: 'https://invalid-metadata.test/', title: '站', folderPath: ['开发'], ...metadata } as BookmarkImportItem
        expect(() => normalizeIngestItem(item)).toThrow('请重新读取浏览器书签后重试')
    })

    it('ID 链校验在截断前完成，超深或空名不能掩盖给定链不匹配', () => {
        expect(() => normalizeIngestItem({
            url: 'https://mismatch.test/', title: '站', folderPath: Array.from({ length: 17 }, () => '目录'), browserFolderIds: Array.from({ length: 16 }, (_, i) => `folder-${i}`),
        })).toThrow('请重新读取浏览器书签后重试')
        expect(() => normalizeIngestItem({
            url: 'https://mismatch.test/', title: '站', folderPath: ['开发', ' '], browserFolderIds: ['10'],
        })).toThrow('请重新读取浏览器书签后重试')
    })
})
