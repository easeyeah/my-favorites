/**
 * D169：导航站设置页整页组件测试（mock 后端驱动真实页面）。
 * 覆盖分栏草稿、单一保存路径与撤销后原链接恢复。
 * D170：公开范围——存量站点原样显示「指定目录」+ 目录标签（不再有整墙胶囊）/ 切到全部目录走发布 /
 * 「选择目录」弹窗挑不公开的目录 / 没有站点时默认全部目录。
 * 演示桩与真实服务端的保存口径由 apps/e2e/tests/nav-settings-save.spec.ts 另锁一道。
 */
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NavSites } from './navsites'
import { RouteContext, ShellContext } from '@/components/layout'
import { loadModules } from '@/lib/modules'
import { db, seed } from '@/lib/mock/db'
import { navScopeStats } from '@/lib/mock/helpers'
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
window.scrollTo = vi.fn()

const cfg: AdminConfig = { serverUrl: 'http://localhost:3000', token: 'mock-token' }
/** 演示种子里唯一的站点（已发布、revision 3、指定目录公开「开发工具」「设计灵感」） */
const SLUG = 'x7k2pq9m'

/** 演示库是 globalThis 单例：逐用例还原，断言不互相污染 */
beforeEach(() => {
    Object.assign(db, seed())
})

function NavTestRoute() {
    const [sub, setSub] = useState<string>()
    return (
        <RouteContext.Provider value={{ tab: 'nav', sub, params: new URLSearchParams(), go: (_, __, next) => setSub(next) }}>
            <NavSites />
        </RouteContext.Provider>
    )
}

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
            <NavTestRoute />
        </ShellContext.Provider>,
    )
}

const savedButton = () => screen.getByRole('button', { name: '已保存' })
const waitSaved = () => waitFor(() => expect(savedButton()).toBeDisabled(), { timeout: 5000 })
/** 页面加载完成：站点详情已把公开范围回填（两个目录标签）。只等「已保存」不够——
 *  站点列表先于详情返回时按钮已是「已保存」置灰，此时范围可能还没回填 */
const waitLoaded = async () => {
    await waitFor(() => expect(screen.getByRole('button', { name: '移除 设计灵感' })).toBeInTheDocument(), {
        timeout: 5000,
    })
    await waitSaved()
}
const modeButton = (name: string) => screen.getByRole('button', { name })
/** 「将公开 N 项书签 · M 个分组」：数字在子 span 里，按整行 textContent 找 */
const summaryLine = (itemCount: number) =>
    screen.getByText((_, el) => el?.tagName === 'P' && (el.textContent ?? '').includes(`将公开 ${itemCount} 项书签`))
