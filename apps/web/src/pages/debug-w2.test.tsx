import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Library } from './library'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import type { AdminConfig } from '@/lib/api'
if (!window.matchMedia) { window.matchMedia = vi.fn().mockImplementation((q: string) => ({ matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() })) }
if (!globalThis.ResizeObserver) { globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver }
Element.prototype.scrollIntoView = vi.fn()
const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }
function renderLibrary() {
    return render(
        <ShellContext.Provider value={{ cfg, setCfg: () => {}, serverInfo: { ok: true, form: 'demo', version: '0.3.2-mock', deployMode: 'unified', registrationOpen: true }, currentUser: null, connected: true, badges: { inbox: 0 }, refreshBadges: () => {}, modules: loadModules(), setModules: () => {} }}>
            <RouteContext.Provider value={{ tab: 'bookmarks', params: new URLSearchParams(), sub: '', go: () => {} } as never}><Library /></RouteContext.Provider>
        </ShellContext.Provider>,
    )
}
describe('debug w2', () => {
    it('trace', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('checkbox', { name: '选择' })[0]!)
        console.log('A select:', JSON.stringify(screen.getByRole('heading', { level: 2 }).parentElement?.textContent))
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        await new Promise(r => setTimeout(r, 1500))
        console.log('B select bar:', screen.queryByText('已选 1 条')?.textContent ?? '(gone)')
        console.log('B header:', JSON.stringify(screen.getByRole('heading', { level: 2 }).parentElement?.textContent))
        expect(true).toBe(true)
    }, 20000)
})
