/**
 * 返工·最终联验：同一隔离账号贯穿添加 → 规则归类建议 → 显式移动可查 ID → 点击增量。
 * 不触真实收藏；同步中断见 CARD-C*；新标签页竞态见 newtab-session-race。
 */
import { chromium, expect, test } from '@playwright/test'
import {
    EXTENSION_PATH,
    PROXY_BASE,
    withStrayBlock,
    startFaultProxy,
    stopFaultProxy,
    fault,
    AUTH_BASE,
    FIXTURE_ADMIN,
    startAuthServer,
    stopServer,
} from './fixtures'

test.beforeAll(async () => {
    await startAuthServer()
})
test.afterAll(() => stopServer())

test('接口冒烟：同一 ID 添加、建议和点击计数', async ({ request }) => {
    test.setTimeout(60_000)
    const login = await request.post(`${AUTH_BASE}/auth/login`, {
        data: FIXTURE_ADMIN,
    })
    expect(login.ok()).toBeTruthy()
    const token = ((await login.json()) as { token: string }).token
    const headers = { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }

    const stamp = Date.now()
    const url = `https://final-chain.example/${stamp}`
    const title = `联验书签-${stamp}`

    const created = await request.post(`${AUTH_BASE}/api/v1/bookmarks`, {
        headers,
        data: { url, title },
    })
    expect(created.status()).toBe(201)
    const bm = (await created.json()) as { id: string; title: string; folder_id: string }
    expect(bm.id).toBeTruthy()
    expect(bm.title).toBe(title)
    const id = bm.id

    const suggest = await request.post(`${AUTH_BASE}/api/v1/bookmarks/suggest`, {
        headers,
        data: { url, title },
    })
    expect(suggest.ok()).toBeTruthy()
    const sug = (await suggest.json()) as { folderPath?: string[]; privacy?: unknown }
    // 规则模式：有建议或隐私旁路；不得抛错
    expect(sug).toBeTruthy()

    const click1 = await request.post(`${AUTH_BASE}/api/v1/bookmarks/${id}/click`, { headers })
    expect(click1.ok()).toBeTruthy()
    const click2 = await request.post(`${AUTH_BASE}/api/v1/bookmarks/${id}/click`, { headers })
    expect(click2.ok()).toBeTruthy()

    const top = await request.get(`${AUTH_BASE}/api/v1/bookmarks/top?limit=24`, { headers })
    expect(top.ok()).toBeTruthy()
    const tiles = (await top.json()) as { items: Array<{ id: string; clicks?: number }> }
    const hit = tiles.items.find(t => t.id === id)
    expect(hit).toBeTruthy()
    expect(hit!.clicks ?? 0).toBeGreaterThanOrEqual(2)

    const got = await request.get(`${AUTH_BASE}/api/v1/bookmarks/${id}`, { headers })
    expect(got.ok()).toBeTruthy()
    const detail = (await got.json()) as { id: string; title: string; url_raw: string }
    expect(detail.id).toBe(id)
    expect(detail.title).toBe(title)
    expect(detail.url_raw).toContain(`final-chain.example/${stamp}`)
})

