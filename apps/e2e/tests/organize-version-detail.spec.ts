/**
 * D173：整理版本透明化——首页与版本历史共用详情；分页 / 撤销 / 私密；隔离 fixture，不碰真实库。
 */
import { test, expect, chromium, type Page } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

async function seedVersion(): Promise<{ versionId: string; firstTitle: string }> {
    const ingest = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: `d173-${Date.now()}-${Math.random()}`,
            items: [
                { url: `https://github.com/acme/d173-a-${Date.now()}`, title: 'D173 React 文档', folderPath: ['杂项'] },
                ...Array.from({ length: 11 }, (_, i) => ({
                    url: `https://github.com/acme/d173-${Date.now()}-${i + 1}`,
                    title: `D173 书签 ${i + 1}`,
                    folderPath: ['杂项'],
                })),
            ],
        }),
    })
    expect(ingest.status).toBe(200)

    const run = await fetch(`${BASE}/api/v1/organize/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '重新分类' }),
    })
    expect(run.status).toBeLessThan(300)
    const body = (await run.json()) as { versionId?: string; applied?: number }
    expect(body.versionId).toBeTruthy()
    expect((body.applied ?? 0) > 0).toBe(true)

    const list = (await (await fetch(`${BASE}/api/v1/organize/versions?limit=5`)).json()) as {
        versions: Array<{
            id: string
            headline: string
            visibleActionCount: number
            sample: { title: string | null; toLabel: string | null } | null
        }>
    }
    const row = list.versions.find(v => v.id === body.versionId)!
    expect(row.visibleActionCount).toBeGreaterThan(0)
    expect(row.sample?.title).toBeTruthy()

    const detail = (await (
        await fetch(`${BASE}/api/v1/organize/versions/${body.versionId}?limit=10&offset=0`)
    ).json()) as {
        visibleTotal: number
        headline: string
        actions: Array<{ title: string | null; bookmarkId: string | null }>
    }
    expect(detail.headline).toBe(row.headline)
    expect(detail.visibleTotal).toBe(row.visibleActionCount)
    expect(detail.actions[0]?.title).toBe(row.sample?.title)

    if (detail.visibleTotal > 10) {
        const page2 = (await (
            await fetch(`${BASE}/api/v1/organize/versions/${body.versionId}?limit=10&offset=10`)
        ).json()) as { actions: unknown[]; visibleTotal: number }
        expect(page2.visibleTotal).toBe(detail.visibleTotal)
        expect(page2.actions.length).toBe(Math.min(10, detail.visibleTotal - 10))
    }

    return { versionId: body.versionId!, firstTitle: row.sample!.title! }
}

async function openOverview(page: Page): Promise<void> {
    await page.goto(`${BASE}/#overview`)
    await expect(page.getByRole('heading', { name: /最近的自动动态/ })).toBeVisible({ timeout: 15_000 })
}

test('首页与版本历史打开同一版本：内容与计数一致，撤销后刷新', async () => {
    const { versionId, firstTitle } = await seedVersion()
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })

    await openOverview(page)
    await page.getByRole('button', { name: /查看全部变更|查看详情/ }).first().click()
    await expect(page.getByRole('dialog').getByText(firstTitle, { exact: true }).first()).toBeVisible({ timeout: 10_000 })
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    await expect(dialog.locator('.data-row').filter({ hasText: firstTitle }).first()).toBeVisible()
    await expect(dialog.getByText(/归类依据|当时未记录原因|新建目录|移动/).first()).toBeVisible()

    const apiDetail = (await (
        await fetch(`${BASE}/api/v1/organize/versions/${versionId}?limit=10&offset=0`)
    ).json()) as { visibleTotal: number; headline: string }
    await expect(dialog.getByText(`共 ${apiDetail.visibleTotal} 项可见变更`)).toBeVisible()
    await dialog.getByRole('button', { name: '关闭', exact: true }).first().click()
    await expect(dialog).toBeHidden()

    await page.goto(`${BASE}/#bookmarks`)
    await page.getByRole('button', { name: /版本历史/ }).click()
    await expect(page.getByRole('heading', { name: '版本历史' })).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: '查看详情' }).first().click()
    const histDialog = page.getByRole('dialog')
    await expect(histDialog).toBeVisible()
    await expect(histDialog.locator('.data-row').filter({ hasText: firstTitle }).first()).toBeVisible()
    await expect(histDialog.getByText(apiDetail.headline, { exact: true })).toBeVisible()

    await histDialog.getByRole('button', { name: /撤销这次处理/ }).click()
    await expect(histDialog).toBeHidden({ timeout: 10_000 })

    const after = (await (await fetch(`${BASE}/api/v1/organize/versions/${versionId}`)).json()) as {
        canRevert: boolean
        reverted: number
    }
    expect(after.reverted === 1 || after.canRevert === false).toBe(true)

    await browser.close()
})

