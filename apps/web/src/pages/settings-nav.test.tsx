/**
 * G（管理台信息一致性）：设置页分组导航组件测试。
 * D191 起设置只留三组（常用 / 内容与隐私 / 管理）；原「高级」迁到能力页。
 * 锁：三组常显 / 角色门控 / 未知 sub 回退 / 旧高级深链触发 replace。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { Settings } from './settings'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig, AuthIdentity } from '@/lib/api'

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
    const aside = () => within(view.container.querySelector('aside') as HTMLElement)
    return { view, aside }
}

describe('Settings 分组导航（D191）', () => {
    it('三组常显，无「高级」；常用子项直接可见', () => {
        const { aside } = renderSettings()
        expect(aside().getByText('常用')).toBeInTheDocument()
        expect(aside().getByText('内容与隐私')).toBeInTheDocument()
        expect(aside().getByText('管理')).toBeInTheDocument()
        expect(aside().queryByText('高级')).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /AI 模型/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /功能模块/ })).not.toBeInTheDocument()
        expect(aside().getByRole('button', { name: /账号与安全/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /^数据$/ })).toBeInTheDocument()
    })

    it('角色门控：管理员见「系统管理」，普通用户不可见且其余分组完整', () => {
        const adminView = renderSettings('', admin)
        expect(adminView.aside().getByRole('button', { name: /系统管理/ })).toBeInTheDocument()
        const { aside } = renderSettings('', member)
        expect(aside().queryByRole('button', { name: /系统管理/ })).not.toBeInTheDocument()
        expect(aside().getByRole('button', { name: /操作日志/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /隐私保护/ })).toBeInTheDocument()
    })

    it('未知 sub 回退首分区（管理员 = 系统管理），页面不空白', () => {
        renderSettings('no-such-section')
        expect(screen.getByRole('heading', { name: '系统管理' })).toBeInTheDocument()
    })

    it('旧高级深链：settings/ai 不渲染设置分区，显示迁移占位', () => {
        // jsdom 的 location.replace 不可 spy；锁 UI 分支——replace 在真浏览器里由 effect 执行
        renderSettings('ai')
        expect(screen.getByText(/正在前往能力/)).toBeInTheDocument()
        expect(screen.queryByRole('heading', { name: '设置' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: /账号与安全/ })).not.toBeInTheDocument()
    })

    it('旧高级深链：settings/modules 同样走迁移占位', () => {
        renderSettings('modules')
        expect(screen.getByText(/正在前往能力/)).toBeInTheDocument()
    })
})
