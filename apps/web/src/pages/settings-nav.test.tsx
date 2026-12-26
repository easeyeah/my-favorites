/**
 * 设置页分组导航：D191 两组；D217/D218 撤出产品分析与实例管理面。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { Settings } from './settings'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig, AuthIdentity } from '@/lib/api'
import { defaultAuthCapabilities } from '@mf/shared'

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

const user: AuthIdentity = {
    userId: 'self',
    username: 'demo',
    displayName: '演示',
    role: 'admin',
    isAdmin: true,
    registrationOpen: false,
    deployMode: 'unified',
    deployment: 'selfhosted',
    capabilities: defaultAuthCapabilities(),
}

function renderSettings(sub = '', currentUser: AuthIdentity = user) {
    const view = render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: {
                    ok: true,
                    form: 'demo',
                    version: '0.3.2-mock',
                    deployMode: 'unified',
                    registrationOpen: false,
                },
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

describe('Settings 分组导航（D218）', () => {
    it('两组常显，无「管理 / 高级」；无系统管理与实例审计', () => {
        const { aside } = renderSettings()
        expect(aside().getByText('常用')).toBeInTheDocument()
        expect(aside().getByText('内容与隐私')).toBeInTheDocument()
        expect(aside().queryByText('管理')).not.toBeInTheDocument()
        expect(aside().queryByText('高级')).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /系统管理/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /实例审计/ })).not.toBeInTheDocument()
        expect(aside().queryByRole('button', { name: /账号与安全/ })).not.toBeInTheDocument()
    })

    it('未知 sub 回退浏览器与同步', () => {
        renderSettings('no-such-section')
        expect(screen.getByRole('button', { name: '浏览器与同步' })).toBeInTheDocument()
    })

    it('旧高级深链显示迁移占位', () => {
        renderSettings('ai')
        expect(screen.getByText(/正在前往能力/)).toBeInTheDocument()
    })

    it('捕获通道深链迁到能力页', () => {
        renderSettings('capture')
        expect(screen.getByText(/正在前往能力/)).toBeInTheDocument()
    })

    it('旧账号与系统设置深链迁到用户中心', () => {
        for (const sub of ['account', 'account-sessions', 'account-activity', 'system', 'audit', 'analytics']) {
            const { view } = renderSettings(sub)
            expect(screen.getByText(/正在前往用户中心/)).toBeInTheDocument()
            view.unmount()
        }
    })
})
