import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { FolderPickList, flattenFolderPickRows } from './folder-pick-list'
import type { FolderTreeNode } from '@/lib/api'

const tree = [
    { id: 'ai', name: 'AI', parent_id: null, is_system_inbox: 0, directCount: 0, totalCount: 2 },
    { id: 'ocr', name: 'OCR', parent_id: 'ai', is_system_inbox: 0, directCount: 1, totalCount: 1 },
    { id: 'read', name: '阅读', parent_id: null, is_system_inbox: 0, directCount: 0, totalCount: 0 },
] as FolderTreeNode[]

describe('FolderPickList（D234）', () => {
    it('按层级列出目录，搜索可匹配路径', () => {
        expect(flattenFolderPickRows(tree).map(r => r.path)).toEqual(['AI', 'AI / OCR', '阅读'])
        const onChange = vi.fn()
        render(<FolderPickList tree={tree} value="" onChange={onChange} />)
        expect(screen.getByRole('option', { name: 'AI / OCR' })).toBeInTheDocument()
        fireEvent.change(screen.getByLabelText('搜索目录'), { target: { value: 'ocr' } })
        expect(screen.getByRole('option', { name: 'AI / OCR' })).toBeInTheDocument()
        expect(screen.queryByRole('option', { name: '阅读' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('option', { name: 'AI / OCR' }))
        expect(onChange).toHaveBeenCalledWith('ocr')
    })
})
