/**
 * Card E · 第一次收藏和找回（真服务端 AUTH fixture）+ 返工 E2–E4。
 */
import { expect, test } from '@playwright/test'
import { AUTH_BASE, FIXTURE_ADMIN, startAuthServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startAuthServer()
})

test.afterAll(() => {
    stopServer()
})

async function loginToken(user = FIXTURE_ADMIN.username, password = FIXTURE_ADMIN.password): Promise<string> {
    const login = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: user, password }),
    })
    expect(login.ok).toBeTruthy()
    return ((await login.json()) as { token: string }).token
}

async function openAdmin(
    page: import('@playwright/test').Page,
    token: string,
    opts?: { clearGuideDismiss?: boolean; dismissUserId?: string },
): Promise<void> {
    await page.addInitScript(
        ({ base, token: t, clearGuide, dismissUid }) => {
            localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: base }))
            localStorage.setItem('mf-admin-token', t)
            if (clearGuide) {
                for (const k of Object.keys(localStorage)) {
                    if (k.startsWith('mf-guide-dismissed-v1')) localStorage.removeItem(k)
                }
            }
            if (dismissUid) localStorage.setItem(`mf-guide-dismissed-v1:${dismissUid}`, '1')
        },
        {
            base: AUTH_BASE,
            token,
            clearGuide: Boolean(opts?.clearGuideDismiss),
            dismissUid: opts?.dismissUserId ?? '',
        },
    )
    await page.goto(`${AUTH_BASE}/#overview`)
}

test.describe('Card E · 第一次收藏和找回', () => {
    test('空库添加第一条：同一 ID 刷新可找回，落点可见', async ({ page, request }) => {
        test.setTimeout(90_000)
        const token = await loginToken()

        await openAdmin(page, token, { clearGuideDismiss: true })
        await expect(page.getByTestId('empty-guide')).toBeVisible({ timeout: 20_000 })

        await page.getByRole('button', { name: '添加第一个书签', exact: true }).click()
        await expect(page).toHaveURL(/#bookmarks/)
        await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 })
        const unique = `Card-E-${Date.now()}`
        await page.locator('input[placeholder="https://…"]').fill(`https://example.com/${unique}`)
        await page.getByPlaceholder('留空则使用 URL').fill(unique)
        await page.getByRole('button', { name: '添加' }).click()
        // toast 含标题 + 落点（收纳盒 / 建议目录 / 已保存到）——用单条 toast 避免侧栏「收纳盒」strict 冲突
        await expect(page.getByText(new RegExp(`已添加「${unique}」· .+`))).toBeVisible({ timeout: 15_000 })
        await expect(page.getByText(new RegExp(`已添加「${unique}」· .*(收纳盒|建议目录|已保存到)`))).toBeVisible()

        const listed = await request.get(`${AUTH_BASE}/api/v1/bookmarks?limit=100`, {
            headers: { Authorization: `Bearer ${token}` },
        })
        const listedRaw = await listed.json()
        const listedItems = (
            Array.isArray(listedRaw)
                ? listedRaw
                : ((listedRaw as { items?: { id: string; title: string }[] }).items ?? [])
        ) as { id: string; title: string }[]
        const found = listedItems.find(b => b.title === unique)
        expect(found?.id).toBeTruthy()
        const id = found!.id

        await page.reload()
        await page.goto(`${AUTH_BASE}/#bookmarks`)
        await expect(page.locator(`[data-bid="${id}"]`)).toBeVisible({ timeout: 15_000 })
        await expect(page.getByRole('link', { name: unique, exact: true })).toBeVisible()
    })

    test('同浏览器甲乙账号切换引导隔离；invalid_url 带 hint；断网保留输入', async ({ page, request }) => {
        test.setTimeout(90_000)
        const stamp = Date.now()
        const userB = `e4-bob-${stamp}`
        const passB = 'pass-e4-bob-123456'
        const reg = await request.post(`${AUTH_BASE}/auth/register`, {
            data: { username: userB, password: passB },
        })
        expect(reg.ok()).toBeTruthy()
        const tokenA = await loginToken()
        const tokenB = await loginToken(userB, passB)

        const meA = await request.get(`${AUTH_BASE}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${tokenA}` },
        })
        const idA = String(((await meA.json()) as { userId?: string }).userId ?? 'a')
        const meB = await request.get(`${AUTH_BASE}/api/v1/auth/me`, {
            headers: { Authorization: `Bearer ${tokenB}` },
        })
        const idB = String(((await meB.json()) as { userId?: string }).userId ?? 'b')
        expect(idA).not.toBe(idB)

        // 甲：关闭引导
        await page.goto(`${AUTH_BASE}/`)
        await page.evaluate(
            ({ url, token, uid }) => {
                localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: url }))
                localStorage.setItem('mf-admin-token', token)
                localStorage.setItem(`mf-guide-dismissed-v1:${uid}`, '1')
            },
            { url: AUTH_BASE, token: tokenA, uid: idA },
        )
        await page.goto(`${AUTH_BASE}/#overview`)
        await expect(page.getByTestId('empty-guide')).toHaveCount(0)

        // 同浏览器切到乙：保留甲的 dismiss 键，写乙 token 后整页 reload（SPA cfg 只在启动读 localStorage）
        await page.evaluate(
            ({ url, token }) => {
                localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: url }))
                localStorage.setItem('mf-admin-token', token)
            },
            { url: AUTH_BASE, token: tokenB },
        )
        await page.goto(`${AUTH_BASE}/#overview`)
        await page.reload()
        // 乙空库应可见引导（乙从未 dismiss；甲的 mf-guide-dismissed-v1:idA 仍在）
        await expect(page.getByTestId('empty-guide')).toBeVisible({ timeout: 20_000 })
        const stillHasA = await page.evaluate(uidA => localStorage.getItem(`mf-guide-dismissed-v1:${uidA}`), idA)
        expect(stillHasA).toBe('1')

        // 切回甲：reload 后引导仍隐藏（dismiss 键或非空库）
        await page.evaluate(
            ({ url, token, uid }) => {
                localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: url }))
                localStorage.setItem('mf-admin-token', token)
                localStorage.setItem(`mf-guide-dismissed-v1:${uid}`, '1')
            },
            { url: AUTH_BASE, token: tokenA, uid: idA },
        )
        await page.goto(`${AUTH_BASE}/#overview`)
        await page.reload()
        await expect(page.getByTestId('empty-guide')).toHaveCount(0)

        const bad = await request.post(`${AUTH_BASE}/api/v1/bookmarks`, {
            headers: { Authorization: `Bearer ${tokenA}`, 'content-type': 'application/json' },
            data: { url: 'not-a-url', title: 'x' },
        })
        expect(bad.status()).toBe(400)
        const badBody = (await bad.json()) as { error?: string; hint?: string }
        expect(badBody.error).toBe('invalid_url')
        expect(badBody.hint).toBeTruthy()

        // 断网：表单保留输入（失败不关弹窗）
        await page.goto(`${AUTH_BASE}/#bookmarks?add=1`)
        await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 })
        const keepUrl = `https://offline-keep.example/${stamp}`
        const keepTitle = `离线保留-${stamp}`
        await page.locator('input[placeholder="https://…"]').fill(keepUrl)
        await page.getByPlaceholder('留空则使用 URL').fill(keepTitle)
        await page.route('**/api/v1/bookmarks', route => {
            if (route.request().method() === 'POST') return route.abort('failed')
            return route.continue()
        })
        await page.getByRole('button', { name: '添加' }).click()
        await expect(page.getByRole('dialog')).toBeVisible()
        await expect(page.locator('input[placeholder="https://…"]')).toHaveValue(keepUrl)
        await expect(page.getByPlaceholder('留空则使用 URL')).toHaveValue(keepTitle)
        await page.unroute('**/api/v1/bookmarks')
    })
})