test('窄屏 320/390px 首页动态与详情可操作', async () => {
    await seedVersion()
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    await openOverview(page)
    await page.getByRole('button', { name: /查看全部变更|查看详情/ }).first().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 844 })
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
    }
    await expect(dialog.getByRole('button', { name: '关闭', exact: true }).first()).toBeVisible()
    await dialog.getByRole('button', { name: '关闭', exact: true }).first().click()
    await browser.close()
})

test('私密书签默认不出现在版本详情计数与正文', async () => {
    const stamp = Date.now()
    await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: `d173-priv-${stamp}`,
            items: [
                { url: `https://ex.d173/public-${stamp}`, title: 'D173 公开项', folderPath: ['D173私密测'] },
                { url: `https://ex.d173/secret-${stamp}`, title: 'D173 私密机密', folderPath: ['D173私密测'] },
            ],
        }),
    })
    const bms = (await (await fetch(`${BASE}/api/v1/bookmarks?limit=200`)).json()) as Array<{
        id: string
        title: string
    }>
    // listBookmarks 可能返回 { items } 或数组——兼容
    const list = Array.isArray(bms) ? bms : ((bms as unknown as { items: typeof bms }).items ?? [])
    const secret = list.find(b => b.title === 'D173 私密机密')!
    const pub = list.find(b => b.title === 'D173 公开项')!
    expect(secret).toBeTruthy()
    expect(pub).toBeTruthy()

    const patch = await fetch(`${BASE}/api/v1/bookmarks/${secret.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ isPrivate: true }),
    })
    expect(patch.status).toBeLessThan(300)

    const folders = (await (await fetch(`${BASE}/api/v1/folders`)).json()) as Array<{ id: string; name: string }>
    let target = folders.find(f => f.name === 'D173目标')
    if (!target) {
        const c = await fetch(`${BASE}/api/v1/folders`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'D173目标' }),
        })
        expect(c.status).toBeLessThan(300)
        target = (await c.json()) as { id: string; name: string }
    }

    const move = await fetch(`${BASE}/api/v1/bookmarks/batch-move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids: [secret.id, pub.id], folderId: target.id }),
    })
    expect(move.status).toBe(200)
    const moved = (await move.json()) as { versionId: string | null }
    expect(moved.versionId).toBeTruthy()

    const hidden = (await (await fetch(`${BASE}/api/v1/organize/versions/${moved.versionId}`)).json()) as {
        visibleTotal: number
        actions: Array<{ title: string | null }>
    }
    expect(hidden.actions.some(a => a.title === 'D173 私密机密')).toBe(false)
    expect(JSON.stringify(hidden)).not.toContain('D173 私密机密')
    expect(hidden.visibleTotal).toBe(1)

    const shown = (await (
        await fetch(`${BASE}/api/v1/organize/versions/${moved.versionId}`, {
            headers: { 'x-mf-private': '1' },
        })
    ).json()) as { visibleTotal: number; actions: Array<{ title: string | null }> }
    expect(shown.visibleTotal).toBe(2)
    expect(shown.actions.some(a => a.title === 'D173 私密机密')).toBe(true)

    // 同一登录会话三个标签页，关闭后不能由迟到的私密响应恢复旧标题。
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    try {
        const context = await browser.newContext()
        const control = await context.newPage()
        await control.goto(BASE + '/#bookmarks')
        await control.getByRole('button', {name:'显示私密书签'}).click()
        const home = await context.newPage()
        const history = await context.newPage()
        await openOverview(home)
        await history.goto(BASE + '/#bookmarks')
        await history.getByRole('button', { name: /版本历史/ }).click()
        const title = 'D173 私密机密'
        await expect(history.getByText(title).first()).toBeVisible()
        await home.getByRole('button', {name:/查看全部变更|查看详情/}).first().click()
        await expect(home.getByRole('dialog').getByText(title).first()).toBeVisible()
        await control.getByRole('button', {name:'隐藏私密书签'}).click()
        await expect(home.getByRole('dialog')).toBeHidden()
        await expect(home.getByText(title)).toHaveCount(0)
        await expect(history.getByText(title)).toHaveCount(0)
        await expect(history.getByRole('button', {name:'显示私密书签'})).toBeVisible()
        await home.getByRole('button', {name:/查看全部变更|查看详情/}).first().click()
        await expect(home.getByRole('dialog').getByText('D173 公开项').first()).toBeVisible()
        await expect(history.getByText('D173 公开项').first()).toBeVisible()
    } finally {
        await browser.close()
    }
})
