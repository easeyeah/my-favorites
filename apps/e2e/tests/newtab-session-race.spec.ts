/**
 * 返工 F1/F2：新标签页账号切换与改词回车竞态（隔离扩展 + 拦截响应复现）。
 */
import { expect, test, chromium } from '@playwright/test'
import { BASE, EXTENSION_PATH, startServer, stopServer, withStrayBlock } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

async function launchExt() {
    const ctx = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
        }),
    )
    const sw =
        ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 20_000 }).catch(() => null))
    let extId = sw?.url().match(/chrome-extension:\/\/([^/]+)/)?.[1] ?? ''
    if (!extId) {
        for (const w of ctx.serviceWorkers()) {
            const m = w.url().match(/chrome-extension:\/\/([^/]+)/)
            if (m) extId = m[1]!
        }
    }
    expect(extId).toBeTruthy()
    const page = await ctx.newPage()
    await page.goto(`chrome-extension://${extId}/newtab.html`)
    await page.evaluate(async base => {
        await chrome.storage.local.set({ serverUrl: base, token: '' })
    }, BASE)
    await page.reload()
    return { ctx, page, extId }
}

test('F1：挂起甲的 top 后切乙，甲晚到响应不得覆盖乙', async () => {
    test.setTimeout(60_000)
    const { ctx, page } = await launchExt()

    let releaseAlpha: (() => void) | null = null
    const alphaGate = new Promise<void>(r => {
        releaseAlpha = r
    })

    await page.route('**/api/v1/bookmarks/top**', async route => {
        const auth = route.request().headers()['authorization'] ?? ''
        if (auth.includes('token-alpha') || !auth) {
            // 首包/甲：挂起
            await alphaGate
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    basis: 'clicks',
                    items: [
                        {
                            id: 'alpha-private',
                            title: 'AlphaPrivate',
                            url_canonical: 'https://a.example/',
                            favicon_url: null,
                            clicks: 9,
                        },
                    ],
                }),
            })
            return
        }
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                basis: 'clicks',
                items: [
                    {
                        id: 'beta-public',
                        title: 'BetaPublic',
                        url_canonical: 'https://b.example/',
                        favicon_url: null,
                        clicks: 3,
                    },
                ],
            }),
        })
    })

    await page.evaluate(async () => {
        await chrome.storage.local.set({ token: 'token-alpha' })
    })
    await page.reload()
    await page.waitForTimeout(300)

    await page.evaluate(async () => {
        await chrome.storage.local.set({ token: 'token-beta' })
    })
    await page.waitForTimeout(400)
    releaseAlpha?.()
    await page.waitForTimeout(500)

    await expect(page.getByText('BetaPublic')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('AlphaPrivate')).toHaveCount(0)

    await ctx.close()
})

test('F2：搜 Old 后立刻改 New 回车，不得请求 Old 的 bookmark 复核', async () => {
    test.setTimeout(60_000)
    const { ctx, page } = await launchExt()

    await page.route('**/api/v1/search/unified**', async route => {
        const u = new URL(route.request().url())
        const q = u.searchParams.get('q') ?? ''
        const id = q === 'Old' ? 'bm-old' : 'bm-new'
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
                q,
                page: 1,
                pageSize: 20,
                total: 1,
                mode: 'fulltext',
                results: [
                    {
                        id: `g:${id}`,
                        type: 'bookmark',
                        title: q,
                        hitField: 'title_exact',
                        snippet: q,
                        primary: { type: 'bookmark', id },
                        targets: [{ type: 'bookmark', id }],
                        url: `https://example.com/${q}`,
                        isPrivate: false,
                        sortAt: new Date().toISOString(),
                    },
                ],
            }),
        })
    })

    const resolved: string[] = []
    await page.route('**/api/v1/search/bookmarks/**', async route => {
        resolved.push(route.request().url())
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ url: 'https://example.com/new' }),
        })
    })

    const input = page.getByPlaceholder(/搜索书签、资料与目录/)
    await input.fill('Old')
    await expect(page.getByTestId('ntp-search-results').getByText('Old', { exact: true })).toBeVisible({
        timeout: 10_000,
    })
    await input.fill('New')
    // 防抖清空后立即回车——不得激活 Old
    await input.press('Enter')
    await page.waitForTimeout(600)
    expect(resolved.some(u => u.includes('bm-old'))).toBe(false)

    await ctx.close()
})

