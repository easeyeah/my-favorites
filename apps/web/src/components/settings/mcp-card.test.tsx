import { describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import { render, screen } from '@testing-library/react'
import { McpCard } from './mcp-card'
import { McpGuide } from './mcp-guide'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import { MCP_TOOL_NAMES } from '@/lib/mcp-guide'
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

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }

function renderWithShell(node: ReactNode, go = vi.fn()) {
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
            <RouteContext.Provider value={{ tab: 'capabilities', params: new URLSearchParams(), sub: 'mcp', go } as never}>
                {node}
            </RouteContext.Provider>
        </ShellContext.Provider>,
    )
}

describe('MCP 接入与介绍', () => {
    it('接入页不列工具，只保留接线与介绍入口', () => {
        renderWithShell(<McpCard />)
        expect(screen.queryByText('可用工具')).not.toBeInTheDocument()
        expect(screen.queryByText('library_status')).not.toBeInTheDocument()
        expect(screen.getByRole('button', { name: '查看 MCP 介绍' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: /签发 MCP 令牌|重新签发/ })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '复制接入配置示例' })).toBeInTheDocument()
    })

    it('介绍页按组列出全部二十二个工具，并写明删除与私密边界', () => {
        renderWithShell(<McpGuide />)
        expect(MCP_TOOL_NAMES).toHaveLength(22)
        for (const name of MCP_TOOL_NAMES) {
            expect(screen.getByText(name)).toBeInTheDocument()
        }
        expect(screen.getByText(/删除永不自动执行/)).toBeInTheDocument()
        expect(screen.getByText(/私密书签和隐私域名内容对 MCP 不可见/)).toBeInTheDocument()
    })
})
