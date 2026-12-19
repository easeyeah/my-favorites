import { expect, test } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(() => startServer())
test.afterAll(() => stopServer())

for (const width of [1280, 390]) {
    test(`资料库按需展开与二级分类深链（${width}px）`, async ({ page }) => {
        await page.setViewportSize({ width, height: 844 })
        const categories = page.getByRole('complementary', { name: '资料分类' })
        await page.goto(BASE + '/?mock=selfhosted#materials')
        const menu = page.locator('button[aria-controls="material-categories"]')
        if (width === 390) await menu.click()
        const frontEnd = categories.getByRole('button', { name: /^前端/ })
        await expect(frontEnd).toHaveCount(0)
        await categories.getByRole('button', { name: '展开技术开发的子分类' }).click()
        await frontEnd.click()
        if (width === 390) await menu.click()
        await expect(frontEnd).toHaveAttribute('aria-pressed', 'true')
        await page.goto(BASE + '/?mock=selfhosted#materials?category=' + encodeURIComponent('技术开发/前端'))
        await page.reload()
        if (width === 390) await menu.click()
        await expect(frontEnd).toHaveAttribute('aria-pressed', 'true')
        await expect(categories.getByRole('button', { name: '收起技术开发的子分类' })).toHaveAttribute('aria-expanded', 'true')
    })
}
