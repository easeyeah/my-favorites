import { test, expect } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(() => startServer())
test.afterAll(() => stopServer())

test('个人安全记录的行反馈、分页与失败重试', async ({ page }) => {
    let fail = false
    const events = Array.from({ length: 23 }, (_, id) => ({
        eventId: `test:${id}`, kind: id === 0 ? 'future.event' : 'password.changed',
        detail: `测试操作 ${id + 1}`, source: '本机', created_at: new Date().toISOString(),
    }))
    await page.route('**/api/v1/audit?**', route => {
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
    await page.goto(`${BASE}/#settings/account`)
    const list = page.getByRole('list', { name: '操作日志列表' })
    await expect(list.getByText('其他操作')).toBeVisible()
    await expect(list.getByText('修改密码').first()).toBeVisible()
    const row = list.locator('.data-row').first()
    await row.hover()
    await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(row).toHaveCSS('font-weight', '500')
    const pager = page.getByRole('navigation', { name: '操作日志分页' })
    await expect(pager.getByRole('button', { name: '上一页' })).toBeDisabled()
    await pager.getByRole('button', { name: '第 3 页' }).click()
    await expect(list.locator('li')).toHaveCount(3)
    await expect(pager.getByRole('button', { name: '下一页' })).toBeDisabled()
    fail = true
    await page.getByRole('button', { name: '刷新', exact: true }).click()
    await expect(page.getByRole('alert')).toContainText('操作日志加载失败')
    await page.getByRole('button', { name: '重试' }).click()
    await expect(pager).toContainText('共 23 条 · 第 1 / 3 页 · 每页 10 条')
})
