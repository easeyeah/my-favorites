/**
 * D137③ 整页集成组件测试：mock 后端驱动真实 Library 页面。
 * 拆分（hooks/面板抽取）的主回归网——锁住列表/分页/私密开关/目录筛选/详情/批量条的端到端行为。
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Library } from './library'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig } from '@/lib/api'

// jsdom 缺失的浏览器 API（radix/滚动锚点用）
if (!window.matchMedia) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }))
}
if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    } as unknown as typeof ResizeObserver
}
Element.prototype.scrollIntoView = vi.fn()

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }

function renderLibrary() {
    return render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: { ok: true, form: 'demo', version: '0.3.2-mock', deployMode: 'unified', registrationOpen: true },
                currentUser: null,
                connected: true,
                badges: { inbox: 0 },
                refreshBadges: () => {},
                modules: loadModules(),
                setModules: () => {},
            }}
        >
            <RouteContext.Provider
                value={{
                    tab: 'bookmarks',
                    params: new URLSearchParams(),
                    sub: '',
                    go: () => {},
                } as never}
            >
                <Library />
            </RouteContext.Provider>
        </ShellContext.Provider>,
    )
}

describe('Library 整页（mock 后端，拆分回归网）', () => {
    it('列表渲染 + 分页总数 + 私密开关端到端', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        // 私密开关：38 → 41（mock 种子 3 条私密）
        fireEvent.click(screen.getByRole('button', { name: '显示私密书签' }))
        await waitFor(() => expect(screen.getByText(/共 41 条/)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getByRole('button', { name: '隐藏私密书签' }))
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
    })

    it('目录筛选：点左树目录后列表口径切换', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        // 桌面树与移动端 chips 同时在 DOM（md:hidden 仅 CSS 隐藏）——取第一个；树异步加载需等待
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        await waitFor(() => expect(screen.getByText(/共 16 条/)).toBeInTheDocument(), { timeout: 5000 })
    })

    it('多选出现批量条（D74），取消恢复 chips', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        const boxes = screen.getAllByRole('checkbox', { name: '选择' })
        fireEvent.click(boxes[0]!)
        expect(screen.getByText('已选 1 条')).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '取消' }))
        expect(screen.queryByText(/已选/)).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: '全部' })).toBeInTheDocument()
    })

    it('行内详情面板：点行展开安静事实 + 编辑入口（面板拆分回归锁）', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        // 点行（host 文本冒泡到行 onClick）展开详情
        fireEvent.click(screen.getAllByText('rust-lang.org')[0]!)
        await waitFor(() => expect(screen.getByText(/入库 /)).toBeInTheDocument(), { timeout: 5000 })
        // 编辑入口 → 内联表单带原标题草稿
        fireEvent.click(screen.getByRole('button', { name: /编辑/ }))
        await waitFor(() =>
            expect(screen.getByDisplayValue('Rust 1.82 发布说明')).toBeInTheDocument(),
        )
        // 收起详情（关闭按钮 title=收起）
        fireEvent.click(screen.getByTitle('收起'))
        await waitFor(() => expect(screen.queryByText(/入库 /)).not.toBeInTheDocument())
    })

    it('删除二次确认弹窗（红线③：手动发起 + 确认，弹窗群拆分回归锁）', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByTitle('删除（手动 · 二次确认）')[0]!)
        await waitFor(() => expect(screen.getByText('删除书签')).toBeInTheDocument())
        expect(screen.getByText(/该操作不可恢复/)).toBeInTheDocument()
        // 取消 → 弹窗关闭，不执行删除
        fireEvent.click(screen.getByRole('button', { name: '取消' }))
        await waitFor(() => expect(screen.queryByText('删除书签')).not.toBeInTheDocument())
        expect(screen.getByText(/共 38 条/)).toBeInTheDocument()
    })
})
