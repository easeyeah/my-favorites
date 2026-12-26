import { test, expect } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(() => startServer())
test.afterAll(() => stopServer())

test('个人安全记录合并展示重复登录，保留详情、分页与失败重试', async ({ page }) => {
    let fail = false
    let requests = 0
    let sessionRequests = 0
    const timestamp = new Date().toISOString()
    const events = Array.from({ length: 23 }, (_, id) => ({
        eventId: `test:${id}`,
        kind: id < 3 ? 'auth.login' : id === 3 ? 'auth.failed' : id === 4 ? 'future.event' : 'password.changed',
        detail: id < 3 ? '登录成功（device）' : `测试操作 ${id + 1}`,
        source: id === 2 ? '::ffff:192.0.2.2' : '::ffff:192.0.2.1',
        created_at: timestamp,
    }))
    await page.route('**/api/v1/auth/tokens', route => {
        sessionRequests++
        return route.continue()
    })
    await page.route('**/api/v1/audit?**', route => {
        requests++
        const query = new URL(route.request().url()).searchParams
        expect(query.get('scope')).toBe('personal')
        if (fail) {
            fail = false
            return route.fulfill({ status: 500, json: {} })
        }
        const current = Number(query.get('page'))
        const size = Number(query.get('limit'))
        return route.fulfill({ json: {
            events: events.slice((current - 1) * size, current * size), total: events.length,
            page: current, pageSize: size, totalPages: Math.ceil(events.length / size),
        } })
    })
    await page.goto(`${BASE}/#account`)
    const list = page.getByRole('list', { name: '操作日志列表' })
    await expect(list).toBeHidden()
    expect(requests).toBe(0)
    await page.getByRole('link', { name: '个人安全记录', exact: true }).click()
    await expect(page).toHaveURL(/#account\/activity$/)
    await expect(page.getByRole('heading', { name: '个人安全记录', exact: true })).toBeFocused()
    await expect(page.getByRole('list', { name: '登录会话列表' })).toBeHidden()
    await expect(list.getByText('其他操作', { exact: true })).toBeVisible()
    await expect(list.getByText('登录失败', { exact: true })).toBeVisible()
    await expect(list.getByText('修改密码', { exact: true }).first()).toBeVisible()
    await expect(list.getByRole('listitem')).toHaveCount(9)
    const row = list.locator('.data-row').first()
    await expect(row).toContainText('2 次')
    await expect(row.getByText('来源 192.0.2.1')).toHaveCount(2)
    await expect(row.getByText('来源 192.0.2.1').first()).toBeHidden()
    await row.locator('summary').focus()
    await page.keyboard.press('Enter')
    await expect(row.getByText('来源 192.0.2.1').first()).toBeVisible()
    await row.hover()
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(row).toHaveCSS('font-weight', '500')
    await expect(row.getByText('来源 192.0.2.1').first()).toHaveCSS('font-weight', '400')

    await page.setViewportSize({ width: 390, height: 844 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await page.screenshot({ path: 'test-results/account-security-activity.png', fullPage: true })
    const pager = page.getByRole('navigation', { name: '操作日志分页' })
    await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled()
    await pager.getByRole('button', { name: '第 3 页' }).click()
    await expect(list.getByRole('listitem')).toHaveCount(3)
    await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
    fail = true
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('操作日志加载失败')
    await page.getByRole('button', { name: '重试' }).click()
    await expect(pager).toContainText('共 23 条 · 第 1 / 3 页 · 每页 10 条')
    expect(sessionRequests).toBe(0)
    await page.goBack()
    await expect(page.getByRole('link', { name: '个人安全记录', exact: true })).toBeVisible()
    await expect(list).toBeHidden()
})
