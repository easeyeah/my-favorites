/**
 * D137③ 整页集成组件测试：mock 后端驱动真实 Library 页面。
 * 拆分（hooks/面板抽取）的主回归网——锁住列表/分页/私密开关/目录筛选/详情/批量条的端到端行为。
 */
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

    it('目录筛选：列表切到直属口径，树与列表的范围差异显式标注（G 信息一致性）', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        // 桌面树与移动端 chips 同时在 DOM（md:hidden 仅 CSS 隐藏）——取第一个；树异步加载需等待
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        // 列表 = 直属 4 条（mock 与真实服务端 folder_id = ? 同口径）；树行 totalCount = 子树 16 条
        // ——头部明示两个范围，不再让「树 16 / 列表 4」无解释地打架
        await waitFor(() => expect(screen.getByText(/共 4 条 · 第 1 \/ 1 页/)).toBeInTheDocument(), { timeout: 5000 })
        expect(screen.getByText(/共 16 条（含子目录），当前显示直属 4 条/)).toBeInTheDocument()
    })

    it('R4 回归锁：头部标题单一分隔符——全部视图 / 目录视图 / 重复视图 / 搜索视图都不得出现「 · · 」', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        // 目录视图：范围标注整串仍只有一个分隔符
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        await waitFor(
            () =>
                expect(
                    screen.getByText('开发工具 · 共 16 条（含子目录），当前显示直属 4 条'),
                ).toBeInTheDocument(),
            { timeout: 5000 },
        )
        // 回「全部」再切「重复」：标题组合仍是单分隔符（「 · 重复 · 按重复分组」是既有组合，锁不出现双分隔符）
        fireEvent.click(screen.getAllByRole('button', { name: '全部书签' })[0]!)
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: '重复' })[0]!)
        await waitFor(() => expect(screen.getByText(/按重复分组/)).toBeInTheDocument(), { timeout: 5000 })
        expect(screen.getByText(/按重复分组/).textContent).not.toContain(' ·  · ')
        // 搜索视图：搜索结果标题同样单分隔符（V2 复审后全断点唯一搜索框）
        const input = screen.getByPlaceholderText('搜索书签…')
        fireEvent.change(input, { target: { value: 'React' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(screen.getByText(/「React」的搜索结果 · \d+ 条/)).toBeInTheDocument(), {
            timeout: 5000,
        })
    })

    it('V1 交叉切换回归锁：疑似重复分类面板与目录 / 搜索 / 状态筛选 / 版本历史互斥，标题数字随视图切换', async () => {
        // 长链路用例（8 组 waitFor × mock 140–380ms 延迟）：放宽用例时长上限，断言强度不变
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        // 打开疑似重复分类面板（mock 种子 1 组：f-read / f-read2）
        await waitFor(() => expect(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ })).toBeInTheDocument(), {
            timeout: 5000,
        })
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        // 面板激活：标题 = 建议组数（不是书签列表总数 38）
        await waitFor(() => expect(screen.getByText('疑似重复分类 · 1 组')).toBeInTheDocument(), { timeout: 5000 })

        // ① 点目录 → 面板让位、标题回到目录计数
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        await waitFor(() => expect(screen.queryByText('疑似重复分类 · 1 组')).not.toBeInTheDocument(), {
            timeout: 5000,
        })
        await waitFor(
            () =>
                expect(screen.getByText('开发工具 · 共 16 条（含子目录），当前显示直属 4 条')).toBeInTheDocument(),
            { timeout: 5000 },
        )

        // ② 重开面板 → 搜索 → 面板让位、标题切到搜索结果
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        await waitFor(() => expect(screen.getByText('疑似重复分类 · 1 组')).toBeInTheDocument(), { timeout: 5000 })
        const input = screen.getByPlaceholderText('搜索书签…')
        fireEvent.change(input, { target: { value: 'React' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        await waitFor(() => expect(screen.getByText(/「React」的搜索结果 · \d+ 条/)).toBeInTheDocument(), {
            timeout: 5000,
        })

        // ③ 重开面板 → 状态筛选（失效）→ 面板让位、列表切换为失效视图
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        await waitFor(() => expect(screen.getByText('疑似重复分类 · 1 组')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: '失效' })[0]!)
        await waitFor(() => expect(screen.queryByText('疑似重复分类 · 1 组')).not.toBeInTheDocument(), {
            timeout: 5000,
        })
        await waitFor(() => expect(screen.queryByText(/「React」的搜索结果/)).not.toBeInTheDocument(), {
            timeout: 5000,
        })

        // ④ 重开面板 → 版本历史 → 两个互斥面板之间也正确切换（synonym 让位给历史）
        // （步骤①选中的目录与步骤③的失效筛选都不随面板切换重置——两个 chip 各点一次回到基线）
        fireEvent.click(screen.getAllByRole('button', { name: '全部书签' })[0]!)
        fireEvent.click(screen.getAllByRole('button', { name: /^全部$/ })[0]!)
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        await waitFor(() => expect(screen.getByText('疑似重复分类 · 1 组')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: /版本历史/ })[0]!)
        await waitFor(() => expect(screen.getByRole('heading', { name: '版本历史' })).toBeInTheDocument(), {
            timeout: 5000,
        })
        expect(screen.queryByText('疑似重复分类 · 1 组')).not.toBeInTheDocument()
        // 版本历史激活时整理按钮不出现（互斥面板下不给目录整理入口，语义一致）
        expect(screen.queryByRole('button', { name: '整理此目录' })).not.toBeInTheDocument()
    }, 20_000)

    it('R1/R2/R5 回归锁：整库入口可见文字、撤销口径与实现一致、移动端不丢入口', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        // 可见文字（桌面树底 + 移动端 chips 各一份，md:hidden 仅 CSS 隐藏 DOM 同在）
        const direct = screen.getAllByRole('button', { name: '直接整理全部书签' })
        expect(direct.length).toBeGreaterThanOrEqual(2)
        expect(screen.queryByRole('button', { name: '预览整理方案' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '预览整理' })).not.toBeInTheDocument()
        // 旧文案不再存在（禁止 title 代替可见文字：title 归 title，name 归 name）
        expect(screen.queryByRole('button', { name: '整理全部书签' })).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '预览整理全部书签' })).not.toBeInTheDocument()
        // 撤销口径：整次撤销在整理记录、版本历史撤销单批——与实现一致
        expect(direct[0]!.title).toContain('整理记录里可整次撤销')
        expect(direct[0]!.title).toContain('版本历史可撤销单个批次')
        expect(direct[0]!.title).not.toContain('版本历史整次撤销')
        // 移动端入口补齐：整理记录（桌面树底 OrganizeTaskEntry + 移动端 chip ≥2）
        const records = screen.getAllByRole('button', { name: '整理记录' })
        expect(records.length).toBeGreaterThanOrEqual(2)
    })

    it('D230：所选重新归类只有 AI 入口，并打开独立建议对话框', async () => {
        function Harness() {
            const [params, setParams] = useState(() => new URLSearchParams())
            return (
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
                    <RouteContext.Provider
                        value={
                            {
                                tab: 'bookmarks',
                                params,
                                sub: '',
                                go: (_tab: string, next?: Record<string, string>) => {
                                    setParams(new URLSearchParams(next ?? {}))
                                },
                            } as never
                        }
                    >
                        <Library />
                    </RouteContext.Provider>
                </ShellContext.Provider>
            )
        }
        render(<Harness />)
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByText('rust-lang.org')[0]!)
        await waitFor(() => expect(screen.getByRole('button', { name: 'AI 重新归类' })).toBeInTheDocument(), {
            timeout: 5000,
        })
        expect(screen.queryByRole('button', { name: '预览重新归类' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: 'AI 重新归类' }))
        await waitFor(() => expect(document.querySelector('[data-reclassify-dialog]')).toBeTruthy(), { timeout: 5000 })
        await waitFor(() => expect(screen.getByText('现在')).toBeInTheDocument(), { timeout: 8000 })
        expect(screen.getByText('建议')).toBeInTheDocument()
        expect(screen.queryByText('整理预览')).not.toBeInTheDocument()
        expect(screen.queryByText('未归类')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '改放到' })).not.toBeInTheDocument()
        fireEvent.click(document.querySelector('[data-reclassify-dismiss]')!)
        await waitFor(() => expect(document.querySelector('[data-reclassify-dialog]')).toBeFalsy(), { timeout: 5000 })
    })

    it('D229：全部书签页头可重新归类，多选与详情也能发起', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        expect(screen.getByRole('button', { name: '重新归类全部书签' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '预览整理' })).not.toBeInTheDocument()

        fireEvent.click(screen.getAllByRole('checkbox', { name: '选择' })[0]!)
        expect(screen.getByRole('button', { name: 'AI 重新归类' })).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '预览重新归类' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '取消' }))

        fireEvent.click(screen.getAllByText('rust-lang.org')[0]!)
        await waitFor(() => expect(screen.getByRole('button', { name: 'AI 重新归类' })).toBeInTheDocument(), {
            timeout: 5000,
        })
        expect(screen.queryByRole('button', { name: '预览重新归类' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByTitle('收起'))
    })

    it('D259：展开详情后操作按钮同一套小号描边样式', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByText('rust-lang.org')[0]!)
        const actions = await waitFor(() => {
            const row = document.querySelector('[data-detail-actions]')
            expect(row).toBeTruthy()
            return row as HTMLElement
        })
        for (const name of ['编辑', '转资料', 'AI 重新归类', '移动', '归档', '设为私密']) {
            const btn = screen.getByRole('button', { name })
            expect(actions.contains(btn)).toBe(true)
            expect(btn.className).toMatch(/h-7/)
            expect(btn.className).toMatch(/border/)
        }
        expect([...actions.querySelectorAll('button')].some(btn => /删除/.test(btn.textContent ?? ''))).toBe(false)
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