test('同名书签跨页与筛选外保存仍按 ID 查看，重新登录后可找回', async ({ page, request }) => {
    const token = await loginToken()
    const name = '同名收藏'
    const url = 'https://fresh.example/saved'
    const headers = { authorization: 'Bearer ' + token }
    const seeded = await request.post(AUTH_BASE + '/api/v1/bookmarks/ingest', {
        headers,
        data: {
            idempotencyKey: 'outside-filter-e',
            items: Array.from({ length: 16 }, (_, i) => ({
                url: 'https://prior.example/' + i,
                title: name,
                folderPath: ['原筛选'],
            })),
        },
    })
    expect(seeded.ok(), await seeded.text()).toBeTruthy()
    await openAdmin(page, token)
    await page.goto(AUTH_BASE + '/#bookmarks')
    await page.locator('button[title^="点击进入"]').filter({ hasText: '原筛选' }).first().click()
    await page.getByRole('button', { name: '添加书签', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('combobox').click()
    await page.getByRole('option', { name: /自动建议/ }).click()
    await dialog.getByPlaceholder('https://…').fill(url)
    await dialog.getByPlaceholder('留空则使用 URL').fill(name)
    const created = page.waitForResponse(r => r.url().endsWith('/bookmarks') && r.request().method() === 'POST')
    await dialog.getByRole('button', { name: '添加', exact: true }).press('Enter')
    const { id } = await (await created).json()
    await page
        .locator('[data-saved-id="' + id + '"]')
        .getByText('在书签库查看')
        .click()
    await expect(dialog).toContainText(url)
    await page.keyboard.press('Escape')
    await expect(page.locator('header p').first()).toContainText('原筛选')
    await expect(page.locator('[data-bid="' + id + '"]')).toHaveCount(0)
    await openAdmin(page, await loginToken())
    await page.reload()
    await page.goto(AUTH_BASE + '/#bookmarks')
    const q = page.getByPlaceholder('搜索书签…')
    await q.fill(url)
    await q.press('Enter')
    await expect(page.locator('[data-bid="' + id + '"]')).toContainText(name)
})

test('添加直达页在账号资料晚到后保留输入', async ({ page }) => {
    const token = await loginToken()
    let release!: () => void
    const gate = new Promise<void>(resolve => {
        release = resolve
    })
    await page.route('**/api/v1/auth/me', async route => {
        await gate
        await route.continue()
    })
    await page.addInitScript(t => localStorage.setItem('mf-admin-token', t), token)
    await page.goto(AUTH_BASE + '/#bookmarks?add=1')
    const url = page.getByPlaceholder('https://…')
    await url.fill('https://draft.example/keep')
    const ready = page.waitForResponse(r => r.url().endsWith('/auth/me'))
    release()
    await (await ready).finished()
    await page.evaluate(
        () => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
    )
    await expect(url).toHaveValue('https://draft.example/keep')
})
