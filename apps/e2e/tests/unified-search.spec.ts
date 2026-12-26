/**
 * D175 统一检索 E2E：隔离 fixture；API 契约 + 管理台 ⌘K 面板；不碰真实库。
 */
import { test, expect, chromium } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

test('统一检索 API：资料主目标 + 旧 /search 不含已转资料', async () => {
    const ingest = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: `d175-${Date.now()}`,
            items: [
                { url: `https://example.com/d175-${Date.now()}`, title: '从零构建 E2E 资料', folderPath: ['阅读'] },
            ],
        }),
    })
    expect(ingest.status).toBe(200)
    const bms = (await (await fetch(`${BASE}/api/v1/bookmarks`)).json()) as Array<{ id: string; title: string }>
    const bm = bms.find(b => b.title.includes('从零构建 E2E'))!
    expect(bm).toBeTruthy()

    await fetch(`${BASE}/api/v1/content/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bookmarkId: bm.id, l2Text: '从零构建 E2E 正文独有句。'.repeat(80) }),
    })
    const conv = await fetch(`${BASE}/api/v1/materials/convert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bookmarkId: bm.id }),
    })
    expect(conv.ok, await conv.text()).toBe(true)
    const unified = (await (
        await fetch(`${BASE}/api/v1/search/unified?q=${encodeURIComponent('从零构建 E2E')}`)
    ).json()) as {
        total: number
        results: Array<{ primary: { type: string; id: string }; title: string }>
    }
    expect(unified.total).toBeGreaterThanOrEqual(1)
    expect(unified.results[0]?.title).toContain('从零构建')

    const legacy = (await (await fetch(`${BASE}/api/v1/search?q=${encodeURIComponent('从零构建 E2E')}`)).json()) as {
        results: Array<{ id: string }>
    }
    {
        expect(legacy.results.every(r => r.id !== bm.id)).toBe(true)
        expect(unified.results.some(r => r.primary.type === 'material')).toBe(true)
    }
})

test('管理台 ⌘K 打开统一检索面板并可 Esc 关闭', async () => {
    const browser = await chromium.launch({ channel: 'msedge' }).catch(() => chromium.launch())
    const context = await browser.newContext()
    const page = await context.newPage()
    try {
        await page.goto(`${BASE}/#overview`)
        await page.waitForTimeout(800)
        const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
        await page.keyboard.press(`${mod}+KeyK`)
        const dialog = page.getByRole('dialog', { name: '全局搜索' })
        await expect(dialog).toBeVisible({ timeout: 8000 })
        await dialog.locator('input').fill('从零构建')
        await expect(dialog.getByText(/在书签库中搜索/)).toBeVisible({ timeout: 8000 })
        await expect(dialog.locator('.data-row').first()).toContainText('从零构建')
        await dialog.locator('input').press('Enter')
        await expect(page.locator('article')).toContainText('正文独有句')
        await page.goBack()
        await page.keyboard.press(`${mod}+KeyK`)
        await expect(dialog).toBeVisible()
        await page.keyboard.press('Escape')
        await expect(dialog).toHaveCount(0)
    } finally {
        await context.close()
        await browser.close()
    }
})

