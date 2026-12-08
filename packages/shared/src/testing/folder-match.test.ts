import { describe, expect, it } from 'vitest'
import {
    matchCategoryFolderGlobally,
    matchFolderByCodePrefix,
    matchFolderExact,
    type CategoryFolderCandidate,
} from '../domains/organize/folder-match'

const f = (
    id: string,
    name: string,
    parent_id: string | null = null,
    is_system_inbox: number | null = 0,
): CategoryFolderCandidate & { id: string } => ({ id, name, parent_id, is_system_inbox })

const LIB = [
    f('a', 'A AI'),
    f('b', 'B 开发'),
    f('b1', 'B01 前端', 'b'),
    f('c', 'C 硬件'),
    f('c4', 'C04 开发板', 'c'),
    f('d', 'D 设计'),
    f('inbox', '📥 收纳盒', null, 1),
]

describe('matchFolderExact（① 精确名，全层级）', () => {
    it('命中精确名；系统收纳盒不可命中', () => {
        expect(matchFolderExact(LIB, 'B 开发')?.id).toBe('b')
        expect(matchFolderExact(LIB, 'B01 前端')?.id).toBe('b1')
        expect(matchFolderExact(LIB, '📥 收纳盒')).toBeUndefined()
        expect(matchFolderExact(LIB, '不存在的目录')).toBeUndefined()
    })
})

describe('matchFolderByCodePrefix（② 编号前缀归一化，唯一才命中）', () => {
    it('给定集合内剥前缀唯一匹配', () => {
        expect(matchFolderByCodePrefix(LIB, '开发')?.id).toBe('b')
        expect(matchFolderByCodePrefix(LIB, '设计')?.id).toBe('d')
        // 子树范围内解析：兄弟目录「C04 开发板」的剥前缀是「开发板」≠「开发」不误配
        const siblings = LIB.filter(x => x.parent_id === 'c')
        expect(matchFolderByCodePrefix(siblings, '开发')).toBeUndefined()
        expect(matchFolderByCodePrefix(siblings, '开发板')?.id).toBe('c4')
    })

    it('两个候选剥前缀后同名 → 歧义不猜', () => {
        const amb = [f('x', 'B 开发'), f('y', 'D 开发')]
        expect(matchFolderByCodePrefix(amb, '开发')).toBeUndefined()
    })

    it('语义字母组合不剥（AI 工具 ≠ 工具）', () => {
        const lib = [f('x', 'AI 工具')]
        expect(matchFolderByCodePrefix(lib, '工具')).toBeUndefined()
    })
})

describe('matchCategoryFolderGlobally（全库标准口径：精确 → 顶级前缀）', () => {
    it('精确优先；前缀层只在顶级找（子目录不参与全库前缀匹配）', () => {
        expect(matchCategoryFolderGlobally(LIB, 'B 开发')?.id).toBe('b')
        expect(matchCategoryFolderGlobally(LIB, '开发')?.id).toBe('b')
        // 「B01 前端」是子目录：全库前缀层只扫顶级，不命中
        expect(matchCategoryFolderGlobally(LIB, '前端')).toBeUndefined()
        expect(matchCategoryFolderGlobally(LIB, '购物')).toBeUndefined()
    })

    it('层级类目优先复用已有最深路径，未建子目录时停在已有祖先', () => {
        expect(matchCategoryFolderGlobally(LIB, 'AI/大模型API')?.id).toBe('a')
        expect(matchCategoryFolderGlobally(LIB, '开发/前端')?.id).toBe('b1')
    })

    it('编号目录语义冲突时不猜，父路径不存在时才复用唯一叶子名', () => {
        const ambiguous = [...LIB, f('a2', 'B AI')]
        expect(matchCategoryFolderGlobally(ambiguous, 'AI/大模型API')).toBeUndefined()
        expect(matchCategoryFolderGlobally(LIB, '不存在的父目录/前端')?.id).toBe('b1')
    })
})
