/**
 * D123 敏感内容治理 E2E（真实服务端 + 管理台，匿名 fixture）：
 * 造 3 条可疑书签 → 设置「敏感内容」体检 → 加词（重新扫描后命中档升级）→ 标私密 →
 * 服务端真相断言（私密位 + 版本）→ 撤销回位。
 * 断言一律以服务端 REST 为准；界面状态用可查询属性等待收敛，不用固定等待促成通过。
 */
import { test, expect, chromium, type Page } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeEach(async () => {
    await startServer()
})
test.afterEach(() => stopServer())

type BmRow = { id: string; title: string; folder_id: string; is_private?: number }

const ingest = async (items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> => {
    const res = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `sens-e2e-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}

const bookmarks = async (): Promise<BmRow[]> => (await (await fetch(`${BASE}/api/v1/bookmarks`)).json()) as BmRow[]

const bookmarkById = async (id: string): Promise<BmRow | null> => {
    const res = await fetch(`${BASE}/api/v1/bookmarks/${id}`, { headers: { 'x-mf-private': '1' } })
    if (!res.ok) return null
    return (await res.json()) as BmRow
}

type VersionRow = { id: string; kind: string; reverted: number }
const versions = async (): Promise<VersionRow[]> =>
    ((await (await fetch(`${BASE}/api/v1/organize/versions`)).json()) as { versions: VersionRow[] }).versions

test('体检 → 加词 → 标私密 → 版本可撤销', async () => {
    await ingest([
        { url: 'https://pornmix.example/e2e-a', title: '体检甲', folderPath: ['敏感验收'] },
        { url: 'https://gallery-random.example.xyz/album', title: '福利 写真 合集', folderPath: ['敏感验收'] },
        { url: 'https://docs-portal.example/guide', title: '部署指南', folderPath: ['敏感验收'] },
    ])
    const rows = await bookmarks()
    const byTitle = new Map(rows.map(b => [b.title, b]))
    const hitBm = byTitle.get('体检甲')!
    const highBm = byTitle.get('福利 写真 合集')!
    const cleanBm = byTitle.get('部署指南')!
    expect(hitBm && highBm && cleanBm).toBeTruthy()

    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page: Page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
    await page.goto(`${BASE}/#settings/sensitive`)
    await page.waitForLoadState('domcontentloaded')

    // 扫描：设置子页标题 + 计数 + 三条候选（clean 不在）
    await expect(page.getByRole('heading', { name: '敏感内容', level: 3 })).toBeVisible()
    await expect(page.getByRole('button', { name: '扫描书签库' })).toBeVisible()
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.locator('[data-audit-row]').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`[data-audit-row="${hitBm.id}"]`)).toHaveAttribute('data-audit-tier', 'hit')
    await expect(page.locator(`[data-audit-row="${highBm.id}"]`)).toHaveAttribute('data-audit-tier', 'high')
    await expect(page.locator(`[data-audit-row="${cleanBm.id}"]`)).toHaveCount(0)

    // 加词：把干净条目所在域名加入词表 → 重扫后升为 hit
    await page.getByPlaceholder('域名片段或标题关键词').fill('docs-portal.example')
    await page.getByRole('button', { name: '添加' }).click()
    await expect(page.getByText('docs-portal.example').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`[data-audit-row="${cleanBm.id}"]`)).toHaveAttribute('data-audit-tier', 'hit', {
        timeout: 15_000,
    })

    // 刷新保留旧选择，新增命中项须由用户确认。
    const cleanCheckbox = page.locator(`[data-audit-row="${cleanBm.id}"]`).getByRole('checkbox')
    await expect(cleanCheckbox).not.toBeChecked()
    await cleanCheckbox.check()
    const markBtn = page.getByRole('button', { name: '将已选 3 条标为私密' })
    await expect(markBtn).toBeVisible()
    if (process.env.D222_SCREENSHOTS) {
        await page.setViewportSize({ width: 390, height: 844 })
        await expect(page.getByText('已添加「docs-portal.example」', { exact: true })).toBeHidden({ timeout: 8_000 })
        await page.evaluate(() => window.scrollTo(0, 0))
        await page.screenshot({ path: `${process.env.D222_SCREENSHOTS}/mobile-results.png`, fullPage: true })
    }
    await page.route('**/api/v1/sensitive/audit?semantic=1', route =>
        route.fulfill({ status: 503, json: { error: '暂时不可用' } }),
    )
    await markBtn.click()
    await expect(page.getByRole('alert').filter({ hasText: '操作已保存，结果刷新失败' })).toBeVisible()
    await expect(page.locator('[data-audit-row]')).toHaveCount(0)
    await page.unroute('**/api/v1/sensitive/audit?semantic=1')
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.getByText('未发现需要检查的书签')).toBeVisible()
    await expect.poll(async () => (await bookmarkById(hitBm.id))?.is_private, { timeout: 20_000 }).toBe(1)
    for (const id of [hitBm.id, highBm.id, cleanBm.id]) {
        expect((await bookmarkById(id))?.is_private).toBe(1)
    }

    // 版本：最新一条是本次标私密批次，撤销后全部回位
    const v = (await versions())[0]!
    expect(v.reverted).toBe(0)
    // D173：含 markPrivate 的版本须开私密可见范围才能整批撤销
    const rb = await fetch(`${BASE}/api/v1/organize/rollback/${v.id}`, {
        method: 'POST',
        headers: { 'x-mf-private': '1' },
    })
    expect(rb.status).toBe(200)
    const after = (await rb.json()) as { reversed: number; skipped: unknown[] }
    expect(after.reversed).toBeGreaterThanOrEqual(3)
    for (const id of [hitBm.id, highBm.id, cleanBm.id]) {
        expect((await bookmarkById(id))?.is_private).toBe(0)
    }
    await browser.close()
})