for (const scenario of ['switch', 'change', 'double'] as const) {
    test('打开前复核 ' + scenario, async () => {
        const { ctx, page } = await launchExt()
        let release!: () => void
        const gate = new Promise<void>(r => (release = r))
        try {
            const queries: string[] = []
            let resolves = 0,
                clicks = 0
            const url = BASE + '/healthz'

            await page.route('**/api/v1/search/unified**', r => {
                const q = new URL(r.request().url()).searchParams.get('q')
                queries.push(q!)
                const primary = { type: 'bookmark', id: 'fresh' }
                return r.fulfill({
                    json: {
                        total: 1,
                        results: [
                            { title: 'Old result', id: 'fresh', primary, targets: [primary], url, type: 'bookmark' },
                        ],
                    },
                })
            })
            await page.route('**/api/v1/bookmarks/fresh/click', r => {
                clicks++
                return r.fulfill({ json: {} })
            })
            await page.route('**/api/v1/search/bookmarks/fresh', async r => {
                resolves++
                await gate
                await r.fulfill({
                    status: scenario === 'switch' ? 404 : 200,
                    json: { url: scenario === 'change' ? url + '2' : url },
                })
            })
            const input = page.getByPlaceholder(/搜索书签、资料与目录/)
            await input.fill('Old')
            await expect(page.getByText('Old result')).toBeVisible()
            await input.press('Enter')
            await expect.poll(() => resolves).toBe(1)
            if (scenario === 'switch') {
                await page.evaluate(() => chrome.storage.local.set({ token: 'synthetic-b' }))
                await expect(input).toHaveValue('')
            }
            if (scenario === 'double') await input.press('Enter')
            const response = page.waitForResponse(r => r.url().endsWith('/search/bookmarks/fresh'))
            release()
            await response
            if (scenario === 'double') await expect.poll(() => clicks).toBe(1)
            else if (scenario === 'change') await expect(page.getByText(/目标已变化/)).toBeVisible({ timeout: 2500 })
            else await expect(page.locator('[aria-controls="ntp-search-results"]')).toHaveValue('')
            await page.waitForTimeout(350)
            expect(queries).toEqual(['Old'])
            expect(resolves).toBe(1)
            expect(clicks).toBe(scenario === 'double' ? 1 : 0)
            expect(ctx.pages().filter(p => p.url().startsWith(url))).toHaveLength(scenario === 'double' ? 1 : 0)
        } finally {
            release()
            await ctx.close()
        }
    })
}

test('新标签页按身份直达同名目录、资料和指定版本快照', async ({ request }) => {
    const { ctx, page } = await launchExt()
    try {
        const post = async (path: string, data: unknown) => {
            const response = await request.post(BASE + '/api/v1/' + path, { data })
            expect(response.ok(), path).toBe(true)
            return response.json()
        }
        await post('bookmarks/ingest', {
            idempotencyKey: 'ntp-targets',
            items: [
                { url: 'https://alpha.example/1', title: 'AlphaSource', folderPath: ['甲路径', '文档集'] },
                { url: 'https://beta.example/2', title: 'BetaSource', folderPath: ['乙路径', '文档集'] },
                { url: 'https://article.example/3', title: 'ArticleSource', folderPath: ['资料来源'] },
            ],
        })
        const search = async (q: string) =>
            (await (await request.get(BASE + '/api/v1/search/unified?q=' + encodeURIComponent(q))).json()).results[0]
        const alpha = await search('AlphaSource')
        const folder = alpha.targets.find((t: { type: string }) => t.type === 'folder').id
        const bookmarkId = (await search('ArticleSource')).primary.id
        await post('content/capture', { bookmarkId, l2Text: 'ArticleSource 正文验证片段。'.repeat(90) })
        await post('materials/convert', { bookmarkId })
        const material = (await search('ArticleSource')).primary
        expect(material.type).toBe('material')
        const input = page.getByPlaceholder(/搜索书签、资料与目录/)
        async function open(q: string) {
            await page.bringToFront()
            const ready = page.waitForResponse(r => new URL(r.url()).searchParams.get('q') === q)
            await input.fill(q)
            await ready
            await expect(page.locator('#ntp-search-results [id^=ntp-hit-]').first()).toBeVisible({ timeout: 4000 })
            const opened = ctx.waitForEvent('page', { timeout: 6000 })
            await input.press('Enter')
            return opened
        }
        const f = await open('甲路径 / 文档集')
        await expect(f).toHaveURL(new RegExp('folderId=' + folder))
        await expect(f.locator('[data-bid="' + alpha.primary.id + '"]')).toBeVisible()
        await expect(f.getByText('BetaSource')).toHaveCount(0)
        const m = await open('ArticleSource')
        await expect(m).toHaveURL(new RegExp('id=' + material.id))
        await expect(m.locator('article')).toContainText('正文验证片段')
        for (const version of ['EarlierVersion', 'LaterVersion']) {
            const r = await request.post(BASE + '/api/v1/snapshots?bookmarkId=' + alpha.primary.id, {
                data: 'MIME-Version: 1.0\r\n\r\n<html><body>' + version + '</body></html>',
            })
            expect(r.status()).toBe(201)
        }
        await expect.poll(async () => (await search('EarlierVersion'))?.primary.type).toBe('snapshot')
        const snap = (await search('EarlierVersion')).primary
        const viewer = await open('EarlierVersion')
        await expect(viewer).toHaveURL(new RegExp('snapshotId=' + snap.id))
        await expect(viewer.frameLocator('iframe').locator('body')).toContainText('EarlierVersion')
    } finally {
        await ctx.close()
    }
})
