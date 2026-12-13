/** 服务端浏览器功能测试：导航站渲染、搜索、XSS 回归 */
import { expect, test } from '@playwright/test'
import { afterAll, beforeAll } from '@playwright/test'
import { BASE, seedViaApi, startServer, stopServer } from './fixtures'

let slug: string

test.beforeAll(async () => {
    await startServer()
    slug = (await seedViaApi()).slug
})
test.afterAll(() => stopServer())

test('导航站公开页：宫格渲染 + 常用行 + 水印 + 深浅色样式', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}`)
    await expect(page).toHaveTitle(/我的导航站/)
    await expect(page.locator('h2', { hasText: '开发' })).toBeVisible()
    // D164 两档粒度：常用行磁贴 + 分组宫格卡各渲染一份
    await expect(page.locator('a.card', { hasText: 'GitHub 主页' }).first()).toBeVisible()
    await expect(page.locator('a.card', { hasText: 'MDN 文档' }).first()).toBeVisible()
    await expect(page.locator('footer', { hasText: 'my-favorites' })).toBeVisible()
    // 响应式宫格布局存在
    const gridDisplay = await page
        .locator('div.grid')
        .first()
        .evaluate(el => getComputedStyle(el).display)
    expect(gridDisplay).toBe('grid')
})

test('导航站搜索框：即时过滤命中留在本页；零命中回车跳外搜引擎（D164）', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}`)
    await page.fill('#q', 'GitHub')
    // 即时过滤：不命中组隐藏、命中组可见（零请求）；分组序 = 自然序（开发 g1 / 娱乐 g2）
    await expect(page.locator('#g2')).toBeHidden()
    await expect(page.locator('#g1')).toBeVisible()
    await page.press('#q', 'Enter')
    // 有命中 → 留在本页（过滤即结果，不跳站内搜索页）
    expect(new URL(page.url()).pathname).toBe(`/s/${slug}`)
    // Esc 清空恢复
    await page.press('#q', 'Escape')
    await expect(page.locator('a.card', { hasText: 'MDN 文档' }).first()).toBeVisible()
    // 零命中回车 → 跳所选外搜引擎（拦截真实导航）
    await page.route('**/www.bing.com/**', route => route.fulfill({ status: 200, body: 'engine' }))
    await page.fill('#q', '绝不匹配的词xyzq')
    await page.press('#q', 'Enter')
    await page.waitForURL(/www\.bing\.com\/search\?q=/)
})

test('导航站搜索结果页（无 JS form 降级路径）：本站集合内结果 + 外搜兜底链接（D164）', async ({ page }) => {
    const res = await page.goto(`${BASE}/s/${slug}/search?q=${encodeURIComponent('MDN')}`)
    expect(res?.status()).toBe(200)
    await expect(page.locator('li a', { hasText: 'MDN 文档' })).toBeVisible()
    await expect(page.locator('a.ext', { hasText: '必应' })).toBeVisible()
})

test('XSS 回归：搜索词注入不执行（review P0 修复）', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}/search?q=${encodeURIComponent('<script>window.__xss=1</script>')}`)
    const injected = await page.evaluate(() => (window as { __xss?: number }).__xss)
    expect(injected).toBeUndefined()
    // 且原文被转义显示
    await expect(page.locator('h1')).toContainText('<script>')
})

test('healthz 与 stats', async ({ request }) => {
    const health = await request.get(`${BASE}/healthz`)
    expect((await health.json())['ok']).toBe(true)
    const stats = await request.get(`${BASE}/api/v1/stats`)
    const body = (await stats.json()) as { total: number }
    expect(body.total).toBeGreaterThanOrEqual(3)
})
