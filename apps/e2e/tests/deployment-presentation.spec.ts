import { expect, test } from '@playwright/test'
import { AUTH_BASE, BASE, FIXTURE_ADMIN, startAuthServer, startSetupServer, startServer, stopServer } from './fixtures'

const bootstrapFixture = 'd219-setup-fixture-only'

test.afterEach(() => stopServer())

test('自部署首次初始化、账号及实例存储使用同一身份', async ({ page }, info) => {
    await startSetupServer(bootstrapFixture)
    await page.goto(BASE)
    await expect(page.getByRole('heading', { name: '初始化自部署实例' })).toBeVisible()
    await expect(page.locator('#login-password')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '注册账号' })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('selfhosted-setup.png') })
    await page.getByRole('button', { name: '初始化自部署实例' }).click()
    await page.locator('#setup-token').fill('wrong-fixture-token')
    await page.locator('#setup-password').fill('deployment-fixture-pass')
    await page.getByRole('button', { name: '完成初始化并登录' }).click()
    await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('请核对部署引导凭据。')
    await page.locator('#setup-token').fill(bootstrapFixture)
    await page.getByRole('button', { name: '完成初始化并登录' }).click()
    await page.getByRole('button', { name: '当前服务：自部署' }).click()
    await expect(page.getByText('存储、备份和升级由你管理。', { exact: false })).toBeVisible()
    await expect(page.getByText('订阅与余额', { exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('selfhosted-account.png') })
    await page.getByRole('button', { name: '数据管理', exact: true }).click()
    await expect(page.getByText('SQLite 数据库', { exact: true })).toBeVisible()
    await page.screenshot({ path: info.outputPath('selfhosted-storage.png') })
})

test('切换登录地址后立即清空输入并忽略旧服务迟到的探测', async ({ page }) => {
    await startAuthServer()
    await page.goto(AUTH_BASE)
    await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
    const address = page.locator('#login-server-url')
    const username = page.locator('#login-username')
    const password = page.locator('#login-password')
    await username.fill('admin')
    await password.fill('deployment-fixture-pass')

    let release!: () => void
    const releaseProbe = new Promise<void>(resolve => { release = resolve })
    await page.route(`${AUTH_BASE}/delayed/healthz`, async route => {
        await releaseProbe
        await route.fulfill({ json: { ok: true, deployment: 'cloud', capabilities: { register: true, setup: false } } })
    })
    try {
        await address.fill(`${AUTH_BASE}/delayed`)
        await expect(password).toHaveCount(0)
        const pending = page.waitForRequest(`${AUTH_BASE}/delayed/healthz`)
        await address.press('Tab')
        await pending
        await address.fill(AUTH_BASE)
        await address.press('Tab')
        await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
        await expect(username).toHaveValue('')
        await expect(password).toHaveValue('')
        const response = page.waitForResponse(`${AUTH_BASE}/delayed/healthz`)
        release()
        await response
        await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
        await expect(page.getByRole('button', { name: '注册账号' })).toHaveCount(0)
    } finally {
        release()
    }
})

test('窄屏登录提示简洁，演示无需真实凭据，退出后可正常登录', async ({ page }, info) => {
    await startAuthServer()
    await page.setViewportSize({ width: 360, height: 740 })
    await page.goto(AUTH_BASE + '/#settings/browser?pair=1')
    await expect(page.getByText('登录后连接当前浏览器，同步保持关闭。')).toBeVisible()
    await page.goto(AUTH_BASE)
    await expect(page.getByText('登录后连接当前浏览器，同步保持关闭。')).toHaveCount(0)
    const demoLink = page.getByRole('link', { name: '体验演示' })
    await expect(demoLink).toHaveCount(1)
    await expect(page.getByRole('checkbox')).toHaveCount(1)
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeDisabled()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: info.outputPath('login-mobile.png') })
    const realRequests: string[] = []
    const watch = (request: { url(): string }) => {
        if (/^\/(api\/v1\/|auth\/|healthz$)/.test(new URL(request.url()).pathname)) realRequests.push(request.url())
    }
    page.on('request', watch)
    await demoLink.click()
    await expect(page.getByText(/浏览器内存中的虚构样例/)).toBeVisible()
    expect(realRequests).toEqual([])
    page.off('request', watch)
    await page.getByRole('button', { name: '退出演示' }).click()
    await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
    const password = page.getByLabel('密码', { exact: true })
    await page.getByLabel('用户名', { exact: true }).fill(FIXTURE_ADMIN.username)
    await password.fill('incorrect-fixture-pass')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.locator('form').getByRole('alert')).toHaveText('用户名或密码不正确。')
    await page.screenshot({ path: info.outputPath('login-error-mobile.png') })
    await page.getByLabel('用户名', { exact: true }).fill('')
    await password.fill(FIXTURE_ADMIN.password)
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await expect(page.getByRole('button', { name: '当前服务：自部署' })).toBeVisible()
})

test('改到不可用地址时只显示一条连接错误，修正后恢复登录', async ({ page }) => {
    await startAuthServer()
    await page.goto(AUTH_BASE)
    await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
    await page.route(AUTH_BASE + '/unavailable/healthz', route => route.fulfill({ status: 503 }))
    const address = page.getByLabel('服务端地址')
    await address.fill(AUTH_BASE + '/unavailable')
    await address.press('Tab')
    await expect(page.getByRole('alert')).toHaveText('连接失败，请核对地址。')
    await expect(page.getByRole('button', { name: '检查连接' })).toBeEnabled()
    await expect(page.getByLabel('密码', { exact: true })).toHaveCount(0)
    await address.fill(AUTH_BASE)
    await address.press('Tab')
    await expect(page.getByRole('heading', { name: '登录自部署实例' })).toBeVisible()
    await expect(page.getByRole('alert')).toHaveCount(0)
})

test('窄屏演示可区分自部署、官方云及到期只读，并保留导出路径', async ({ page }, info) => {
    await startServer()
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(BASE + '/?mock=selfhosted#settings/account')
    await expect(page.getByRole('button', { name: '当前服务：自部署' })).toBeVisible()
    await expect(page.getByText('订阅与余额', { exact: true })).toHaveCount(0)
    await page.goto(BASE + '/?mock=cloud#settings/account')
    await expect(page.getByText('云 Pro', { exact: true })).toBeVisible()
    await page.goto(BASE + '/?mock=cloud-expired#bookmarks')
    const exportLink = page.getByRole('link', { name: '前往导出' })
    await expect(exportLink).toBeVisible()
    await page.screenshot({ path: info.outputPath('cloud-expired-mobile.png') })
    await exportLink.click()
    await expect(page.getByRole('button', { name: '导出 JSON' })).toBeVisible()
})
