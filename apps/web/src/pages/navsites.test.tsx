/**
 * D169：导航站设置页整页组件测试（mock 后端驱动真实页面）。
 * 锁住简化的四件事：首屏只露三块 / 无改动置灰「已保存」/ 单一保存按改动自动选路径 / 撤销后原链接恢复。
 * 演示桩与真实服务端的保存口径由 apps/e2e/tests/nav-settings-save.spec.ts 另锁一道。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NavSites } from './navsites'
import { ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import { db, seed } from '@/lib/mock/db'
import type { AdminConfig } from '@/lib/api'

// jsdom 缺失的浏览器 API（radix Select 的尺寸观察用；与 pages/library.test.tsx 同款）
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
/** 演示种子里唯一的站点（已发布、revision 3、公开「开发工具」「设计灵感」） */
const SLUG = 'x7k2pq9m'

/** 演示库是 globalThis 单例：逐用例还原，断言不互相污染 */
beforeEach(() => {
    Object.assign(db, seed())
})

function renderPage() {
    return render(
        <ShellContext.Provider
            value={{
                cfg,
                setCfg: () => {},
                serverInfo: {
                    ok: true,
                    form: 'demo',
                    version: '0.3.2-mock',
                    deployMode: 'unified',
                    registrationOpen: true,
                },
                currentUser: null,
                connected: true,
                badges: { inbox: 0 },
                refreshBadges: () => {},
                modules: loadModules(),
                setModules: () => {},
            }}
        >
            <NavSites />
        </ShellContext.Provider>,
    )
}

const savedButton = () => screen.getByRole('button', { name: '已保存' })
const waitSaved = () => waitFor(() => expect(savedButton()).toBeDisabled(), { timeout: 5000 })
/** 页面加载完成：站点详情已把公开目录回填（2 个目录）。只等「已保存」不够——
 *  站点列表先于详情返回时按钮已是「已保存」置灰，此时目录胶囊可能还没渲染/没回填 */
const waitLoaded = async () => {
    await waitFor(
        () => expect(screen.getByText('公开这 2 个目录（含子目录）下的书签')).toBeInTheDocument(),
        { timeout: 5000 },
    )
    await waitSaved()
}

describe('NavSites 整页（mock 后端，D169 单页表单）', () => {
    it('首屏只露 内容 / 外观 / 访问 三块，高级设置默认收起，旧的三个保存按钮不再存在', async () => {
        renderPage()
        await waitLoaded()
        for (const name of ['内容', '外观', '访问']) expect(screen.getByText(name)).toBeInTheDocument()

        const advanced = screen.getByRole('button', { name: /高级设置/ })
        expect(advanced).toHaveAttribute('aria-expanded', 'false')
        expect(screen.queryByText(/组排序/)).toBeNull()
        fireEvent.click(advanced)
        expect(advanced).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByText(/组排序/)).toBeInTheDocument()

        expect(screen.queryByRole('button', { name: '保存外观配置' })).toBeNull()
        expect(screen.queryByRole('button', { name: /保存模板|模板已保存/ })).toBeNull()
    })

    it('无改动时置灰显示「已保存」；改主题色后保存 → 配置落库且不重新发布（revision 不变）', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(screen.getByRole('button', { name: '主题色 #0e9384' }))
        const save = screen.getByRole('button', { name: '保存' })
        expect(save).toBeEnabled()
        fireEvent.click(save)

        await waitFor(() => expect(db.siteDetail[SLUG]?.config?.themeColor).toBe('#0e9384'), {
            timeout: 5000,
        })
        // 只改外观走配置更新：不重新发布，已通过密码进入的访客凭证不失效
        expect(db.sites[0]?.revision).toBe(3)
        await waitSaved()
    })

    it('改公开目录后保存 → 走发布：slug 不变、revision +1、范围更新', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(screen.getByRole('button', { name: /^影音娱乐 · \d+$/ }))
        fireEvent.click(screen.getByRole('button', { name: '保存' }))

        await waitFor(() => expect(db.sites[0]?.revision).toBe(4), { timeout: 5000 })
        expect(db.sites[0]?.slug).toBe(SLUG)
        expect(db.siteDetail[SLUG]?.scope?.folderIds).toContain('f-media')
        await waitSaved()
    })

    it('撤销发布后按钮变「发布」，再点一次原链接恢复（同一 slug，不新建站点）', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(screen.getByRole('button', { name: /撤销发布/ }))
        await waitFor(() => expect(screen.getByText('未发布')).toBeInTheDocument(), { timeout: 5000 })
        const republish = screen.getByRole('button', { name: '发布' })
        expect(republish).toBeEnabled()
        fireEvent.click(republish)

        await waitFor(() => expect(db.sites[0]?.published).toBe(1), { timeout: 5000 })
        expect(db.sites[0]?.slug).toBe(SLUG)
        expect(db.sites).toHaveLength(1)
        await waitSaved()
    })
})