/** 打开「选择目录」弹窗 → 勾一个目录 → 完成（返回弹窗，供进一步操作） */
async function pickFolder(name: RegExp) {
    fireEvent.click(screen.getByRole('button', { name: '选择目录' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByRole('option', { name })
    fireEvent.click(within(dialog).getByRole('option', { name }))
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))
    return dialog
}

const sectionButton = (name: string) =>
    within(screen.getByRole('navigation', { name: '导航站设置分类' })).getByRole('button', { name })

describe('NavSites 整页', () => {
    it('只展示当前栏目，切换栏目保留草稿并共用保存动作', async () => {
        renderPage()
        await waitLoaded()
        expect(sectionButton('内容')).toHaveAttribute('aria-current', 'page')
        expect(screen.queryByRole('button', { name: '主题色 #0e9384' })).toBeNull()
        fireEvent.change(screen.getByRole('textbox', { name: '站点标题' }), { target: { value: '跨栏目草稿' } })

        fireEvent.click(sectionButton('外观'))
        expect(sectionButton('外观')).toHaveAttribute('aria-current', 'page')
        expect(screen.queryByRole('textbox', { name: '站点标题' })).toBeNull()
        fireEvent.click(screen.getByRole('button', { name: '主题色 #0e9384' }))

        fireEvent.click(sectionButton('高级设置'))
        expect(screen.getByRole('combobox', { name: '组排序' })).toBeInTheDocument()
        fireEvent.click(sectionButton('内容'))
        expect(screen.getByRole('textbox', { name: '站点标题' })).toHaveValue('跨栏目草稿')
        fireEvent.click(screen.getByRole('button', { name: '保存' }))

        await waitSaved()
        expect(db.siteDetail[SLUG]?.title).toBe('跨栏目草稿')
        expect(db.siteDetail[SLUG]?.config?.themeColor).toBe('#0e9384')
    })

    it('无改动时置灰显示「已保存」；改主题色后保存 → 配置落库且不重新发布（revision 不变）', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(sectionButton('外观'))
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

describe('NavSites 公开范围（D170）', () => {
    it('存量站点原样显示「指定目录」+ 两个可移除的目录标签；页面里不再有整墙目录胶囊', async () => {
        renderPage()
        await waitLoaded()

        expect(modeButton('指定目录')).toHaveAttribute('aria-pressed', 'true')
        expect(modeButton('全部目录')).toHaveAttribute('aria-pressed', 'false')
        expect(screen.getByText('公开的目录')).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '移除 开发工具' })).toBeInTheDocument()
        expect(screen.getByRole('button', { name: '移除 设计灵感' })).toBeInTheDocument()
        // 演示库的其余目录只存在于「选择目录」弹窗里，不再平铺在页面上
        expect(screen.queryByRole('button', { name: /^影音娱乐 · \d+$/ })).toBeNull()
        expect(screen.queryByRole('button', { name: /^生活服务 · \d+$/ })).toBeNull()
        // 现算行与演示桩同口径（防抖 300ms 后到达）
        const stats = navScopeStats({ scopeMode: 'custom', folderIds: ['f-dev', 'f-design'] })
        await waitFor(() => expect(summaryLine(stats.itemCount)).toBeInTheDocument(), { timeout: 5000 })
    })

    it('指定目录模式：弹窗里勾一个目录 → 保存走发布（slug 不变、revision +1、范围更新）', async () => {
        renderPage()
        await waitLoaded()

        await pickFolder(/^影音娱乐/)
        expect(screen.getByRole('button', { name: '移除 影音娱乐' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '保存' }))

        await waitFor(() => expect(db.sites[0]?.revision).toBe(4), { timeout: 5000 })
        expect(db.sites[0]?.slug).toBe(SLUG)
        expect(db.siteDetail[SLUG]?.scope?.mode).toBe('custom')
        expect(db.siteDetail[SLUG]?.scope?.folderIds).toContain('f-media')
        await waitSaved()
    })

    it('切到「全部目录」→ 显示固定不公开说明 → 保存走发布，范围落为 all', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(modeButton('全部目录'))
        expect(screen.getByText('不公开的目录')).toBeInTheDocument()
        expect(screen.getByText(/收纳盒、「私人收藏」及其子目录固定不公开/)).toBeInTheDocument()
        const stats = navScopeStats({ scopeMode: 'all' })
        await waitFor(() => expect(summaryLine(stats.itemCount)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getByRole('button', { name: '保存' }))

        await waitFor(() => expect(db.sites[0]?.revision).toBe(4), { timeout: 5000 })
        expect(db.siteDetail[SLUG]?.scope).toEqual({ mode: 'all', excludeFolderIds: [] })
        expect(db.siteDetail[SLUG]?.itemCount).toBe(stats.itemCount)
        await waitSaved()
    })

    it('全部目录：弹窗勾选的目录进入「不公开的目录」→ 保存后 excludeFolderIds 落库，公开条数随之减少', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(modeButton('全部目录'))
        await pickFolder(/^影音娱乐/)
        expect(screen.getByRole('button', { name: '移除 影音娱乐' })).toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '保存' }))

        await waitFor(() => expect(db.sites[0]?.revision).toBe(4), { timeout: 5000 })
        expect(db.siteDetail[SLUG]?.scope).toEqual({ mode: 'all', excludeFolderIds: ['f-media'] })
        const all = navScopeStats({ scopeMode: 'all' }).itemCount
        const withoutMedia = navScopeStats({ scopeMode: 'all', excludeFolderIds: ['f-media'] }).itemCount
        expect(all).toBeGreaterThan(withoutMedia)
        expect(db.siteDetail[SLUG]?.itemCount).toBe(withoutMedia)
        await waitSaved()
    })

    it('弹窗里搜索能筛出深层目录；父目录已选时子目录标「已含」不可重复勾；取消不改范围', async () => {
        renderPage()
        await waitLoaded()

        fireEvent.click(screen.getByRole('button', { name: '选择目录' }))
        const dialog = await screen.findByRole('dialog')
        const search = within(dialog).getByRole('textbox', { name: '搜索目录' })
        fireEvent.change(search, { target: { value: '前端' } })
        await within(dialog).findByRole('option', { name: /开发工具 \/ 前端/ })
        expect(within(dialog).queryByRole('option', { name: /^设计灵感/ })).toBeNull()

        // 清空搜索：种子里「开发工具」已选 → 子目录「前端」显示已含、禁用
        fireEvent.change(search, { target: { value: '' } })
        const child = within(dialog).getByRole('option', { name: /^前端/ })
        expect(child).toBeDisabled()
        expect(child).toHaveAttribute('aria-selected', 'true')
        // 「前端」「后端与运维」两个子目录都标已含
        expect(within(dialog).getAllByText(/已含于「开发工具」/)).toHaveLength(2)

        // 取消父目录 → 子目录恢复可勾；勾上子目录，计数随之变化
        fireEvent.click(within(dialog).getByRole('option', { name: /^开发工具/ }))
        expect(child).toBeEnabled()
        expect(child).toHaveAttribute('aria-selected', 'false')
        fireEvent.click(child)
        expect(child).toHaveAttribute('aria-selected', 'true')
        expect(within(dialog).getByText('已选 2 个目录')).toBeInTheDocument()

        // 取消不改范围
        fireEvent.click(within(dialog).getByRole('button', { name: '取消' }))
        await waitSaved()
        expect(screen.getAllByRole('button', { name: /^移除 / })).toHaveLength(2)
    })

    it('站点已存在且范围恰为默认值（全部目录、无排除）：回填后统计行照常出现，不停在「统计中」', async () => {
        // 真实实例的形态：未发布站点、从没存过范围 → 回填成「全部目录、无排除」，与表单初值同键。
        // （详情与防抖谁先到的次序由 lib/nav-scope-preview.test.ts 用冻结定时器确定性地锁；这里是整页冒烟）
        db.siteDetail[SLUG] = { ...db.siteDetail[SLUG]!, scope: { mode: 'all', excludeFolderIds: [] } }
        renderPage()
        await waitFor(() => expect(screen.getByRole('button', { name: '已保存' })).toBeDisabled(), { timeout: 5000 })
        expect(modeButton('全部目录')).toHaveAttribute('aria-pressed', 'true')
        const stats = navScopeStats({ scopeMode: 'all' })
        await waitFor(() => expect(summaryLine(stats.itemCount)).toBeInTheDocument(), { timeout: 5000 })
        expect(screen.queryByText('正在统计将公开的书签…')).toBeNull()
    })

    it('没有站点时默认「全部目录」，发布按钮可直接点', async () => {
        db.sites = []
        db.siteDetail = {}
        renderPage()
        expect(await screen.findByText('尚未发布')).toBeInTheDocument()
        expect(screen.queryByText(/还没有发布站点/)).not.toBeInTheDocument()

        expect(modeButton('全部目录')).toHaveAttribute('aria-pressed', 'true')
        const stats = navScopeStats({ scopeMode: 'all' })
        await waitFor(() => expect(summaryLine(stats.itemCount)).toBeInTheDocument(), {
            timeout: 5000,
        })
        const publish = screen.getByRole('button', { name: '发布导航站' })
        expect(publish).toBeEnabled()
        fireEvent.click(publish)

        await waitFor(() => expect(db.sites[0]?.published).toBe(1), { timeout: 5000 })
        expect(db.siteDetail[db.sites[0]!.slug]?.scope).toEqual({ mode: 'all', excludeFolderIds: [] })
    })

    it('D171：点「预览」按当前表单值请求 /nav/preview，新标签页打开渲染结果（不落库）', async () => {
        const open = vi.spyOn(window, 'open').mockReturnValue(null)
        const created: Blob[] = []
        const urlRecord = URL as unknown as Record<string, unknown>
        urlRecord.createObjectURL = (b: Blob) => {
            created.push(b)
            return 'blob:preview'
        }
        urlRecord.revokeObjectURL = () => {}

        try {
            renderPage()
            await waitLoaded()
            const revisionBefore = db.sites[0]?.revision

            fireEvent.click(screen.getByRole('button', { name: '预览' }))
            await waitFor(() => expect(open).toHaveBeenCalledTimes(1), { timeout: 5000 })
            expect(open.mock.calls[0]?.[0]).toBe('blob:preview')

            // 演示桩按站点范围（开发工具 / 设计灵感及其子树）渲染：范围内的书签在、范围外（阅读清单）的不在
            const html = await created[0]!.text()
            expect(html).toContain('阮一峰的科技爱好者周刊')
            expect(html).toContain('Dribbble')
            expect(html).not.toContain('Paul Graham Essays')
            expect(db.sites[0]?.revision).toBe(revisionBefore)
        } finally {
            open.mockRestore()
            delete urlRecord.createObjectURL
            delete urlRecord.revokeObjectURL
        }
    })
})
