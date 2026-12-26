/**
 * D191：能力页导航——两组常显、深链激活、未知 sub 回退首分区。
 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { Capabilities } from './capabilities'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig } from '@/lib/api'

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

function renderCapabilities(sub = '') {
    const view = render(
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
                value={{ tab: 'capabilities', params: new URLSearchParams(), sub, go: () => {} } as never}
            >
                <Capabilities />
            </RouteContext.Provider>
        </ShellContext.Provider>,
    )
    const aside = () => within(view.container.querySelector('aside') as HTMLElement)
    return { aside }
}

describe('Capabilities 导航（D191）', () => {
    it('AI / 集成两组常显，入口全部可见', () => {
        const { aside } = renderCapabilities()
        expect(aside().getByText('AI')).toBeInTheDocument()
        expect(aside().getByText('集成')).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /功能模块/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /AI 模型/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /AI 学习/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /用量报表/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /MCP 接入/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /捕获通道/ })).toBeInTheDocument()
        expect(aside().getByRole('button', { name: /集成与自动化/ })).toBeInTheDocument()
    })

    it('深链激活对应分区', () => {
        const { aside } = renderCapabilities('mcp')
        expect(aside().getByRole('button', { name: /MCP 接入/ })).toHaveAttribute('aria-current', 'page')
        expect(screen.getByRole('heading', { name: 'MCP 接入' })).toBeInTheDocument()
    })

    it('未知 sub 回退功能模块', () => {
        renderCapabilities('no-such')
        expect(screen.getByRole('heading', { name: '功能模块' })).toBeInTheDocument()
    })

    it('MCP 介绍深链不进左栏，但仍高亮 MCP 接入', () => {
        const { aside } = renderCapabilities('mcp-guide')
        expect(aside().queryByRole('button', { name: /MCP 介绍/ })).not.toBeInTheDocument()
        expect(aside().getByRole('button', { name: /MCP 接入/ })).toHaveAttribute('aria-current', 'page')
        expect(screen.getByRole('heading', { name: 'MCP 介绍' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '返回 MCP 接入' })).toBeInTheDocument()
    })
})
