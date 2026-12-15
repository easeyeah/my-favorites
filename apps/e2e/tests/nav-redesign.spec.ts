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
    // 小型平级站点：显式选择子目录时，不公开其上级。
    const parent = await createFolder('递归父目录')
    const child = await createFolder('递归子目录', parent)
    await createBookmark('https://child.example/page', '子目录条目', child)
    folderIds.push(child)
    const pub = await fetch(`${BASE}/api/v1/nav/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '改版验收站', folderIds }),
    })
    expect(pub.status).toBe(201)
    slug = ((await pub.json()) as { slug: string }).slug
})
test.afterAll(() => stopServer())

test('指定子目录发布：计数如实且不暴露上级', async ({ page, request }) => {
    const res = await page.goto(`${BASE}/s/${slug}`)
    expect(res?.status()).toBe(200)
    expect(await page.content()).not.toContain('递归父目录')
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

for (const template of ['grid', 'list', 'cards', 'home', 'coast', 'journal', 'board', 'orbit']) {
    test(`D186 · ${template} 目录与区块对应，窄屏可按分类与站点检索`, async ({ page, request }) => {
        const update = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
            data: { template, config: { themeMode: 'light', showTopCards: true } },
        })
        expect(update.ok()).toBeTruthy()
        await page.setViewportSize({ width: 375, height: 740 })
        await page.goto(`${BASE}/s/${slug}`)
        await expect(page.locator('.brand')).toContainText('改版验收站')
        await expect(page.locator('[data-top]')).toHaveCount(template === 'list' ? 0 : 1)
        expect(await page.locator('.anchors a').evaluateAll(links => links.every(link =>
            document.querySelector(link.getAttribute('href') + ' h2')?.textContent === link.querySelector('span')?.textContent,
        ))).toBe(true)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
        await page.getByRole('button', { name: '找分类' }).click()
        await page.locator('#q').fill('递归')
        await expect(page.locator('.group:visible')).toHaveCount(1)
        await expect(page.locator('.anchors a:visible')).toHaveText('递归子目录1')
        await page.getByRole('button', { name: '站内搜索' }).click()
        await expect(page.locator('#status')).toContainText('未找到站点')
        await page.locator('#q').fill('条目3')
        await expect(page.locator('.card:visible')).toHaveCount(1)
        await expect(page.locator('.card:visible .favicon')).toHaveAttribute('data-letter', 'N')
        await page.locator('#q').press('Escape')
        await expect(page.locator('.anchors a:visible')).toHaveCount(7)
        await page.locator('#theme').click()
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
        await page.keyboard.press('/')
        await expect(page.locator('#q')).toBeFocused()
    })
}

test('D185 · 显式网页搜索即使站内有结果也使用指定引擎', async ({ page }) => {
    await page.goto(`${BASE}/s/${slug}`)
    await page.route('https://www.google.com/**', route => route.fulfill({ body: 'ok' }))
    await page.getByRole('button', { name: '搜网页' }).click()
    await page.selectOption('#engine', 'google')
    await page.fill('#q', 'nav3.example')
    await page.press('#q', 'Enter')
    await page.waitForURL('https://www.google.com/search?q=nav3.example')
})

test('D185 · 禁用脚本时表单仍提交关键词到本站', async ({ browser }) => {
    const page = await browser.newPage({ javaScriptEnabled: false })
    try {
        await page.goto(`${BASE}/s/${slug}`)
        await page.fill('#q', 'nav3.example')
        await page.press('#q', 'Enter')
        await page.waitForURL(`${BASE}/s/${slug}/search?q=nav3.example`)
        await expect(page.locator('li a')).toHaveText('导航条目3')
    } finally {
        await page.close()
    }
})

test('D185 · 失败图标回退且不阻塞其他卡片，超长标题不撑宽屏幕', async ({ page, request }) => {
    const update = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
        data: {
            template: 'grid',
            config: {
                showTopCards: false,
                customCards: [
                    { title: '长标题'.repeat(90), url: 'https://alpha.example/', favicon: 'https://alpha.example/bad.ico' },
                    { title: '正常图标', url: 'https://beta.example/', favicon: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' },
                ],
            },
        },
    })
    expect(update.ok()).toBeTruthy()
    await page.route('https://alpha.example/bad.ico', route => route.abort())
    await page.setViewportSize({ width: 360, height: 800 })
    await page.goto(`${BASE}/s/${slug}`)
    await expect(page.locator('[data-icon-error="unavailable"]')).toHaveAttribute('data-letter', 'A')
    await expect(page.locator('.card', { hasText: '正常图标' }).locator('img')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
})

test('D186 · 看板折叠长组，搜索覆盖隐藏项，清空恢复展开状态', async ({ page, request }) => {
    const cards = Array.from({ length: 9 }, (_, i) => ({ title: '测试工具' + i, url: 'https://tool.example/' + i }))
    const result = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
        data: { template: 'board', config: { customCards: cards, showTopCards: false } },
    })
    expect(result.ok()).toBeTruthy()
    await page.goto(`${BASE}/s/${slug}`)
    const group = page.locator('#g0')
    const visible = group.locator('.card:visible')
    await expect(visible).toHaveCount(6)
    await page.fill('#q', '工具8')
    await expect(visible.locator('.label')).toHaveText('测试工具8')
    await page.press('#q', 'Escape')
    await expect(visible).toHaveCount(6)
    await group.getByRole('button', { name: '展开剩余 3 项' }).click()
    await expect(visible).toHaveCount(9)
    await page.fill('#q', '工具1')
    await page.press('#q', 'Escape')
    await expect(visible).toHaveCount(9)
    await group.getByRole('button', { name: '收起' }).click()
    await expect(visible).toHaveCount(6)
})

test('D187 · 个人主页跨组检索，清空回到选中分类，关时钟与常用后仍能切换', async ({ page, request }) => {
    for (const showClock of [true, false]) {
        const update = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
            data: { template: 'home', config: { showClock, showTopCards: showClock } },
        })
        expect(update.ok()).toBeTruthy()
        await page.goto(`${BASE}/s/${slug}`)
        await expect(page.locator('#navclock')).toHaveCount(showClock ? 1 : 0)
        if (showClock) await expect(page.locator('#navclock')).toHaveText(/^\d{2}:\d{2}$/)
        await expect(page.locator('#greet')).not.toBeEmpty()
        await expect(page.locator('.shelf .group:visible')).toHaveCount(1)
        const choice = page.locator('.anchors a').filter({ hasText: '分组4' })
        await choice.click()
        await expect(choice).toHaveAttribute('aria-current', 'location')
        await expect(page.locator('.shelf .card:visible')).toHaveText('导航条目4')
        await page.fill('#q', '导航条目')
        await expect(page.locator('.shelf .card:visible')).toHaveCount(6)
        await page.fill('#q', 'nav1.example')
        await expect(page.locator('.shelf .card:visible')).toHaveText('导航条目1')
        await page.press('#q', 'Escape')
        await expect(page.locator('.shelf .card:visible')).toHaveText('导航条目4')
        await expect(choice).toHaveAttribute('aria-current', 'location')
    }
})

test('D187 · 桌面基础模板结构与分类入口各自生效', async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    for (const template of ['grid', 'list', 'cards', 'home']) {
        const update = await request.patch(`${BASE}/api/v1/nav/sites/${slug}`, {
            data: { template, config: { showTopCards: true } },
        })
        expect(update.ok()).toBeTruthy()
        await page.goto(`${BASE}/s/${slug}`)
        await expect(page.locator('.landscape')).toHaveCount(template === 'grid' ? 1 : 0)
        await expect(page.locator('.meadow')).toHaveCount(template === 'home' ? 1 : 0)
        if (template === 'grid') {
            const hero = await page.locator('.hero').boundingBox()
            const dock = await page.locator('[data-top]').boundingBox()
            expect(dock!.y).toBeLessThan(hero!.y + hero!.height)
        }
        if (template === 'list') {
            const index = await page.locator('.anchors').boundingBox()
            const content = await page.locator('.content').boundingBox()
            expect(index!.x).toBeGreaterThan(content!.x + content!.width)
        }
        if (template === 'cards') {
            const first = page.locator('.cards .card').first()
            await expect(first).toBeVisible()
            expect(await first.evaluate(el => getComputedStyle(el, '::before').content)).toBe('none')
            expect(await page.locator('.cards').first().evaluate(el => getComputedStyle(el).display)).toBe('grid')
        }
        await page.locator('.anchors a').last().click()
        await expect(page.locator('.group:not([data-top])').last()).toBeInViewport()
    }
})

test('D188 · 八套模板逐级浏览、同名分类、历史、站内定位与未发布预览', async ({ page, request, browser }) => {
    const roots = []
    for (let i = 1; i <= 10; i++) {
        const id = await createFolder('专题' + i)
        roots.push(id)
        await createBookmark('https://topics.example/' + i, '入口' + i, id)
        if (i > 2) continue
        const child = await createFolder('资源', id)
        const nested = await createFolder('阅读', child)
        await createBookmark('https://reading.example/' + i, '深层书签' + i, nested)
    }
    const scope = { folderIds: roots, config: { showTopCards: false } }
    const pub = await request.post(BASE + '/api/v1/nav/publish', { data: scope })
    expect(pub.status()).toBe(201)
    const site = await pub.json()
    expect(site.itemCount).toBe(12)
    const url = BASE + '/s/' + site.slug
    const folder = (name: string) => page.locator('.folder:visible').getByText(name, { exact: true })
    const visible = page.locator('.folder:visible')
    const cards = page.locator('.card:visible')
    for (const template of ['grid', 'list', 'cards', 'home', 'coast', 'journal', 'board', 'orbit']) {
        expect((await request.patch(BASE + '/api/v1/nav/sites/' + site.slug, { data: { template } })).ok()).toBeTruthy()
        await page.setViewportSize({ width: 375, height: 780 })
        await page.goto(url)
        await expect(visible).toHaveCount(0)
        await expect(page.locator('.front a[data-bid]').first()).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
        await page.fill('#q', '深层书签2')
        await expect(cards).toHaveCount(1)
        await page.press('#q', 'Escape')
        await expect(page.locator('.front a[data-bid]').first()).toBeVisible()
        await page.locator('#all-folders').click()
        await expect(visible).toHaveCount(10)
        await folder('专题1').click()
        await expect(cards).toContainText('入口1')
        await folder('资源').click()
        await expect(cards).toContainText('深层书签1')
        await folder('阅读').click()
        await expect(page.locator('#crumbs')).toHaveText('首页 / 专题1 / 资源 / 阅读')
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
        await page.reload()
        await expect(cards).toContainText('深层书签1')
        await page.goBack()
        await expect(folder('阅读')).toBeVisible()
        await page.goForward()
        await expect(cards).toContainText('深层书签1')
        await page.fill('#q', '深层书签2')
        await expect(page.locator('h2 a:visible')).toHaveText('专题2 / 资源 / 阅读')
        await page.press('#q', 'Escape')
        await expect(cards).toContainText('深层书签1')
        await page.getByRole('button', { name: '找分类' }).click()
        await page.fill('#q', '阅读')
        await expect(visible.locator('small')).toHaveText(['专题1 / 资源 / 阅读', '专题2 / 资源 / 阅读'])
        await visible.last().click()
        await expect(cards).toContainText('深层书签2')
        await page.locator('#crumbs a').nth(1).click()
        await expect(folder('资源')).toBeVisible()
        await page.locator('.brand').click()
        await expect(page.locator('.front a[data-bid]').first()).toBeVisible()
    }
    const preview = await request.post(BASE + '/api/v1/nav/preview', { data: { ...scope, folderIds: [roots[0]] } })
    const blob = await page.evaluate(html => URL.createObjectURL(new Blob([html], { type: 'text/html' })), await preview.text())
    const popup = await page.context().newPage()
    await popup.goto(blob)
    await expect(popup.locator('.front .card:visible').first()).toBeVisible()
    await popup.locator('.front .see').click()
    await expect(popup.locator('#crumbs')).toHaveText('首页 / 专题1')
    expect(popup.url()).toMatch(/^blob:.*#folder\//)
    await popup.close()
    const plain = await browser.newPage({ javaScriptEnabled: false })
    await plain.goto(url)
    await expect(plain.getByText('专题2 / 资源 / 阅读', { exact: true })).toBeVisible()
    await expect(plain.locator('.card:visible')).toHaveCount(12)
    await plain.close()
})

test('D188 · 大量平级目录按页浏览，分类地址和查询清空保留页码', async ({ page, request }) => {
    const folderIds = []
    for (let i = 1; i <= 18; i++) {
        const id = await createFolder('类别' + i)
        folderIds.push(id)
        await createBookmark('https://catalog.example/' + i, '站点' + i, id)
    }
    const pub = await request.post(BASE + '/api/v1/nav/publish', { data: { folderIds } })
    expect(pub.status()).toBe(201)
    await page.goto(BASE + '/s/' + (await pub.json()).slug)
    await expect(page.locator('.front .topic')).toHaveCount(8)
    await expect(page.locator('[data-top] .card')).toHaveCount(8)
    await page.locator('#all-folders').click()
    await expect(page.locator('.folder:visible')).toHaveCount(16)
    await page.getByText('下一页').click()
    await page.reload()
    await expect(page.locator('.folder:visible strong')).toHaveText(['类别17', '类别18'])
    await page.fill('#q', '站点2')
    await page.press('#q', 'Escape')
    await expect(page.locator('.folder:visible')).toHaveCount(2)
    await page.getByText('上一页').click()
    await expect(page.locator('.folder:visible')).toHaveCount(16)
})

test('D189 · 单一外层目录下直接浏览八种首页，检索后保留交互和点击归属', async ({ page, request }) => {
    const parent = await createFolder('收藏总目录')
    for (const name of ['A', 'B', 'C']) {
        const id = await createFolder(name + '书签', parent)
        for (let j = 0; j < 7; j++) {
            await createBookmark('https://desk.example/' + name + j, name + '工具' + j, id)
        }
    }
    const pub = await request.post(BASE + '/api/v1/nav/publish', { data: {
        folderIds: [parent], config: { showTopCards: false, customCards: [{ title: '自定义入口', url: 'https://manual.example' }] },
    } })
    expect(pub.status()).toBe(201)
    const site = await pub.json()
    const url = BASE + '/s/' + site.slug
    const first = page.locator('.front .topic').first()
    const bookmarks = page.locator('.front .card:visible')
    const searchAndRestore = async () => {
        await page.fill('#q', 'C工具6')
        await expect(page.locator('.card:visible')).toHaveCount(1)
        await page.press('#q', 'Escape')
    }
    for (const template of ['grid', 'list', 'cards', 'home', 'coast', 'journal', 'board', 'orbit']) {
        expect((await request.patch(BASE + '/api/v1/nav/sites/' + site.slug, { data: { template } })).ok()).toBeTruthy()
        await page.setViewportSize({ width: 1280, height: 800 })
        await page.goto(url)
        await expect(bookmarks.first()).toBeVisible()
        await expect(page.locator('#dir-title a')).toContainText('收藏总目录')
        await expect(page.locator('a[href="https://manual.example"]')).toBeVisible()
        if (template === 'grid') {
            await page.locator('.jump').last().click()
            await expect(page.locator('.topic').last()).toBeInViewport()
        } else if (template === 'list') {
            await expect(bookmarks).toHaveCount(10)
            await page.locator('.chapter').last().click()
            await searchAndRestore()
            await expect(bookmarks).toHaveCount(15)
        } else if (template === 'cards') {
            await expect(bookmarks).toHaveCount(21)
            expect(await bookmarks.first().evaluate(el => getComputedStyle(el, '::before').content)).toBe('none')
            expect(await first.evaluate(el => getComputedStyle(el).display)).toBe('grid')
        } else if (template === 'home') {
            await page.locator('.desk-tabs .choose').last().click()
            await searchAndRestore()
            await expect(bookmarks.first()).toContainText('C工具')
            await page.locator('.desk-caption a').click()
            await expect(page.locator('#crumbs')).toHaveText('首页 / 收藏总目录 / C书签')
        } else if (template === 'coast') {
            await first.getByRole('button', { name: /向右滚动/ }).click()
            await expect.poll(() => first.locator('.coast').evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
        } else if (template === 'journal') {
            await expect(first.locator('.issue')).toHaveText('01')
            await expect(first.locator('.card')).toHaveCount(4)
        } else if (template === 'board') {
            await first.getByRole('button', { name: /展开剩余/ }).click()
            await searchAndRestore()
            await expect(first.locator('.card:visible')).toHaveCount(7)
            await expect(page.locator('.topic').last().locator('.card:visible')).toHaveCount(6)
        } else {
            await expect(bookmarks).toHaveCount(16)
            await page.getByRole('button', { name: '下一屏' }).click()
            await searchAndRestore()
            await expect(bookmarks).toHaveCount(5)
            await page.locator('.front-nav .choose').last().click()
            await expect(bookmarks).toHaveCount(7)
            await page.route('https://desk.example/**', route => route.fulfill({ body: 'ok' }))
            const id = await bookmarks.first().getAttribute('data-bid')
            const [click] = await Promise.all([page.waitForRequest(r => r.url() === url + '/click'), bookmarks.first().click()])
            expect(click.postDataJSON()).toEqual({ bookmarkId: id })
        }
    }
})
