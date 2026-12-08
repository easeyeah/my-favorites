import { describe, expect, it } from 'vitest'
import { compareFolderNames, sortFoldersByName } from '../domains/organize/folder-order'

const names = (rows: ReadonlyArray<{ name: string }>) => rows.map(r => r.name)

describe('sortFoldersByName（D111 目录显示顺序）', () => {
    it('编号按数值顺次：B10 排在 B09 之后，不再夹在 B01 与 B02 之间', () => {
        // 真实库的建目录先后（首次导入时各路径被遇到的顺序）——旧实现照搬这个顺序
        const created = ['B01 前端', 'B10 工具', 'B02 后端', 'B03 数据库', 'B09 安全'].map(name => ({ name }))
        expect(names(sortFoldersByName(created))).toEqual([
            'B01 前端',
            'B02 后端',
            'B03 数据库',
            'B09 安全',
            'B10 工具',
        ])
    })

    it('不补零的编号、中文序号同样按数值', () => {
        const latin = ['V10', 'V2', 'V1'].map(name => ({ name }))
        const han = ['第10章', '第2章', '第1章'].map(name => ({ name }))
        expect(names(sortFoldersByName(latin))).toEqual(['V1', 'V2', 'V10'])
        expect(names(sortFoldersByName(han))).toEqual(['第1章', '第2章', '第10章'])
    })

    it('汉字按拼音', () => {
        const rows = ['前端', '开发', '后端', '设计', '生活'].map(name => ({ name }))
        expect(names(sortFoldersByName(rows))).toEqual(['后端', '开发', '前端', '设计', '生活'])
    })

    it('拉丁字母不区分大小写；名称分不出先后时保持入参顺序（同名目录先建的在前）', () => {
        expect(compareFolderNames({ name: 'GitHub' }, { name: 'github' })).toBe(0)
        expect(names(sortFoldersByName([{ name: 'vue' }, { name: 'React' }]))).toEqual(['React', 'vue'])

        // 入参即 SQL ORDER BY sort 的结果（建目录时间片升序）
        const rows = [
            { id: 'first', name: '工具', sort: 10 },
            { id: 'dup', name: '其他', sort: 11 },
            { id: 'later', name: '工具', sort: 20 },
        ]
        const sorted = sortFoldersByName(rows)
        expect(sorted.map(r => r.id)).toEqual(['first', 'later', 'dup'])
        // 返回副本，不改入参
        expect(rows.map(r => r.id)).toEqual(['first', 'dup', 'later'])
        expect(sorted).not.toBe(rows)
    })
})
