import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import { LearningCard } from './learning-card'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock('@/lib/api', async importOriginal => ({
    ...await importOriginal<typeof import('@/lib/api')>(),
    apiCall: request,
}))

it('只在弹窗打开时加载记录，删除末页唯一一条后回到上一页', async () => {
    let records = Array.from({ length: 11 }, (_, index) => ({
        id: String(index + 1),
        title: `示例书签 ${index + 1}`,
        from_name: '工具',
        to_name: '设计',
        kind: 'move',
        created_at: '2026-12-24T08:00:00.000Z',
    }))
    request.mockImplementation(async (_cfg, path: string, options?: RequestInit) => {
        if (path === '/learning/status') return { enabled: true, sampleCount: records.length, modelSampleCount: 0 }
        if (path === '/learning/candidates') return { items: [] }
        if (path.startsWith('/learning/signals?')) {
            const query = new URLSearchParams(path.split('?')[1])
            const offset = Number(query.get('offset'))
            return { total: records.length, items: records.slice(offset, offset + Number(query.get('limit'))) }
        }
        if (options?.method === 'DELETE' && path === '/learning/signals/11') {
            records = records.filter(record => record.id !== '11')
            return { ok: true }
        }
        throw new Error(`Unexpected request ${path}`)
    })

    render(
        <ShellContext.Provider value={{
            cfg: { serverUrl: 'http://localhost:3000', token: 'mock-token' },
            setCfg: () => {},
            serverInfo: null,
            currentUser: null,
            connected: true,
            badges: { inbox: 0 },
            refreshBadges: () => {},
            modules: loadModules(),
            setModules: () => {},
        }}>
            <LearningCard />
        </ShellContext.Provider>,
    )

    expect(await screen.findByRole('figure', { name: '学习概览' })).toBeInTheDocument()
    expect(request.mock.calls.some(([, path]) => path.startsWith('/learning/signals'))).toBe(false)
    const trigger = screen.getByRole('button', { name: '查看最近学习记录' })
    fireEvent.click(trigger)

    const modal = within(await screen.findByRole('dialog', { name: '最近学习记录' }))
    expect(await modal.findAllByText(/手动移动/)).toHaveLength(10)
    fireEvent.click(modal.getByRole('button', { name: '第 2 页' }))
    fireEvent.click(await modal.findByRole('button', { name: '移除学习记录：示例书签 11' }))

    await waitFor(() => expect(modal.getByText(/共 10 条 · 第 1/)).toBeInTheDocument())
    expect(modal.queryByText('示例书签 11')).not.toBeInTheDocument()
    fireEvent.click(modal.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(trigger).toHaveFocus())
})