test('窄屏下跨页选择，逐条处理书签并维护自定义词表', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const titles = Array.from({ length: 12 }, (_, i) => `设计验收书签 ${String(i).padStart(2, '0')}`)
    await ingest(
        titles.map((title, i) => ({
            url: `https://layout-${i}.example.xyz/guide`,
            title,
            folderPath: ['界面验收'],
        })),
    )
    for (let i = 0; i < 10; i++) {
        const res = await fetch(`${BASE}/api/v1/sensitive/words`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ pattern: `layout-rule-${i}.example` }),
        })
        expect(res.ok).toBeTruthy()
    }

    await page.goto(`${BASE}/#settings/sensitive`)
    await expect(page.getByRole('button', { name: '扫描书签库' })).toBeVisible()
    await expect(page.getByText('高级扫描设置', { exact: true })).toBeVisible()
    await expect(page.getByLabel('启用语义辅助检查')).toBeHidden()
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.locator('[data-audit-row]')).toHaveCount(10)
    await expect(page.locator('[data-semantic-state="no_vectors"]')).toBeHidden()
    await page.getByText('高级扫描设置', { exact: true }).click()
    await expect(page.locator('[data-semantic-state="no_vectors"]')).toBeVisible()

    await page.getByLabel('启用语义辅助检查').uncheck()
    const disabledScan = page.waitForRequest(req => req.url().includes('/sensitive/audit') && req.method() === 'GET')
    await page.getByRole('button', { name: '重新扫描' }).click()
    expect(new URL((await disabledScan).url()).searchParams.has('semantic')).toBeFalsy()
    await expect(page.locator('[data-semantic-state]')).toHaveCount(0)

    const pagination = page.getByRole('navigation', { name: '体检结果分页' })
    const firstRow = page.locator('[data-audit-row]').first()
    const firstWasChecked = await firstRow.getByRole('checkbox').isChecked()
    if (!firstWasChecked) await firstRow.getByRole('checkbox').check()
    const selection = page.getByRole('button', { name: /^将已选 \d+ 条标为私密$/ })
    const before = Number((await selection.getAttribute('aria-label'))!.match(/\d+/)![0])
    await pagination.getByRole('button', { name: '第 2 页' }).click()
    const secondRow = page.locator('[data-audit-row]').first()
    await secondRow.getByRole('checkbox').check()
    await expect(selection).toHaveAttribute('aria-label', `将已选 ${before + 1} 条标为私密`)
    await pagination.getByRole('button', { name: '第 1 页' }).click()
    await expect(firstRow.getByRole('checkbox')).toBeChecked()
    await page.getByRole('button', { name: '清空选择' }).click()
    await expect(selection).toBeDisabled()

    await pagination.getByRole('button', { name: '第 2 页' }).click()
    const auditedRow = page.locator('[data-audit-row]').first()
    const id = (await auditedRow.getAttribute('data-audit-row'))!
    await auditedRow.getByRole('button', { name: '域名加入词表' }).click()
    const promoted = page.locator(`[data-audit-row="${id}"]`)
    await pagination.getByRole('button', { name: '第 1 页' }).click()
    await expect(promoted).toHaveAttribute('data-audit-tier', 'hit')
    await expect(promoted.getByRole('checkbox')).not.toBeChecked()
    await promoted.getByRole('button', { name: '标为私密' }).click()
    await expect(promoted).toHaveCount(0)
    expect((await bookmarkById(id))?.is_private).toBe(1)

    const ignored = page.locator('[data-audit-row]').first()
    const ignoredId = (await ignored.getAttribute('data-audit-row'))!
    await ignored.getByRole('button', { name: '忽略' }).click()
    await expect(page.locator(`[data-audit-row="${ignoredId}"]`)).toHaveCount(0)
    await expect((await bookmarkById(ignoredId))?.is_private).not.toBe(1)

    const wordPagination = page.getByRole('navigation', { name: '自定义规则分页' })
    const rules = page.getByRole('list', { name: '自定义规则' })
    await expect(wordPagination).toContainText('共 11 条')
    // 从最后一页移除唯一一条，页码回退至合法范围。
    await wordPagination.getByRole('button', { name: '第 2 页' }).click()
    await rules.getByRole('button', { name: /^移除规则 / }).click()
    await expect(wordPagination).toContainText('共 10 条 · 第 1 / 1 页')
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
})