/**
 * W 复审（第三轮交叉验收）：视图身份统一后的数据安全回归。
 * 全部用隔离演示数据 + 断言 mock 内存库的实际落库结果，不碰真实收藏。
 * 三个复现路径的共同根因 = 视图身份里搜索维度是布尔而非已提交词——
 * 这里按「提交词驱动一切」的实现逐条锁死，不再按路径打补丁。
 */
import { db, seed } from '@/lib/mock/db'
import { fetchers } from '@/lib/api'

describe('W 复审：视图身份与批量数据安全', () => {
    beforeEach(() => {
        Object.assign(db, seed())
    })
    afterEach(() => {
        vi.restoreAllMocks()
    })

    const commitSearch = (term: string) => {
        const input = screen.getByPlaceholderText('搜索书签…')
        fireEvent.change(input, { target: { value: term } })
        fireEvent.keyDown(input, { key: 'Enter' })
    }
    const rowIdByTitle = (title: string): string => db.bookmarks.find(b => b.title === title)!.id

    it('搜索 A → 勾选 → 搜索 B → 批量归档不误伤不可见书签；有效选择正常落库（实际影响 ID 断言）', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        // 搜索 Rust → 勾选 Rust 1.82 发布说明
        commitSearch('Rust')
        await waitFor(() => expect(screen.getByText(/「Rust」的搜索结果 · 1 条/)).toBeInTheDocument(), {
            timeout: 5000,
        })
        const rustId = rowIdByTitle('Rust 1.82 发布说明')
        fireEvent.click(screen.getAllByRole('checkbox', { name: '选择' })[0]!)
        expect(screen.getByText('已选 1 条')).toBeInTheDocument()
        // 搜索 React：视图身份切换 → 旧选中必须被清空，批量条消失
        commitSearch('React')
        await waitFor(() => expect(screen.getByText(/「React」的搜索结果 · 1 条/)).toBeInTheDocument(), {
            timeout: 5000,
        })
        expect(screen.queryByText('已选 1 条')).not.toBeInTheDocument()
        expect(screen.queryByRole('button', { name: '归档' })).not.toBeInTheDocument()
        // React 行可正常勾选 → 归档真正生效，且 Rust 没有被碰到（最终影响 ID = React 行）
        fireEvent.click(screen.getAllByRole('checkbox', { name: '选择' })[0]!)
        fireEvent.click(screen.getByRole('button', { name: '归档' }))
        await waitFor(
            () => expect(db.bookmarks.find(b => b.id === rowIdByTitle('React 官方文档'))!.status).toBe('archived'),
            { timeout: 5000 },
        )
        expect(db.bookmarks.find(b => b.id === rustId)!.status).toBe('normal')
        // 已转资料行从书签面消失（React 行被软移出? 不——归档不是转资料；行仍在，状态徽章）
        expect(db.bookmarks.find(b => b.id === rowIdByTitle('Rust 1.82 发布说明'))!.archived_into ?? null).toBeNull()
    })

    it('搜索 A → 打开疑似重复分类 → 搜索 B：面板必须退出（连续换词复现路径）', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ })).toBeInTheDocument(), {
            timeout: 5000,
        })
        commitSearch('Rust')
        await waitFor(() => expect(screen.getByText(/「Rust」的搜索结果/)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        await waitFor(() => expect(screen.getByText('疑似重复分类 · 1 组')).toBeInTheDocument(), { timeout: 5000 })
        // 搜索 B（布尔 searching 二次置真不触发退出——已提交词换词必须触发）
        commitSearch('React')
        await waitFor(() => expect(screen.queryByText('疑似重复分类 · 1 组')).not.toBeInTheDocument(), {
            timeout: 5000,
        })
        expect(screen.getByText(/「React」的搜索结果/)).toBeInTheDocument()
    })

    it('搜索 → 切换显示私密：重新执行当前搜索，标题与列表仍是搜索结果', async () => {
        const original = fetchers.search
        const calls: string[] = []
        vi.spyOn(fetchers, 'search').mockImplementation(((cfg: AdminConfig, q: string) => {
            calls.push(q)
            return original(cfg, q)
        }) as typeof fetchers.search)
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        commitSearch('Rust')
        await waitFor(() => expect(screen.getByText(/「Rust」的搜索结果 · 1 条/)).toBeInTheDocument(), {
            timeout: 5000,
        })
        const afterSearch = calls.length
        expect(afterSearch).toBeGreaterThan(0)
        // 打开显示私密：必须重执行当前搜索词（不加载普通列表冒充搜索结果）
        fireEvent.click(screen.getByRole('button', { name: '显示私密书签' }))
        await waitFor(() => expect(calls.length).toBe(afterSearch + 1), { timeout: 5000 })
        expect(calls.at(-1)).toBe('Rust')
        // 标题与列表内容仍是搜索视图（等待重执行结果落地）
        expect(screen.getByText(/「Rust」的搜索结果/)).toBeInTheDocument()
        await waitFor(() => expect(screen.getByText('Rust 1.82 发布说明')).toBeInTheDocument(), { timeout: 5000 })
    })

    it('勾选 → 切目录 / 状态筛选 / 版本历史 / 疑似重复分类：选中集全部清空', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        await waitFor(() => expect(screen.getAllByRole('button', { name: /开发工具/ }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        const checkFirst = () => {
            fireEvent.click(screen.getAllByRole('checkbox', { name: '选择' })[0]!)
            expect(screen.getByText('已选 1 条')).toBeInTheDocument()
        }
        const expectCleared = async () => {
            await waitFor(() => expect(screen.queryByText('已选 1 条')).not.toBeInTheDocument(), { timeout: 5000 })
        }
        checkFirst()
        fireEvent.click(screen.getAllByRole('button', { name: /开发工具/ })[0]!)
        await expectCleared()
        // 状态筛选段：D74 设计 = 有选中时批量条顶替状态 chips——筛选入口结构性不可达，
        // 不存在「带着选中换筛选」的路径；断言顶替语义本身
        await waitFor(() => expect(screen.getByText(/共 4 条 · 第 1 \/ 1 页/)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: '失效' })[0]!)
        await waitFor(() => expect(screen.getAllByText(/失效 · \d+ 条/).length).toBeGreaterThan(0), { timeout: 5000 })
        await waitFor(() => expect(screen.getAllByRole('checkbox', { name: '选择' }).length).toBeGreaterThan(0), {
            timeout: 5000,
        })
        checkFirst()
        expect(screen.queryByRole('button', { name: '失效' })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole('button', { name: '取消' }))
        // 版本历史（在 开发工具×失效 视图上直接切换；关闭后回到该列表视图）
        fireEvent.click(screen.getAllByRole('button', { name: /版本历史/ })[0]!)
        await waitFor(() => expect(screen.getByRole('heading', { name: '版本历史' })).toBeInTheDocument(), {
            timeout: 5000,
        })
        fireEvent.click(screen.getAllByRole('button', { name: /版本历史/ })[0]!) // 关闭历史面板回列表
        await waitFor(() => expect(screen.getAllByText(/失效 · \d+ 条/).length).toBeGreaterThan(0), { timeout: 5000 })
        // 疑似重复分类面板
        checkFirst()
        fireEvent.click(screen.getByRole('button', { name: /发现 1 组疑似重复分类/ }))
        await expectCleared()
    }, 20_000)

    it('连续快速切换：旧请求延迟成功不覆盖新视图（序号守卫）', async () => {
        interface Pending {
            q: string
            resolve: (r: { results: Array<{ id: string }> }) => void
            reject: (e: unknown) => void
        }
        const pending: Pending[] = []
        vi.spyOn(fetchers, 'search').mockImplementation((((_cfg: unknown, q: string) =>
            new Promise((resolve, reject) => {
                pending.push({ q, resolve: resolve as Pending['resolve'], reject: reject as Pending['reject'] })
            })) as unknown) as typeof fetchers.search)
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        commitSearch('Rust') // 旧请求：挂起
        commitSearch('React') // 新请求：立即成功
        const reactRow = db.bookmarks.find(b => b.title === 'React 官方文档')!
        pending.filter(p => p.q === 'React').forEach(p => p.resolve({ results: [reactRow] }))
        await waitFor(() => expect(screen.getByText('React 官方文档')).toBeInTheDocument(), { timeout: 5000 })
        // 旧请求此刻才成功返回（空结果也不得清空/覆盖新视图）
        pending.filter(p => p.q === 'Rust').forEach(p => p.resolve({ results: [] }))
        await new Promise(r => setTimeout(r, 300))
        expect(screen.getByText('React 官方文档')).toBeInTheDocument()
        expect(screen.queryByText('Rust 1.82 发布说明')).not.toBeInTheDocument()
    })

    it('连续快速切换：旧请求延迟失败不得清空新视图数据（失败分支同守卫）', async () => {
        interface Pending {
            q: string
            resolve: (r: { results: Array<{ id: string }> }) => void
            reject: (e: unknown) => void
        }
        const pending: Pending[] = []
        vi.spyOn(fetchers, 'search').mockImplementation((((_cfg: unknown, q: string) =>
            new Promise((resolve, reject) => {
                pending.push({ q, resolve: resolve as Pending['resolve'], reject: reject as Pending['reject'] })
            })) as unknown) as typeof fetchers.search)
        renderLibrary()
        await waitFor(() => expect(screen.getByText('全部书签 · 38 条')).toBeInTheDocument(), { timeout: 5000 })
        commitSearch('Rust') // 旧请求：挂起后将失败
        commitSearch('React') // 新请求：立即成功
        const reactRow = db.bookmarks.find(b => b.title === 'React 官方文档')!
        pending.filter(p => p.q === 'React').forEach(p => p.resolve({ results: [reactRow] }))
        await waitFor(() => expect(screen.getByText('React 官方文档')).toBeInTheDocument(), { timeout: 5000 })
        // 旧请求此刻才失败：不得清空新视图的列表，也不得把失败当作新视图的错误态
        pending.filter(p => p.q === 'Rust').forEach(p => p.reject(new Error('old request failed')))
        await new Promise(r => setTimeout(r, 300))
        expect(screen.getByText('React 官方文档')).toBeInTheDocument()
        expect(screen.queryByText(/列表加载失败/)).not.toBeInTheDocument()
    })
})

