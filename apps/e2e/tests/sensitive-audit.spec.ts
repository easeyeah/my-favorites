/**
 * D123 敏感内容治理 E2E（真实服务端 + 管理台，匿名 fixture）：
 * 造 3 条可疑书签 → 设置「敏感内容」体检 → 加词（重新扫描后命中档升级）→ 标私密 →
 * 服务端真相断言（私密位 + 版本）→ 撤销回位。
 * 断言一律以服务端 REST 为准；界面状态用可查询属性等待收敛，不用固定等待促成通过。
 */
import { test, expect, chromium, type Page } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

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

    // 扫描：h2 分区 + 计数 + 三条候选（clean 不在）
    await expect(page.locator('h2').filter({ hasText: '敏感内容' }).first()).toBeVisible()
    await expect(page.getByRole('button', { name: '扫描书签库' })).toBeVisible()
    await page.getByRole('button', { name: '扫描书签库' }).click()
    await expect(page.locator('[data-audit-row]').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`[data-audit-row="${hitBm.id}"]`)).toHaveAttribute('data-audit-tier', 'hit')
    await expect(page.locator(`[data-audit-row="${highBm.id}"]`)).toHaveAttribute('data-audit-tier', 'high')
    await expect(page.locator(`[data-audit-row="${cleanBm.id}"]`)).toHaveCount(0)

    // 加词：把干净条目所在域名加入词表 → 重扫后升为 hit
    await page.getByPlaceholder('域名片段或标题词，如 example.xyz / 探花').fill('docs-portal.example')
    await page.getByRole('button', { name: '添加' }).click()
    await expect(page.getByText('docs-portal.example').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`[data-audit-row="${cleanBm.id}"]`)).toHaveAttribute('data-audit-tier', 'hit', {
        timeout: 15_000,
    })

    // 一键标私密（默认勾选 hit+high，共 3 条）
    const markBtn = page.getByRole('button', { name: /全部标私密（\d+）/ })
    await expect(markBtn).toBeVisible()
    await expect(markBtn).toContainText('全部标私密（3）')
    await markBtn.click()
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
