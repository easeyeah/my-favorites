/** 弹窗横向溢出回归（用户 2026-11-30 截图反馈：目录右键「提取资料」弹窗的内容块超出弹窗右边缘）。
 *  根因：DialogContent 是单列 grid，隐式列的最小宽度取内容 min-content——「建议丢弃」清单里一条不换行的长标题
 *  即可把整列（进度块 / 清单 / 底部按钮）撑到弹窗之外。修复落在共享 DialogContent（grid-cols-1 = minmax(0,1fr)），
 *  本用例锁报告现场。D81：?mock 页由 fixture 托管。 */
import { test, expect, chromium } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

const LONG_TITLE =
    '补天 - 全球最大的漏洞响应平台，帮助企业建立SRC，库带计划 - 国内首个现金奖励漏洞平台 - 一条远超弹窗宽度的书签标题，用于验证弹窗不会被它撑破'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

test('提取资料弹窗：清单里的长标题不得把内容撑出弹窗', async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`${BASE}/?mock#bookmarks`)

    // 「开发工具」子树里的失效书签必然进入「建议丢弃」清单——把标题换成超长文本
    // D139：mock 重后端懒加载，模拟器钩子异步安装——先等就位再调用（防时序 flake）
    await page.waitForFunction(
        () => Boolean((window as unknown as { __mfMockSimulate?: unknown }).__mfMockSimulate),
        { timeout: 10_000 },
    )
    await page.evaluate(title => {
        const sim = (window as unknown as { __mfMockSimulate: { renameBookmark: (id: string, title: string) => void } })
            .__mfMockSimulate
        for (const id of ['b-12', 'b-28']) sim.renameBookmark(id, title)
    }, LONG_TITLE)

    // 右键目录 → 提取资料 → 开始提取 → 等待完成
    const folderRow = page.getByRole('button', { name: /开发工具/ }).first()
    await expect(folderRow).toBeVisible()
    await folderRow.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '提取资料' }).click()

    const dialog = page.locator('[data-slot="dialog-content"]')
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', { name: '开始提取' }).click()

    // 前置：扫描完成且长标题确实出现在清单里（清单只在完成态渲染——右上角「×」带 sr-only「关闭」，不能拿它等完成）
    const failures = dialog.locator('[data-scan-failures]')
    await expect(failures).toBeVisible({ timeout: 20_000 }) // mock 逐条推进最慢约 5s，留足余量
    const longRow = failures.getByText(LONG_TITLE, { exact: true })
    await expect(longRow.first()).toBeAttached()

    // 核心断言：弹窗自身不横向溢出，且没有任何后代元素越过弹窗右边缘
    const m = await dialog.evaluate(el => {
        const right = el.getBoundingClientRect().right
        let maxRight = right
        el.querySelectorAll('*').forEach(n => {
            const r = (n as HTMLElement).getBoundingClientRect()
            if (r.width > 0 && r.height > 0 && r.right > maxRight) maxRight = r.right
        })
        return { clientWidth: el.clientWidth, scrollWidth: el.scrollWidth, right, maxRight }
    })
    const measured = JSON.stringify(m)
    expect(m.clientWidth, measured).toBeLessThanOrEqual(512) // 弹窗仍是 sm:max-w-lg，不是靠加宽蒙混
    expect(m.scrollWidth, measured).toBeLessThanOrEqual(m.clientWidth + 1)
    expect(m.maxRight, measured).toBeLessThanOrEqual(m.right + 0.5)

    // 长标题以省略号收尾（证明是布局消化了它，而不是内容碰巧变短）
    const truncated = await longRow.first().evaluate(el => {
        const s = getComputedStyle(el)
        return el.scrollWidth > el.clientWidth && s.textOverflow === 'ellipsis' && s.overflow === 'hidden'
    })
    expect(truncated).toBe(true)

    await browser.close()
})
