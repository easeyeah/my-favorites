/** 书签主列表页码分页（D62 补充规范 / D127）：默认每页 10 条，页码可切换且列表随之变化。 */
import { test, expect, chromium } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

test('书签主列表：每页 10 条，翻页后首行变化并高亮当前页', async () => {
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`${BASE}/?mock#bookmarks`)
    const rows = page.locator('li[data-bid]')
    await expect(rows).toHaveCount(10)
    const firstId = await rows.first().getAttribute('data-bid')
    await page.getByRole('button', { name: '第 2 页' }).click()
    await expect(page.getByRole('button', { name: '第 2 页' })).toHaveAttribute('aria-current', 'page')
    await expect(rows.first()).not.toHaveAttribute('data-bid', firstId ?? '')
    await browser.close()
})
