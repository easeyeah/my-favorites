/**
 * D137③ 组件测试网首批：书签库工具栏与移动弹窗。
 * 锁住拆分前必须保持的行为：D74 批量条顶替 chips、D136 私密开关与移动文案、D59 收纳盒视图定制。
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { LibrarySearchToolbar } from './library-page-controls'
import { MoveButton } from './library-controls'
import type { FolderTreeNode } from '@/lib/api'

const baseProps = {
    q: '',
    onQueryChange: vi.fn(),
    onSearch: vi.fn(),
    checkedCount: 0,
    allPageChecked: false,
    statusFilter: 'all' as const,
    inboxView: false,
    inboxNode: undefined,
    processing: false,
    itemsCount: 10,
    onToggleAll: vi.fn(),
    onClearChecked: vi.fn(),
    onBatchMove: vi.fn(),
    onBatchArchive: vi.fn(),
    onBatchDelete: vi.fn(),
    onStatusChange: vi.fn(),
    onPurgeArchived: vi.fn(),
    onProcessInbox: vi.fn(),
    privateVisible: false,
    onTogglePrivate: vi.fn(),
}

describe('LibrarySearchToolbar（拆分回归网）', () => {
    it('默认态：状态 chips 在、批量条不在', () => {
        render(<LibrarySearchToolbar {...baseProps} />)
        expect(screen.getByRole('button', { name: '全部' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '失效' })).toBeInTheDocument()
        expect(screen.queryByText(/已选/)).not.toBeInTheDocument()
    })

    it('检测进行中：失效 chip 带转圈，切走后仍能看见', () => {
        render(<LibrarySearchToolbar {...baseProps} linkCheckActive />)
        const chip = screen.getByRole('button', { name: '失效' })
        expect(chip.querySelector('.animate-spin')).not.toBeNull()
        expect(screen.getByRole('tooltip', { hidden: true })).toHaveTextContent('正在检测失效链接')
    })

    it('D74：多选时批量条整组顶替状态 chips', () => {
        render(<LibrarySearchToolbar {...baseProps} checkedCount={3} />)
        expect(screen.getByText('已选 3 条')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '移动' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '全部' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '失效' })).not.toBeInTheDocument()
    })

    it('D136：私密开关 aria-pressed 随状态、点击回调', () => {
        const onTogglePrivate = vi.fn()
        const { rerender } = render(<LibrarySearchToolbar {...baseProps} onTogglePrivate={onTogglePrivate} />)
        const btn = screen.getByRole('button', { name: '显示私密书签' })
        expect(btn).toHaveAttribute('aria-pressed', 'false')
        fireEvent.click(btn)
        expect(onTogglePrivate).toHaveBeenCalledTimes(1)
        rerender(<LibrarySearchToolbar {...baseProps} privateVisible onTogglePrivate={onTogglePrivate} />)
        expect(screen.getByRole('button', { name: '隐藏私密书签' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('D59：收纳盒视图说明 + AI 归位顶替 chips', () => {
        const inboxNode = { id: 'inbox', name: '收纳盒', parent_id: null, is_system_inbox: 1 } as FolderTreeNode
        render(<LibrarySearchToolbar {...baseProps} inboxView inboxNode={inboxNode} />)
        expect(screen.getByText(/随手丢进来/)).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /AI 归位/ })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '全部' })).not.toBeInTheDocument()
    })

    it('搜索回车触发 onSearch', () => {
        const onSearch = vi.fn()
        render(<LibrarySearchToolbar {...baseProps} onSearch={onSearch} />)
        fireEvent.keyDown(screen.getByPlaceholderText('搜索书签…'), { key: 'Enter' })
        expect(onSearch).toHaveBeenCalledTimes(1)
    })
})

describe('MoveButton（D136 文案回归锁）', () => {
    const tree = [
        { id: 'f1', name: '甲', parent_id: null, is_system_inbox: 0 },
        { id: 'f2', name: '乙', parent_id: null, is_system_inbox: 0 },
    ] as FolderTreeNode[]

    it('单条移动弹窗如实说明不记整理版本', () => {
        render(<MoveButton tree={tree} current="f1" onMove={vi.fn()} />)
        fireEvent.click(screen.getByRole('button', { name: '移动' }))
        expect(screen.getByText(/单条移动是直接操作，不记整理版本/)).toBeInTheDocument()
        expect(screen.getByText(/批量移动可整批撤销/)).toBeInTheDocument()
        expect(screen.getByLabelText('搜索目录')).toBeInTheDocument()
        expect(screen.getAllByRole('button', { name: '移动' }).at(-1)).toBeDisabled()
        fireEvent.click(screen.getByRole('option', { name: '乙' }))
        expect(screen.getAllByRole('button', { name: '移动' }).at(-1)).not.toBeDisabled()
    })
})