test('扫描与词表加载失败可重试，演示初始页可直接开始', async ({ page }) => {
    const wordsPath = '**/api/v1/sensitive/words'
    const auditPath = '**/api/v1/sensitive/audit*'
    const error = { status: 503, json: { error: '暂时不可用' } }
    await page.route(wordsPath, route => route.fulfill(error))
    await page.route(auditPath, route => route.fulfill(error))
    await page.goto(`${BASE}/#settings/sensitive`)
    await expect(page.getByRole('alert').filter({ hasText: '词表加载失败' })).toBeVisible()
    await page.unroute(wordsPath)
    await page.getByRole('button', { name: '重试' }).click()
    await expect(page.getByText(/内置规则 \d+ 条，已生效/)).toBeVisible()
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.getByRole('alert').filter({ hasText: '扫描未完成' })).toBeVisible()
    await page.unroute(auditPath)
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.getByText('未发现需要检查的书签')).toBeVisible()

    await page.setViewportSize({ width: 1360, height: 900 })
    await page.goto(`${BASE}/?mock#settings/sensitive`)
    await expect(page.getByRole('button', { name: '扫描书签库' })).toBeVisible()
    await expect(page.getByText(/内置规则 \d+ 条，已生效/)).toBeVisible()
    if (process.env.D222_SCREENSHOTS) {
        await page.screenshot({ path: `${process.env.D222_SCREENSHOTS}/desktop-demo.png` })
    }
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.locator('[data-audit-counts]')).toBeVisible()
})