test('隔离账号同一书签从界面添加、归类、撤销、同步中断恢复到两端找回', async ({ request }) => {
    test.setTimeout(90000)
    await startFaultProxy()
    const ctx = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
        }),
    )
    try {
        const login = await request.post(AUTH_BASE + '/auth/login', { data: FIXTURE_ADMIN })
        const { token } = await login.json()
        const headers = { authorization: 'Bearer ' + token }
        const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'))
        await sw.evaluate(({ serverUrl, token }) => chrome.storage.local.set({ serverUrl, token }), {
            serverUrl: PROXY_BASE,
            token,
        })
        const prefix = new URL(sw.url()).host
        const page = await ctx.newPage()
        page.setDefaultTimeout(10000)
        await page.addInitScript(
            ({ base, token }) => {
                if (location.origin !== base) return
                localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: base }))
                localStorage.setItem('mf-admin-token', token)
            },
            { base: AUTH_BASE, token },
        )
        const post = async (path: string, data: unknown) => {
            const r = await request.post(AUTH_BASE + '/api/v1/' + path, { data, headers })
            expect(r.ok(), path).toBeTruthy()
            return r.json()
        }
        const source = await post('folders', { name: '联验来源' })
        const dev = await post('folders', { name: '开发', parentId: source.id })
        const title = 'ChainProbe' + Date.now()
        const url = 'https://github.com/fixture/' + title
        await ctx.route('https://github.com/**', r => r.fulfill({ body: 'synthetic' }))
        await page.route('**/api/v1/favicon**', r => r.abort())
        await page.goto(AUTH_BASE + '/#bookmarks?add=1')
        const dialog = page.getByRole('dialog')
        await dialog.getByPlaceholder('https://…').fill(url)
        await dialog.getByPlaceholder('留空则使用 URL').fill(title)
        await dialog.getByRole('combobox').click()
        await page.getByRole('option', { name: '联验来源' }).click()
        const created = page.waitForResponse(
            r => new URL(r.url()).pathname.endsWith('/api/v1/bookmarks') && r.request().method() === 'POST',
        )
        await expect(dialog.getByRole('combobox')).toContainText('联验来源')
        await dialog.getByRole('button', { name: '添加', exact: true }).press('Enter')
        const { id } = await (await created).json()
        const read = async (path: string) => (await request.get(AUTH_BASE + '/api/v1/' + path, { headers })).json()
        const current = () => read('bookmarks/' + id)
        const saved = page.locator('[data-saved-id="' + id + '"]')
        await saved.getByText('在书签库查看').click()
        await expect(dialog).toContainText(url)
        await page.keyboard.press('Escape')
        await page.reload()
        await page.locator('button[title^="点击进入"]').filter({ hasText: '联验来源' }).first().click()
        await page.locator('[data-preview-start]').click()
        await expect(page.locator('[data-preview-state]')).toHaveText('待评估', { timeout: 20000 })
        expect((await current()).folder_id).toBe(source.id)
        await page.locator('[data-preview-apply]').click()
        await expect.poll(async () => (await current()).folder_id).toBe(dev.id)
        await page.getByRole('button', { name: '撤销本次整理' }).click()
        await expect.poll(async () => (await current()).folder_id).toBe(source.id)
        const extensionPage = await ctx.newPage()
        await extensionPage.goto('chrome-extension://' + prefix + '/welcome.html')
        const sync = (on?: boolean) =>
            extensionPage.evaluate(
                async enabled =>
                    chrome.runtime.sendMessage(
                        enabled === undefined ? { type: 'sync-now' } : { type: 'sync-set', on: enabled },
                    ),
                on,
            )
        expect((await sync(true)).info.ok).toBe(true)
        const nodes = await extensionPage.evaluate(u => chrome.bookmarks.search({ url: u }), url)
        expect(nodes).toHaveLength(1)
        fault.apply = 'fail'
        const updated = title + 'Recovered'
        await extensionPage.evaluate(({ id, title }) => chrome.bookmarks.update(id, { title }), {
            id: nodes[0]!.id,
            title: updated,
        })
        await sync()
        await expect.poll(async () => (await sync()).info.state).not.toBe('ok')
        expect((await current()).title).toBe(title)
        fault.apply = 'pass'
        await expect
            .poll(
                async () => {
                    await sync()
                    return (await current()).title
                },
                { timeout: 15000 },
            )
            .toBe(updated)
        await sync()
        await sync()
        expect((await current()).folder_id).toBe(source.id)
        expect(await extensionPage.evaluate(u => chrome.bookmarks.search({ url: u }), url)).toHaveLength(1)
        const clicks = async () =>
            (await read('bookmarks/top?limit=24')).items.find((b: { id: string }) => b.id === id)?.clicks ?? 0
        const before = await clicks()
        const ntp = await ctx.newPage()
        await ntp.goto(AUTH_BASE + '/newtab.html')
        const input = ntp.getByPlaceholder(/搜索书签、资料与目录/)
        await input.fill(updated)
        await expect(ntp.getByTestId('ntp-search-results')).toContainText(updated)
        const verify = ntp.waitForResponse('**/search/bookmarks/' + id)
        await input.press('Enter')
        expect((await verify).ok()).toBeTruthy()
        await expect.poll(clicks).toBe(before + 1)
        await page.bringToFront()
        await page.goto(AUTH_BASE + '/#overview')
        await page.getByTitle('全局搜索', { exact: false }).click()
        const q = page.getByRole('dialog', { name: '全局搜索' }).locator('input')
        await q.fill(updated)
        await expect(page.getByRole('dialog').locator('.data-row').first()).toContainText(updated)
        const webVerify = page.waitForResponse('**/search/bookmarks/' + id)
        await q.press('Enter')
        expect((await webVerify).ok()).toBeTruthy()
        await expect.poll(clicks).toBe(before + 2)
        await sync(false)
        console.log({
            id,
            source: source.id,
            applied: dev.id,
            restored: (await current()).folder_id,
            clicks: [before, await clicks()],
        })
    } finally {
        fault.apply = 'pass'
        await ctx.close()
        stopFaultProxy()
    }
})
