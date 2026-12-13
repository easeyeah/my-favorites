/**
 * D164 导航站改版 E2E（真服务端 + 真浏览器）：锚点导航条、即时过滤、点击上报反哺热度、
 * 主题三态、递归发布。设计依据 docs/功能设计文档/导航站改版设计.md。
 */
import { expect, test } from '@playwright/test'
import { afterAll, beforeAll } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

let slug: string

async function createFolder(name: string, parentId?: string): Promise<string> {
    const res = await fetch(`${BASE}/api/v1/folders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, parentId }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
}

async function createBookmark(url: string, title: string, folderId: string): Promise<string> {
    const res = await fetch(`${BASE}/api/v1/bookmarks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, title, folderId }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { id: string }).id
}

test.beforeAll(async () => {
    await startServer()
    // 6 个目录各 1 条 → 区块数（含常用行 7）≥ 6，触发锚点条
    const folderIds: string[] = []
    for (let i = 1; i <= 6; i++) {
        const fid = await createFolder(`分组${i}`)
        await createBookmark(`https://nav${i}.example/page`, `导航条目${i}`, fid)
        folderIds.push(fid)
    }
    // 子目录递归发布：父目录只选顶级，子目录书签应公开
    const parent = await createFolder('递归父目录')
    const child = await createFolder('递归子目录', parent)
    await createBookmark('https://child.example/page', '子目录条目', child)
    folderIds.push(parent)
    const pub = await fetch(`${BASE}/api/v1/nav/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '改版验收站', folderIds }),
    })
    expect(pub.status).toBe(201)
    slug = ((await pub.json()) as { slug: string }).slug
})
test.afterAll(() => stopServer())

test('递归发布：父目录站点公开子目录书签，计数如实（D164 A5）', async ({ page, request }) => {
    const res = await page.goto(`${BASE}/s/${slug}`)
    expect(res?.status()).toBe(200)
    await expect(page.locator('a.card', { hasText: '子目录条目' }).first()).toBeVisible()
    const detail = (await (await request.get(`${BASE}/api/v1/nav/sites/${slug}`)).json()) as {
        itemCount: number
        clicks: number
    }
    expect(detail.itemCount).toBe(7) // 6 分组条目 + 1 子目录条目
    expect(detail.clicks).toBe(0)
})

test('锚点条渲染 7 个 chips（6 分组 + 递归子目录），点击跳转并高亮（D164 A2）', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}`)
    const anchors = page.locator('nav.anchors a')
    await expect(anchors).toHaveCount(7)
    await anchors.last().click()
    await expect(page.locator('#g7')).toBeInViewport()
    // 滚动高亮：当前区块 chip 有 on 态
    await expect(anchors.last()).toHaveClass(/on/)
})

test('常用行诚实标签：零点击显示「最近添加」（D164 A1）', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}`)
    await expect(page.locator('section.group').first()).toContainText('最近添加')
})

test('点击磁贴 → 匿名上报入账 → 管理面热度回显（D164 C）', async ({ page, request }) => {
    await page.goto(`${BASE}/s/${slug}`)
    // 拦截外跳目标页（点击磁贴会真实导航过去；首张卡可能是分组磁贴或子目录条目）
    await page.route(/https?:\/\/(nav\d+|child)\.example\//, route => route.fulfill({ status: 200, body: 'dest' }))
    const card = page.locator('a[data-bid]').first()
    const [req] = await Promise.all([
        page.waitForRequest(r => r.url().includes(`/s/${slug}/click`)),
        card.click(),
    ])
    expect(String(req.postData())).toContain('bookmarkId')
    // sendBeacon 异步入账，轮询管理面热度
    let clicks = 0
    for (let i = 0; i < 20; i++) {
        const detail = (await (await request.get(`${BASE}/api/v1/nav/sites/${slug}`)).json()) as {
            clicks: number
        }
        clicks = detail.clicks
        if (clicks >= 1) break
        await page.waitForTimeout(300)
    }
    expect(clicks).toBeGreaterThanOrEqual(1)
})

test('主题三态：config 深/浅色注入 data-theme（D164 D1）', async ({ page, request }) => {
    const patch = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
        data: { config: { themeMode: 'dark' } },
    })
    expect(patch.status()).toBe(200)
    await page.goto(`${BASE}/s/${slug}`)
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor)
    expect(bg).not.toBe('rgb(247, 247, 248)') // 亮色底 #f7f7f8 被暗色变量替换
})
