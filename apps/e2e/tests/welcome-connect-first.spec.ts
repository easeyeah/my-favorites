import { test, expect, chromium, type BrowserContext } from '@playwright/test'
import { AUTH_BASE, EXTENSION_PATH, FIXTURE_ADMIN, startAuthServer, stopServer, withStrayBlock } from './fixtures'

let adminToken = ''
let context: BrowserContext

test.beforeAll(async () => {
    await startAuthServer()
    const r = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...FIXTURE_ADMIN, label: 'extension' }),
    })
    adminToken = ((await r.json()) as { token: string }).token
})

test.afterAll(async () => {
    await context?.close()
    stopServer()
})

test('D242 未连接只做连接，连上后进入管理台', async () => {
    context = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
            viewport: { width: 1024, height: 900 },
        }),
    )
    let sw = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    for (let i = 0; i < 120 && !sw; i++) {
        await new Promise(r => setTimeout(r, 500))
        sw = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    }
    const extId = new URL(sw!.url()).host
    const page = await context.newPage()
    await page.goto(`chrome-extension://${extId}/welcome.html`)
    await page.waitForLoadState()
    await expect(page.getByRole('button', { name: '连接服务' })).toBeVisible()
    await expect(page.getByText('直接读取浏览器书签')).toHaveCount(0)
    await expect(page.getByText('导入范围')).toHaveCount(0)

    await page.evaluate(cfg => new Promise<void>(resolve => chrome.storage.local.set(cfg, () => resolve())), {
        serverUrl: AUTH_BASE,
        activeServer: AUTH_BASE,
        token: adminToken,
        servers: [{ url: AUTH_BASE, label: 'e2e', mode: 'self' }],
    })
    const opened = context.waitForEvent('page')
    await page.reload()
    await expect(page.getByRole('button', { name: '打开管理台' })).toBeVisible()
    const admin = await opened
    await expect(admin).toHaveURL(new RegExp(AUTH_BASE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
}, 90_000)
