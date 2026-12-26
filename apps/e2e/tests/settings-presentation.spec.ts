import { expect, test } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(() => startServer())
test.afterAll(() => stopServer())

test('窄屏偏好使用键盘连续切换，保存后仍聚焦当前选项', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(BASE + '/?mock=selfhosted#settings/notify')
    const nav = page.getByRole('navigation', { name: '设置分类' })
    for (const button of await nav.getByRole('button').all()) {
        await expect(button).toHaveCSS('font-size', '13px')
    }
    await expect(nav.getByRole('button', { name: '通知偏好' })).toHaveAttribute('aria-current', 'page')
    const toast = page.getByRole('radio', { name: /轻提示/ })
    const silent = page.getByRole('radio', { name: /静默/ })
    await expect(toast).toBeChecked()
    const row = toast.locator('xpath=ancestor::label')
    const title = row.locator('.list-title')
    await expect(title).toHaveCSS('font-size', '14px')
    await expect(title).toHaveCSS('font-weight', '600')
    await row.hover()
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(row.locator('.settings-help')).toHaveCSS('font-weight', '400')
    await expect(title).toHaveCSS('font-weight', '600')
    await toast.press('ArrowDown')
    await expect(silent).toBeChecked()
    await expect(silent).toBeEnabled()
    await expect(silent).toBeFocused()
    await expect(title).toHaveCSS('font-weight', '500')
    await expect(silent.locator('xpath=ancestor::label').locator('.list-title')).toHaveCSS('font-weight', '600')
    await expect(title).toHaveCSS('font-size', '14px')
    const focused = silent.locator('xpath=ancestor::label')
    await expect(focused).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(focused).toHaveCSS('outline-style', 'solid')
    await page.keyboard.press('ArrowUp')
    await expect(toast).toBeChecked()
    await expect(toast).toBeEnabled()
    await expect(toast).toBeFocused()
})

for (const width of [390, 1280]) {
    for (const sub of ['notify', 'materials']) {
        test(`偏好选项与子页标题对齐（${sub}，${width}px）`, async ({ page }) => {
            await page.setViewportSize({ width, height: 844 })
            await page.goto(BASE + '/?mock=selfhosted#settings/' + sub)
            const group = page.getByRole('group').filter({ has: page.getByRole('radio') })
            await expect(group).toBeVisible()
            const bounds = await page.locator('#settings-subtitle').boundingBox()
            if (!bounds) throw new Error('找不到子页标题')
            const right = bounds.x + bounds.width
            for (const selector of ['.list-title', '.settings-help', 'input', '[aria-hidden]']) {
                const elements = group.locator(selector)
                expect(await elements.count()).toBeGreaterThan(0)
                for (const element of await elements.all()) {
                    const box = await element.boundingBox()
                    if (!box) throw new Error('选项元素不可见：' + selector)
                    if (selector !== 'input') expect(box.x).toBeCloseTo(bounds.x)
                    if (selector === 'input' || selector === '[aria-hidden]') {
                        expect(box.x + box.width).toBeCloseTo(right)
                    }
                }
            }
        })
    }
}

test('隐私清单删除末页唯一条目后返回有效页码', async ({ page }) => {
    const api = BASE + '/api/v1/privacy/rules'
    const before = await page.request.get(api)
    expect(before.ok()).toBeTruthy()
    const { patterns } = (await before.json()) as { patterns: string[] }
    const additions = Array.from({ length: 11 - (patterns.length % 10) }, (_, i) => `zz-settings-${i}.example`)
    const seeded = await page.request.post(api, { data: { add: additions } })
    expect(seeded.ok()).toBeTruthy()

    await page.goto(BASE + '/#settings/privacy')
    const pager = page.getByRole('navigation', { name: '隐私域名分页' })
    const last = Math.ceil((patterns.length + additions.length) / 10)
    await pager.getByRole('button', { name: `第 ${last} 页`, exact: true }).click()
    const rows = page.getByRole('list', { name: '隐私域名' }).getByRole('listitem')
    await expect(rows).toHaveCount(1)
    await rows.getByRole('button', { name: /移除 zz-settings-/ }).click()
    await page.getByRole('dialog').getByRole('button', { name: '移除并清理存量' }).click()
    await expect(pager).toContainText(`第 ${last - 1} / ${last - 1} 页`)
    await expect(rows).toHaveCount(10)
})

test('读取失败可重试，保存失败后文字强调跟随已保存的偏好', async ({ page }) => {
    let canRead = false
    await page.route('**/api/v1/settings/prefs', route => {
        if (!canRead || route.request().method() === 'PATCH') {
            return route.fulfill({ status: 503, json: { error: '暂时不可用' } })
        }
        return route.fulfill({ json: { notifyStyle: 'silent' } })
    })
    await page.goto(BASE + '/#settings/notify')
    const alert = page.getByRole('alert').filter({ hasText: '无法读取通知方式' })
    await expect(alert).toBeVisible()
    await expect(page.getByRole('radio')).toHaveCount(0)
    canRead = true
    await alert.getByRole('button', { name: '重试' }).click()
    const silent = page.getByRole('radio', { name: /静默/ })
    await expect(silent).toBeChecked()
    await page.getByRole('radio', { name: /轻提示/ }).click()
    await expect(silent).toBeChecked()
    await expect(silent.locator('xpath=ancestor::label').locator('.list-title')).toHaveCSS('font-size', '14px')
})