const post = async (path: string, body: unknown) => {
    const res = await fetch(BASE + '/api/v1/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    expect(res.ok).toBe(true)
}
test('改词、键盘、分页、无模型、离线与跨标签页撤权', async ({ page, context }) => {
    const items = Array.from({ length: 23 }, (_, i) => ({
        url: 'https://example.org/probe-' + i,
        title: 'QuickProbe' + i,
        folderPath: ['检索树', '样本'],
    }))
    await post('bookmarks/ingest', { idempotencyKey: 'quick-' + Date.now(), items })
    await page.goto(BASE + '/#overview')
    await page.getByTitle('全局搜索', { exact: false }).click()
    const dialog = page.getByRole('dialog', { name: '全局搜索' })
    const input = dialog.locator('input')
    const rows = dialog.locator('.data-row')
    await input.fill('QuickProbe1')
    await expect(rows.first()).toContainText('QuickProbe1')
    await input.fill('QuickProbe20')
    await input.press('Enter')
    await expect(rows.first()).toContainText('QuickProbe20')
    expect(context.pages()).toHaveLength(1)
    await input.fill('QuickProbe')
    await expect(rows).toHaveCount(10)
    await dialog.getByRole('button', { name: '第 3 页' }).click()
    await expect(rows).toHaveCount(3)
    await dialog.getByText('语义', { exact: true }).click()
    await expect(dialog).toContainText('语义不可用')
    await expect(rows).toHaveCount(10)
    await input.press('ArrowDown')
    await expect(rows.nth(1).locator('.list-title')).toHaveAttribute('data-current', 'true')
    await context.setOffline(true)
    await input.fill('networkProbe')
    await expect(dialog).toContainText('搜索失败')
    await context.setOffline(false)
    const other = await context.newPage()
    await other.goto(BASE + '/#overview')
    await other.evaluate(() => localStorage.setItem('mf-show-private', '1'))
    await page.route('**/search/unified?*', async route => {
        const priv = route.request().headers()['x-mf-private'] === '1'
        const q = new URL(route.request().url()).searchParams.get('q')!
        if (q === 'SlowProbe' && priv) await new Promise(r => setTimeout(r, 700))
        await route.fulfill({
            json: {
                q,
                page: 1,
                pageSize: 10,
                total: priv ? 77 : 0,
                mode: 'fulltext',
                index: { pending: 0, ready: 0, failed: 0, skipped: 0, status: 'idle' },
                results: priv
                    ? [
                          {
                              id: 'private',
                              title: 'SecretProbe',
                              snippet: 'PrivateText',
                              isPrivate: true,
                              type: 'bookmark',
                              primary: { type: 'bookmark', id: 'p' },
                              targets: [],
                              hitField: 'body',
                          },
                      ]
                    : [],
            },
        })
    })
    await input.fill('VisibleProbe')
    await expect(dialog).toContainText('PrivateText')
    await input.fill('SlowProbe')
    await page.waitForRequest('**/search/unified?q=SlowProbe*')
    await other.evaluate(() => localStorage.setItem('mf-show-private', '0'))
    await expect(dialog).toContainText('没有匹配')
    await page.waitForTimeout(750)
    await expect(dialog).not.toContainText(/SecretProbe|PrivateText|77 条/)
})

test('多份快照选择实际版本，打开净化页', async ({ page, context }) => {
    await post('bookmarks/ingest', {
        idempotencyKey: 'mhtml-' + Date.now(),
        items: [{ url: 'https://example.org/snap', title: 'VersionProbe', folderPath: ['快照目录'] }],
    })
    const result = await (await fetch(BASE + '/api/v1/search/unified?q=VersionProbe')).json()
    const id = result.results[0].primary.id
    for (const version of ['FirstVersion', 'SecondVersion']) {
        const body = [
            'MIME-Version: 1.0',
            'Content-Type: multipart/related; boundary="archive"',
            '',
            '--archive',
            'Content-Type: text/html; charset=utf-8',
            'Content-Location: https://archive.example.org/page',
            '',
            '<html><head><link rel="stylesheet" href="style/main.css"></head><body>',
            '<h1>SnapshotPhrase ' + version + '</h1><img src="cid:cover"><img src="missing.png">',
            '</body></html>',
            '--archive',
            'Content-Type: text/css',
            'Content-Location: https://archive.example.org/style/main.css',
            '',
            'h1 {color: rgb(11, 22, 33);background-image: url(../cover.png)}',
            '--archive',
            'Content-Type: image/png',
            'Content-Location: https://archive.example.org/cover.png',
            'Content-ID: <cover>',
            'Content-Transfer-Encoding: base64',
            '',
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lV8AAAAASUVORK5CYII=',
            '--archive--',
        ].join('\r\n')
        const res = await fetch(BASE + '/api/v1/snapshots?bookmarkId=' + id, { method: 'POST', body })
        expect(res.status).toBe(201)
    }
    await expect
        .poll(async () => (await (await fetch(BASE + '/api/v1/search/unified?q=SnapshotPhrase')).json()).index.ready)
        .toBeGreaterThanOrEqual(2)
    await page.goto(BASE + '/#overview')
    await page.getByTitle('全局搜索', { exact: false }).click()
    const dialog = page.getByRole('dialog', { name: '全局搜索' })
    await dialog.locator('input').fill('SnapshotPhrase')
    const versions = dialog.getByRole('button', { name: /^快照 / })
    await expect(versions).toHaveCount(2)
    const external: string[] = []
    await context.route('https://archive.example.org/**', route => {
        external.push(route.request().url())
        return route.abort()
    })
    const popup = context.waitForEvent('page')
    await versions.last().click()
    const view = await popup
    const content = view.frameLocator('iframe[title="快照内容"]')
    await expect(content.locator('h1')).toHaveText('SnapshotPhrase FirstVersion')
    await expect(content.locator('h1')).toHaveCSS('color', 'rgb(11, 22, 33)')
    await expect(content.locator('h1')).toHaveCSS('background-image', /data:image\/png/)
    await expect.poll(() => content.locator('img').first().evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1)
    await expect(content.locator('script')).toHaveCount(0)
    expect(external).toEqual([])
})

test('同名目录按完整路径直达，原网址打开及索引失败重试', async ({ page, context }) => {
    const url = 'https://example.org/original?utm_source=synthetic'
    await post('bookmarks/ingest', {
        idempotencyKey: 'folder-' + Date.now(),
        items: [
            { url, title: 'OriginalProbe', folderPath: ['工具甲', '同名'] },
            { url: 'https://example.org/other', title: 'OtherProbe', folderPath: ['工具乙', '同名'] },
        ],
    })
    const result = await (await fetch(BASE + '/api/v1/search/unified?q=OriginalProbe')).json()
    const bm = result.results[0]
    const folder = bm.targets.find((t: { type: string }) => t.type === 'folder')
    await page.goto(BASE + '/#overview')
    const trigger = page.getByTitle('全局搜索', { exact: false })
    await trigger.click()
    const dialog = page.getByRole('dialog', { name: '全局搜索' })
    await dialog.locator('input').fill('工具甲 / 同名')
    await dialog.locator('.data-row').getByText('工具甲 / 同名', { exact: true }).first().click()
    await expect(page).toHaveURL(new RegExp('folderId=' + folder.id))
    await expect(page.getByText('OriginalProbe', { exact: true }).first()).toBeVisible()
    await expect(page.getByText('OtherProbe', { exact: true })).toHaveCount(0)
    await context.route('https://example.org/**', r => r.fulfill({ body: 'Synthetic original' }))
    await trigger.click()
    await dialog.locator('input').fill('OriginalProbe')
    await expect(dialog.locator('.data-row')).toHaveCount(1)
    const popup = context.waitForEvent('page')
    await dialog.locator('input').press('Enter')
    await expect(await popup).toHaveURL(url)
    const upload = await fetch(BASE + '/api/v1/snapshots?bookmarkId=' + bm.primary.id, {
        method: 'POST',
        body: 'MIME-Version: 1.0\r\n\r\nbroken',
    })
    expect(upload.status).toBe(201)
    await expect
        .poll(async () => (await (await fetch(BASE + '/api/v1/search/unified?q=OriginalProbe')).json()).index.skipped)
        .toBe(1)
    await trigger.click()
    await dialog.locator('input').fill('OriginalProbe')
    await expect(dialog).toContainText('没有 HTML 正文')
    const response = page.waitForResponse('**/search/snapshots/retry')
    await dialog.getByText('重试索引').click()
    expect(await (await response).json()).toEqual({ queued: 1 })
})

test('列表页外的资料按 ID 读取，其他标签页关闭私密后立即撤下详情', async ({ page, context }) => {
    const other = await context.newPage()
    await other.goto(BASE + '/#overview')
    await other.evaluate(() => localStorage.setItem('mf-show-private', '1'))
    await page.route('**/api/v1/materials/outside-page', async route => {
        const visible = route.request().headers()['x-mf-private'] === '1'
        await route.fulfill(visible
            ? { json: { id: 'outside-page', title: 'SecretTitle', is_private: 1, l2_text: 'OnlyPrivateBody' } }
            : { status: 404, json: { error: 'not_found' } })
    })
    await page.goto(BASE + '/#materials?id=outside-page')
    await expect(page.locator('article')).toContainText('OnlyPrivateBody')
    await other.evaluate(() => localStorage.setItem('mf-show-private', '0'))
    await expect(page.locator('body')).not.toContainText(/SecretTitle|OnlyPrivateBody/)
})
