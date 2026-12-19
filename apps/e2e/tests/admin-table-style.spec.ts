import { test, expect } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(() => startServer())
test.afterAll(() => stopServer())

test('管理清单的行背景、操作尺寸与分页', async ({ page }) => {
    await page.goto(`${BASE}/?mock#settings/privacy`)
    const row = page.getByRole('list', { name: '隐私域名' }).locator('.data-row').first()
    await row.hover()
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    const remove = row.getByRole('button')
    await remove.focus()
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(remove).toHaveCSS('height', '28px')
    await expect(page.getByRole('button', { name: '添加', exact: true })).toHaveCSS('height', '32px')
    const first = page.getByRole('navigation', { name: '隐私域名分页' }).getByRole('button', { name: '第 1 页' })
    await expect(first).toHaveCSS('height', '28px')
    await expect(first).toHaveAttribute('aria-current', 'page')
})

for (const tab of ['bookmarks', 'materials']) {
    test(`内容库的数据行在悬停与行内焦点时高亮（${tab}）`, async ({ page }) => {
        await page.goto(BASE + '/?mock=selfhosted#' + tab)
        const row = tab === 'bookmarks'
            ? page.locator('li[data-bid]').first()
            : page.getByRole('list', { name: '资料列表' }).locator('.data-row').first()
        const transparent = 'rgba(0, 0, 0, 0)'
        await expect(row).toHaveCSS('background-color', transparent)
        await row.hover()
        await expect(row).not.toHaveCSS('background-color', transparent)
        await page.mouse.move(0, 0)
        await expect(row).toHaveCSS('background-color', transparent)
        await row.getByRole('link').first().focus()
        await expect(row).not.toHaveCSS('background-color', transparent)
        if (tab === 'bookmarks') {
            await row.getByRole('checkbox').click()
            await page.mouse.move(0, 0)
            await page.evaluate(() => (document.activeElement as HTMLElement)?.blur())
            await expect(row.getByRole('checkbox')).toBeChecked()
            await expect(row).not.toHaveCSS('background-color', transparent)
        }
    })
}
