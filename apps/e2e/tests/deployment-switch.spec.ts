/** D214 同一扩展从自建管理员切到云端普通账号，服务与运营均为隔离夹具。 */
import { chromium, expect, test } from '@playwright/test'
import { startMockOpsServer } from '../../server/test/deployment/mock-ops-http'
import { TESTS_INSTANCE_ID, TESTS_SERVICE_TOKEN } from '../../server/test/deployment/mock-ops'
import {
    AUTH_BASE, EXTENSION_PATH, SECONDARY_BASE, attachFixtureAccount, ensureBlockProxy,
    pointExtensionTo, startAuthServer, startCloudServer, stopServer, withStrayBlock,
} from './fixtures'

test('D214 切换部署清空当前凭据，云端注册后只显示个人订阅', async ({}, testInfo) => {
    const ops = await startMockOpsServer()
    try {
        await startAuthServer()
        await startCloudServer({ url: ops.url, instanceId: TESTS_INSTANCE_ID, serviceToken: TESTS_SERVICE_TOKEN })
        await ensureBlockProxy()
        const ctx = await chromium.launchPersistentContext('', withStrayBlock({
            channel: 'msedge', headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
        }))
        try {
            const worker = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker')
            const popup = await ctx.newPage()
            await popup.goto('chrome-extension://' + new URL(worker.url()).host + '/popup.html')
            await pointExtensionTo(popup, AUTH_BASE)
            await attachFixtureAccount(popup)
            await popup.evaluate(() => chrome.storage.local.set({ favoritesSync: true }))
            await popup.getByLabel('管理插件连接').click()
            await expect(popup.getByText(`自部署 · ${AUTH_BASE}`, { exact: true })).toBeVisible()
            await popup.getByText('切换服务').click()
            await expect(popup.locator('optgroup[label=自部署]')).toHaveCount(1)
            await popup.getByRole('button', { name: '连接官方云' }).click()
            await popup.getByLabel('服务地址', { exact: true }).fill(SECONDARY_BASE)
            await popup.getByRole('button', { name: '测试连接' }).click()
            await expect(popup.getByRole('status')).toContainText('服务可用 · 官方云')
            await popup.screenshot({ path: testInfo.outputPath('extension-switch.png') })
            const next = ctx.waitForEvent('page')
            await popup.getByText('保存并前往管理台').click()
            const web = await next
            await web.waitForURL(url => url.origin === SECONDARY_BASE)
            expect(await worker.evaluate(() => chrome.storage.local.get(
                ['serverUrl', 'token', 'favoritesSync', 'deployment'],
            ))).toEqual({ serverUrl: SECONDARY_BASE, token: '', favoritesSync: false, deployment: 'cloud' })
            await expect(web.getByRole('heading', { name: '登录官方云' })).toBeVisible()
            await web.screenshot({ path: testInfo.outputPath('cloud-login.png') })
            await web.getByRole('button', { name: '注册账号' }).click()
            await expect(web.getByRole('heading', { name: '注册官方云账号' })).toBeVisible()
            await web.screenshot({ path: testInfo.outputPath('cloud-register.png') })
            await expect(web.locator('#login-server-url')).toHaveCount(0)
            await web.locator('#login-username').fill('cloud-member')
            await web.locator('#login-password').fill('fixture-pass-214')
            await web.locator('#login-confirm-password').fill('wrong-fixture-pass')
            await web.getByRole('button', { name: '注册并登录' }).click()
            await expect(web.locator('form').getByRole('alert')).toHaveText('两次输入的密码不一致')
            await web.locator('#login-confirm-password').fill('fixture-pass-214')
            await web.getByRole('button', { name: '注册并登录' }).click()
            await expect.poll(() => worker.evaluate(async self => {
                const cfg = await chrome.storage.local.get(['accountName', 'token', 'serverTokens', 'serverUrl'])
                return cfg.token && cfg.token !== cfg.serverTokens?.[self] && cfg.accountName
            }, AUTH_BASE), { timeout: 15000 }).toBe('cloud-member')
            // 由同一扩展的 worker 使用自动配对后的令牌访问云端。
            const result = await worker.evaluate(async () => {
                const { token, serverUrl } = await chrome.storage.local.get(['token', 'serverUrl'])
                const request = (path: string, body?: unknown) => fetch(serverUrl + '/api/v1/' + path, {
                    method: body ? 'POST' : 'GET',
                    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
                    body: body ? JSON.stringify(body) : undefined,
                })
                const ingest = await request('bookmarks/ingest', {
                    idempotencyKey: 'cloud-ingest-214',
                    items: [{ url: 'https://example.com/cloud-import', title: '导入', folderPath: ['云端'] }],
                })
                const sync = await request('sync/apply', {
                    deviceId: 'cloud-device-214',
                    mutations: [{
                        kind: 'bookmark.create', browserId: 'b1', url: 'https://example.com/cloud-sync',
                        title: '同步', folderPath: ['云端'],
                    }],
                })
                const list = await request('bookmarks')
                return [ingest.ok, sync.ok, (await list.json()).map((item: { title: string }) => item.title).sort()]
            })
            expect(result).toEqual([true, true, ['同步', '导入']])
            await expect(web.getByRole('group', { name: '当前服务：官方云' })).toBeVisible()
            await web.getByRole('link', { name: '用户中心 · cloud-member' }).click()
            await web.getByRole('link', { name: '云服务', exact: true }).click()
            await expect(web).toHaveURL(/#account\/services$/)
            await expect(web.getByText('官方模型：', { exact: false })).toBeVisible()
            await web.screenshot({ path: testInfo.outputPath('cloud-account.png') })
            await web.goto(SECONDARY_BASE + '/#settings/data')
            await expect(web.getByText('快照存储', { exact: true })).toBeVisible()
            await expect(web.locator('dd').filter({ hasText: /^0 MB$/ })).toBeVisible()
            await expect(web.getByText('SQLite 数据库', { exact: true })).toHaveCount(0)
            await web.screenshot({ path: testInfo.outputPath('cloud-storage.png') })
            await expect(web.getByRole('button', { name: '系统管理', exact: true })).toHaveCount(0)
            await expect.poll(() => ops.ops.calls.some(call => call.method === 'getEntitlement')).toBe(true)
        } finally {
            await ctx.close()
        }
    } finally {
        stopServer()
        await ops.close()
    }
})