describe('查询与操作范围一致性', () => {
    const submit = (term: string) => {
        const input = screen.getByPlaceholderText('搜索书签…')
        fireEvent.change(input, { target: { value: term } })
        fireEvent.keyDown(input, { key: 'Enter' })
    }
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
    const firstCheckbox = () => screen.getAllByRole('checkbox', { name: '选择' })[0]!
    const firstRowId = () => firstCheckbox().closest('[data-bid]')!.getAttribute('data-bid')!
    const pick = () => fireEvent.click(firstCheckbox())
    const goToSecondPage = async (previousFirst: string) => {
        click('第 2 页')
        await waitFor(() => {
            expect(screen.getByRole('button', { name: '第 2 页' })).toHaveAttribute('aria-current', 'page')
            expect(firstRowId()).not.toBe(previousFirst)
        })
    }
    beforeEach(async () => {
        localStorage.clear()
        Object.assign(db, seed())
        renderLibrary()
        await screen.findByText('全部书签 · 38 条')
    })
    afterEach(() => {
        vi.restoreAllMocks()
        localStorage.clear()
    })

    it('隐藏私密后取消隐藏项的批量操作，后续归档只影响新选择', async () => {
        click('显示私密书签')
        submit('面馆')
        await screen.findByText('这家面馆只开三小时')
        pick()
        click('隐藏私密书签')
        await screen.findByText('「面馆」的搜索结果 · 0 条')
        expect(screen.queryByText('已选 1 条')).toBeNull()
        for (const name of ['归档', '删除', '移动']) expect(screen.queryByRole('button', { name })).toBeNull()
        submit('React')
        await screen.findByText('React 官方文档')
        pick()
        click('归档')
        await waitFor(() => expect(db.bookmarks.find(b => b.title === 'React 官方文档')?.status).toBe('archived'))
        expect(db.bookmarks.find(b => b.id === 'b-in4')?.status).toBe('normal')
    })

    it('写入后的重查保持搜索词和实际命中行', async () => {
        submit('React')
        await screen.findByText('「React」的搜索结果 · 1 条')
        pick()
        click('归档')
        await waitFor(() => expect(db.bookmarks.find(b => b.title === 'React 官方文档')?.status).toBe('archived'))
        await waitFor(() => expect(screen.queryByText('已选 1 条')).toBeNull())
        await screen.findByText('React 官方文档')
        expect(screen.getByText('「React」的搜索结果 · 1 条')).toBeInTheDocument()
        expect(screen.queryByText('Rust 1.82 发布说明')).toBeNull()
    })

    it('网络恢复只重查已提交关键词，草稿保留到回车', async () => {
        const spy = vi.spyOn(fetchers, 'search')
        submit('Rust')
        await screen.findByText('「Rust」的搜索结果 · 1 条')
        fireEvent.change(screen.getByPlaceholderText('搜索书签…'), { target: { value: 'React' } })
        const before = spy.mock.calls.length
        fireEvent(window, new Event('online'))
        await waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(before), { timeout: 4000 })
        expect(spy.mock.calls.at(-1)?.[1]).toBe('Rust')
        expect(screen.getByDisplayValue('React')).toBeInTheDocument()
    })

    it('目录并集显示真实数量，提交搜索后使用全库搜索结果', async () => {
        const folder = (name: string) => screen.getAllByText(name).find(el => el.closest('button[title*="Ctrl/Cmd"]'))!
        await screen.findAllByText('开发工具')
        fireEvent.click(folder('开发工具'))
        fireEvent.click(folder('设计灵感'), { metaKey: true })
        await screen.findByText('2 个目录 · 9 条')
        submit('Rust')
        await screen.findByText('「Rust」的搜索结果 · 1 条')
        expect(screen.getByText('Rust 1.82 发布说明')).toBeInTheDocument()
    })

    it('私密开关同步更新左树与标题', async () => {
        for (const [name, n] of [['显示私密书签', 41], ['隐藏私密书签', 38]] as const) {
            click(name)
            await screen.findByText('全部书签 · ' + n + ' 条')
            await screen.findByRole('button', { name: new RegExp('全部书签\\s*' + n) })
        }
    })
    it('跨页选择只操作勾选的两条，不因翻页清空', async () => {
        const a = firstRowId()
        pick()
        await goToSecondPage(a)
        const b = firstRowId()
        pick()
        expect(screen.getByText('已选 2 条')).toBeInTheDocument()
        const before = new Map(db.bookmarks.map(row => [row.id, row.status]))
        click('归档')
        await waitFor(() => expect(screen.queryByText('已选 2 条')).toBeNull(), { timeout: 4000 })
        const changed = db.bookmarks.filter(row => before.get(row.id) !== row.status).map(row => row.id)
        expect(changed.sort()).toEqual([a, b].sort())
    })

    it('搜索失败可重试，重试保持提交词而非输入草稿', async () => {
        vi.spyOn(fetchers, 'search').mockRejectedValueOnce(new Error('网络中断'))
        submit('Rust')
        await screen.findByText(/列表加载失败：网络中断/)
        fireEvent.change(screen.getByPlaceholderText('搜索书签…'), { target: { value: 'React' } })
        click('重试')
        await screen.findByText('「Rust」的搜索结果 · 1 条')
        expect(screen.getByText('Rust 1.82 发布说明')).toBeInTheDocument()
    })

    it('翻页后原选中项已转私密，复核不通过时两条都不归档', async () => {
        const first = firstRowId()
        const before = db.bookmarks.map(row => row.status)
        pick()
        await goToSecondPage(first)
        pick()
        expect(screen.getByText('已选 2 条')).toBeInTheDocument()
        db.bookmarks.find(row => row.id === first)!.is_private = 1
        click('归档')
        await waitFor(() => expect(screen.queryByText('已选 2 条')).toBeNull(), { timeout: 4000 })
        expect(db.bookmarks.map(row => row.status)).toEqual(before)
    })

    it('失效检测进行中切到全部，失效 chip 仍显示检测中', async () => {
        renderLibrary()
        await waitFor(() => expect(screen.getByText(/共 38 条/)).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: '失效' })[0]!)
        await waitFor(() => expect(screen.getByRole('button', { name: '检测全部书签' })).toBeInTheDocument(), {
            timeout: 5000,
        })
        fireEvent.click(screen.getByRole('button', { name: '检测全部书签' }))
        await waitFor(() => expect(screen.getByRole('button', { name: /检测中/ })).toBeInTheDocument(), { timeout: 5000 })
        fireEvent.click(screen.getAllByRole('button', { name: '全部' })[0]!)
        await waitFor(() => {
            const chip = screen.getAllByRole('button', { name: '失效' })[0]!
            expect(chip.querySelector('.animate-spin')).not.toBeNull()
        })
        fireEvent.click(screen.getAllByRole('button', { name: '失效' })[0]!)
        const stop = await screen.findByRole('button', { name: '停止检测' }, { timeout: 5000 })
        fireEvent.click(stop)
    })

})
