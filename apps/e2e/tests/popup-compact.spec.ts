import { chromium, expect, test } from '@playwright/test'
import path from 'node:path'

const extension = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../extension/.output/chrome-mv3')

// 隔离配置和模拟接口。只验证 popup 发出的消息，不写浏览器书签或真实服务。
test('紧凑弹窗按需展开，保留手选、备注、隐私和新建确认', async ({}, testInfo) => {
    const context = await chromium.launchPersistentContext('', {
        channel: 'msedge', headless: true, viewport: { width: 336, height: 570 },
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`,
            '--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>'],
    })
    try {
        const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
        const base = 'http://127.0.0.1:3007'
        await sw.evaluate(instance => chrome.storage.local.set({
            serverUrl: instance, token: "mock-extension", ['privacyRules:' + instance]: {
                rules: { patterns: ['localhost'], revision: 1 }, syncedAt: Date.now(), instance,
            },
        }), base)
        const page = await context.newPage()
        await page.route('**/api/v1/**', route => route.fulfill({
            json: route.request().url().endsWith('/folders') ?
                [
                    { id: 'a', name: '开发工具', parent_id: 'tools' },
                    { id: 'b', name: '文档' },
                    { id: 'bar', name: '收藏夹栏' },
                    { id: 'tools', name: '效率工具', parent_id: 'bar' },
                    { id: 'mobile', name: '移动收藏夹' },
                    { id: 'other', name: '开发工具', parent_id: 'mobile' },
                    { id: 'deep', name: '长期项目与历史资料'.repeat(4), parent_id: 'tools' },
                    { id: 'orphan', name: '上级暂不可用', parent_id: 'absent' },
                    { id: 'cycle', name: '自引用', parent_id: 'cycle' },
                    { id: 'last', name: 'API / SDK', parent_id: 'deep' },
                ] : { items: [] },
        }))
        await page.addInitScript(() => {
            const api = chrome as unknown as {
                tabs: { query: () => Promise<unknown> }
                runtime: { sendMessage: (message: { type: string }) => Promise<unknown> }
            }
            api.tabs.query = async () => [{
                url: location.search === '?private' ? 'https://localhost/' : 'https://example.org/',
                title: location.search ? '长标题'.repeat(50) : 'Karakeep – The Bookmark Everything App',
            }]
            api.runtime.sendMessage = async message => {
                if (message.type !== 'popup-suggest') {
                    document.body.dataset.save = JSON.stringify(message)
                    return { saved: true }
                }
                document.body.dataset.requested = 'true'
                if (location.search === '?delay') await new Promise<void>(resolve =>
                    window.addEventListener('release', () => resolve(), { once: true }))
                return { suggest: {
                    source: 'llm', folderId: 'a', confidence: 0.9,
                    candidates: [{ folderId: 'a', name: '开发工具', path: ['开发工具'], reason: '开发接口', confidence: 0.9 }],
                    newCategorySuggestions: ['搜索接口'],
                } }
            }
        })
        const url = `chrome-extension://${new URL(sw.url()).host}/popup.html`
        const destination = page.locator('.destination')
        await page.goto(url)
        await expect(destination).toContainText('开发工具')
        await expect(destination).toContainText('书签库 / 收藏夹栏 / 效率工具')
        await expect(destination).toHaveAttribute('title', '书签库 / 收藏夹栏 / 效率工具 / 开发工具')
        const capture = async (name: string) => {
            await page.evaluate(() => document.fonts.ready)
            await page.locator('main').screenshot({ path: testInfo.outputPath(name + '.png') })
        }
        await capture('nested')
        await destination.click()
        await page.getByRole('searchbox').fill('开发工具')
        await expect(page.locator('.option').last()).toContainText('新建「开发工具」')
        await capture('picker')
        await page.locator('.option[title="书签库 / 移动收藏夹 / 开发工具"]').click()
        await expect(destination).toContainText('书签库 / 移动收藏夹')
        await destination.click()
        await expect(page.locator('.option').filter({ hasText: '上级暂不可用' })).toContainText('已有目录')
        await expect(page.locator('.option').filter({ hasText: '自引用' })).not.toContainText('顶层目录')
        await page.getByText('API / SDK', { exact: true }).click()
        await expect(destination).toHaveAttribute('title', /长期项目.* \/ API \/ SDK$/)
        await expect(destination).toContainText('API / SDK')
        await capture('deep')
        await destination.click()
        await page.getByText('移动收藏夹', { exact: true }).click()
        await expect(destination).toContainText('书签库 · 顶层目录')
        await expect(destination).not.toContainText('新建')
        await capture('root')
        await expect(page.getByText('开发接口')).toHaveCount(0)
        expect((await page.locator('main').boundingBox())!.height).toBeLessThan(300)
        await destination.click()
        await expect(page.getByText('开发接口')).toBeVisible()
        await page.getByText('新建「搜索接口」').click()
        await expect(page.getByRole('button', { name: '新建并收藏' })).toBeEnabled()
        await expect(destination).not.toContainText('书签库')
        await capture('new')
        await destination.click()
        await page.getByRole('searchbox').fill('笔记')
        await page.getByText('新建「笔记」').click()
        await expect(destination).toContainText('笔记')
        await page.goto(url + '?delay')
        await expect(destination).toContainText('推荐中')
        await destination.click()
        await page.getByText('文档', { exact: true }).click()
        await page.evaluate(() => window.dispatchEvent(new Event('release')))
        await destination.click()
        await expect(page.getByText('开发接口')).toBeVisible()
        await expect(destination).toContainText('文档')
        await page.goto(url + '?private')
        await expect(page.getByText(/仅存网址/)).toBeVisible()
        await expect(page.getByRole('switch')).toHaveCount(0)
        await expect(page.getByRole('button', { name: '收藏', exact: true })).toBeDisabled()
        await expect(page.locator('body')).not.toHaveAttribute('data-requested', 'true')
        await destination.click()
        await page.getByText('文档', { exact: true }).click()
        await expect(page.getByRole('button', { name: '收藏', exact: true })).toBeEnabled()
        await page.goto(url)
        await expect(destination).toContainText('开发工具')
        await destination.click()
        await page.getByText('收纳盒', { exact: true }).click()
        await expect(page.getByRole('switch')).not.toBeChecked()
        await page.getByRole('button', { name: '备注' }).click()
        await page.getByRole('textbox').fill('收藏备注')
        await page.evaluate(() => { window.close = () => {} })
        await page.getByRole('button', { name: '收藏', exact: true }).click()
        await expect(page.locator('body')).toHaveAttribute('data-save', /收藏备注/)
    } finally {
        await context.close()
    }
})
