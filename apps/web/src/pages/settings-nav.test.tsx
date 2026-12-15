/**
 * G（管理台信息一致性）：设置页分组导航组件测试。
 * 锁四件事：15 个平铺入口按用途分四组 / 「高级」组默认收起且深链自动展开 /
 * 角色门控保持（系统管理只对管理员可见）/ 未知 sub 回退首分区。
 * 演示后端驱动真实 Settings 页面（jsdom URL 自带 ?mock，api 层走内存后端）。
 * 桌面侧栏与移动端 chips 同时在 DOM（md:hidden 仅 CSS 隐藏）——断言一律 within(<aside>)。
 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Settings } from './settings'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig, AuthIdentity } from '@/lib/api'

// jsdom 缺失的浏览器 API（与 pages/library.test.tsx 同款）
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

const admin: AuthIdentity = {
    userId: 'self',
    username: 'demo',
    displayName: '演示管理员',
    role: 'admin',
    isAdmin: true,
    registrationOpen: true,
    deployMode: 'unified',
}
const member: AuthIdentity = { ...admin, userId: 'u-family', username: 'family', role: 'user', isAdmin: false }

function renderSettings(sub = '', currentUser: AuthIdentity = admin) {
    const view = render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: { ok: true, form: 'demo', version: '0.3.2-mock', deployMode: 'unified', registrationOpen: true },
                currentUser,
                connected: true,
                badges: { inbox: 0 },
                refreshBadges: () => {},
                modules: loadModules(),
                setModules: () => {},
            }}
        >
            <RouteContext.Provider
                value={{ tab: 'settings', params: new URLSearchParams(), sub, go: () => {} } as never}
            >
                <Settings />
            </RouteContext.Provider>
        </ShellContext.Provider>,
    )
    /** 桌面侧栏（移动端 chips 在 DOM 里但语义上是另一套入口，不参与断言） */
    const aside = () => within(view.container.querySelector('aside') as HTMLElement)
    return { view, aside }
}

describe('Settings 分组导航（G 信息一致性）', () => {
    it('分组出现且「高级」默认收起：组头可见、组内子项不渲染', () => {
        const { aside } = renderSettings()
        // 四个组头都在
        expect(aside().getByText('常用')).toBeInTheDocument()
        expect(aside().getByText('内容与隐私')).toBeInTheDocument()
        expect(aside().getByText('管理')).toBeInTheDocument()
        // 高级组默认收起：组头在（aria-expanded=false）、组内入口不可见
        const advanced = aside().getByRole('button', { name: /高级/ })
        expect(advanced).toHaveAttribute('aria-expanded', 'false')
        expect(aside().queryByRole('button', { name: /AI 模型/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /MCP 接入/ })).not.toBeInTheDocument()
        // 常用组子项直接可见
        expect(aside().getByRole('button', { name: /账号与安全/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /^数据$/ })).toBeInTheDocument()
    })

    it('点击组头展开 / 收起「高级」组', () => {
        const { aside } = renderSettings()
        const advanced = aside().getByRole('button', { name: /高级/ })
        fireEvent.click(advanced)
        expect(aside().getByRole('button', { name: /AI 模型/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /功能模块/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /集成与自动化/ })).toBeInTheDocument()
        expect(advanced).toHaveAttribute('aria-expanded', 'true')
        // 再点收起
        fireEvent.click(advanced)
        expect(aside().queryByRole('button', { name: /AI 模型/ })).not.toBeInTheDocument()
    })

    it('hash 深链直达「高级」子项：自动展开且激活', () => {
        const { aside } = renderSettings('ai')
        expect(aside().getByRole('button', { name: /高级/ })).toHaveAttribute('aria-expanded', 'true')
        const aiButton = aside().getByRole('button', { name: /AI 模型/ })
        // 激活态：bg-accent（选中胶囊）
        expect(aiButton.className).toContain('bg-accent')
    })

    it('R3 回归锁：深链展开后用户折叠，高级组条目真正隐藏（aria/箭头/可见一致，右侧内容不受影响）', () => {
        const { aside } = renderSettings('ai')
        // 深链自动展开 → 用户点击组头折叠
        fireEvent.click(aside().getByRole('button', { name: /高级/ }))
        // 真隐藏：组内入口从侧栏消失（此前 active 分区在本组内时 OR 条件导致收不起）
        expect(aside().queryByRole('button', { name: /AI 模型/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /MCP 接入/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /功能模块/ })).not.toBeInTheDocument()
        // 箭头与 aria-expanded 同步为收起态
        const advanced = aside().getByRole('button', { name: /高级/ })
        expect(advanced).toHaveAttribute('aria-expanded', 'false')
        expect(advanced.querySelector('.lucide-chevron-right')).toBeInTheDocument()
        expect(advanced.querySelector('.lucide-chevron-down')).not.toBeInTheDocument()
        // 折叠只影响导航，右侧内容区仍渲染当前分区
        expect(screen.getByRole('heading', { name: 'AI 模型' })).toBeInTheDocument()
    })

    it('R5 回归锁：移动端分区同样按组分层，高级组默认收起、点开即现', () => {
        renderSettings()
        // 组标签桌面侧栏与移动端各一份
        expect(screen.getAllByText('内容与隐私').length).toBeGreaterThanOrEqual(2)
        expect(screen.getAllByText('常用').length).toBeGreaterThanOrEqual(2)
        // 移动端高级组开关：默认收起（组内分区只有桌面展开后才会出现）
        const mobileToggle = screen.getByRole('button', { name: /展开「高级」组（5）/ })
        expect(mobileToggle).toHaveAttribute('aria-expanded', 'false')
        fireEvent.click(mobileToggle)
        expect(mobileToggle).toHaveAttribute('aria-expanded', 'true')
        // 展开后：桌面侧栏 + 移动端 chips 都出现组内分区
        expect(screen.getAllByRole('button', { name: '功能模块' }).length).toBeGreaterThanOrEqual(2)
        expect(screen.getAllByRole('button', { name: 'MCP 接入' }).length).toBeGreaterThanOrEqual(2)
    })

    it('角色门控：管理员见「系统管理」，普通用户不可见且其余分组完整', () => {
        const adminView = renderSettings('', admin)
        expect(adminView.aside().getByRole('button', { name: /系统管理/ })).toBeInTheDocument()
        const { view, aside } = renderSettings('', member)
        void view
        expect(aside().queryByRole('button', { name: /系统管理/ })).not.toBeInTheDocument()
        // 普通用户仍有操作日志（管理组不因系统管理被门控而整组消失）
        expect(aside().getByRole('button', { name: /操作日志/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /隐私保护/ })).toBeInTheDocument()
    })

    it('未知 sub 回退首分区（管理员 = 系统管理），页面不空白', () => {
        renderSettings('no-such-section')
        // 右侧内容区渲染首分区标题（h2；侧栏与移动 chips 里的同名按钮不算）
        expect(screen.getByRole('heading', { name: '系统管理' })).toBeInTheDocument()
    })
})
