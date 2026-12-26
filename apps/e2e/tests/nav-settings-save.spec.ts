/**
 * 导航站设置页「单一保存 + 公开范围」回归锁（真服务端 + 真构建产物）。
 * 缘起（D169）：演示桩的发布处理曾直接丢弃 config——mock 比真实实现「更宽容」时组件测试锁不住真实链路。
 * D170：公开范围默认「全部目录」（只挑不公开的目录），私密 / 归档 / 收纳盒 / 「私人收藏」固定不公开。
 * D171：发布前预览——表单现值（含未保存的改动）按公开页同一渲染器出页面，新标签页打开。
 * 锁四件事：① 全新实例不用挑目录即可发布（发布前可预览），「将公开 N 项」与实际公开一致；② 不公开的目录连子树生效、
 * 未保存的排除在预览里就生效；③ 指定目录模式可显式选「私人收藏」（现状不变），一个都没选时置灰；④ 只改外观不重新发布。
 */
import { expect, test, chromium, type Browser, type Page } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3218
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let dataDir = ''
let slug = ''

interface SiteDetail {
    title: string
    template: string
    revision: number
    itemCount: number
    config: { themeColor?: string; themeMode?: string }
    scope: { mode: string; folderIds: string[]; bookmarkIds: string[]; excludeFolderIds: string[] }
}

const detailOf = async (): Promise<SiteDetail> =>
    (await (await fetch(`${BASE}/api/v1/nav/sites/${slug}`)).json()) as SiteDetail
const publicHtml = async (): Promise<string> => (await fetch(`${BASE}/s/${slug}`)).text()

async function postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`${path} failed: HTTP ${res.status}`)
    return (await res.json()) as T
}

async function patchJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`${path} failed: HTTP ${res.status}`)
    return (await res.json()) as T
}

let designId = ''

test.beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-nav-settings-'))
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: {
            ...process.env,
            DATA_DIR: dataDir,
            PORT: String(PORT),
            MF_ENV: 'test',
            MF_SECRET_KEY: 'e2e-nav-settings-secret-key',
            WEB_DIST_DIR: path.resolve(here, '../../web/dist'),
            NO_PROXY: '*',
            no_proxy: '*',
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            http_proxy: '',
            https_proxy: '',
        },
        stdio: 'ignore',
    })
    for (let i = 0; i < 40; i++) {
        try {
            if ((await fetch(`${BASE}/healthz`)).ok) break
        } catch {
            /* retry */
        }
        await new Promise(r => setTimeout(r, 500))
    }
    // 全新实例：没有站点。可公开 = 开发 2 条 + 设计 1 条 + 杂项 1 条（命中敏感词表）；另有私密 1 条、
    // 「私人收藏」里未标私密 1 条——两者都不该进公开范围
    const mk = (name: string) => postJson<{ id: string }>('/api/v1/folders', { name })
    const dev = await mk('开发')
    const design = await mk('设计')
    const misc = await mk('杂项')
    const priv = await mk('私人收藏')
    designId = design.id
    for (const [folderId, url, title] of [
        [dev.id, 'https://github.com/easeyeah', 'GitHub 主页'],
        [dev.id, 'https://developer.mozilla.org/zh-CN/', 'MDN 文档'],
        [design.id, 'https://figma.com/', '设计灵感条目'],
        [misc.id, 'https://porn.example/x', '敏感条目'],
        [priv.id, 'https://private.example/a', '私人收藏未标私密条目'],
        [dev.id, 'https://secret.example/a', '私密条目'],
    ] as const) {
        const bm = await postJson<{ id: string }>('/api/v1/bookmarks', { url, title, folderId })
        if (title === '私密条目') await patchJson(`/api/v1/bookmarks/${bm.id}`, { isPrivate: true })
    }
    browser = await chromium.launch({ channel: 'msedge', headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

async function openPage(): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`${BASE}/#nav`)
    await expect(page.getByRole('heading', { name: '导航站' })).toBeVisible()
    return page
}

function settingsMenu(page: Page) {
    return page.getByRole('navigation', { name: '导航站设置分类' })
}

/** 打开「选择目录」弹窗并勾选若干目录后点完成 */
async function pickFolders(page: Page, names: RegExp[]) {
    await page.getByRole('button', { name: '选择目录' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    for (const name of names) await dialog.getByRole('option', { name }).click()
    await dialog.getByRole('button', { name: '完成' }).click()
    await expect(dialog).toHaveCount(0)
}

/** 点「预览」→ 等新标签页（blob 渲染）就绪，返回页面内容 */
async function previewHtml(page: Page): Promise<string> {
    const popupPromise = page.context().waitForEvent('page')
    await page.getByRole('button', { name: '预览' }).click()
    const popup = await popupPromise
    await popup.waitForLoadState('load')
    const html = await popup.content()
    await popup.close()
    return html
}

test.describe.serial('导航站设置页（真服务端）', () => {
    test('① 全新实例默认「全部目录」：不用挑目录即可发布，公开内容与「将公开 N 项」一致', async ({}, testInfo) => {
        testInfo.setTimeout(40_000)
        const page = await openPage()

        await expect(page.getByText('尚未发布')).toBeVisible()
        await expect(page.getByText('还没有发布站点')).toHaveCount(0)
        await expect(page.getByRole('button', { name: '全部目录', exact: true })).toHaveAttribute('aria-pressed', 'true')
        // 敏感词表命中的条目被点出来（只提示不拦）
        await expect(page.getByText(/将公开 4 项书签 · 3 个分组/)).toBeVisible()
        await expect(page.getByText(/其中 1 条命中敏感词表但未标私密/)).toBeVisible()

        // D171：还没有站点也能预览——发布前的样子与统计行同口径（默认全部目录，敏感条目被点出但不拦）
        const early = await previewHtml(page)
        for (const title of ['GitHub 主页', 'MDN 文档', '设计灵感条目', '敏感条目']) expect(early).toContain(title)
        expect(early).not.toContain('私密条目')
        expect(early).not.toContain('私人收藏未标私密条目')
        expect(early).toContain('--accent: #4f46e5')
        expect(((await (await fetch(`${BASE}/api/v1/nav/sites`)).json()) as unknown[]).length).toBe(0)

        // 换主题色 → 发布（范围与外观一次保存）
        await settingsMenu(page).getByRole('button', { name: '外观' }).click()
        await page.getByRole('button', { name: '主题色 #0e9384' }).click()
        const publishBtn = page.getByRole('button', { name: '发布导航站' })
        await expect(publishBtn).toBeEnabled()
        await publishBtn.click()

        await expect
            .poll(async () => ((await (await fetch(`${BASE}/api/v1/nav/sites`)).json()) as unknown[]).length)
            .toBe(1)
        slug = ((await (await fetch(`${BASE}/api/v1/nav/sites`)).json()) as Array<{ slug: string }>)[0]!.slug

        // 服务端真落库：范围 = 全部目录、无排除；公开页只有可公开的 4 条
        const detail = await detailOf()
        expect(detail.scope).toEqual({ mode: 'all', folderIds: [], bookmarkIds: [], excludeFolderIds: [] })
        expect(detail.itemCount).toBe(4)
        expect(detail.config.themeColor).toBe('#0e9384')
        const html = await publicHtml()
        for (const title of ['GitHub 主页', 'MDN 文档', '设计灵感条目', '敏感条目']) expect(html).toContain(title)
        expect(html).not.toContain('私密条目')
        expect(html).not.toContain('私人收藏未标私密条目')
        expect(html).toContain('--accent: #0e9384')

        // 状态条出现（徽章与提示条「已发布：公开 N 项」同文，取精确匹配），无改动时按钮置灰「已保存」
        await expect(page.getByText('已发布', { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()
        await page.close()
    })

    test('② 不公开的目录：「私人收藏」固定不可勾，勾选目录后保存走发布，公开页随之收敛', async ({}, testInfo) => {
        testInfo.setTimeout(40_000)
        const page = await openPage()
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()
        const before = await detailOf()

        await page.getByRole('button', { name: '选择目录' }).click()
        const dialog = page.getByRole('dialog')
        await expect(dialog.getByRole('option', { name: /私人收藏/ })).toBeDisabled()
        await expect(dialog.getByText('固定不公开')).toBeVisible()
        // 搜索按路径筛：输入「设计」只剩一行
        await dialog.getByRole('textbox', { name: '搜索目录' }).fill('设计')
        await expect(dialog.getByRole('option')).toHaveCount(1)
        await dialog.getByRole('button', { name: '完成' }).click()
        await expect(dialog).toHaveCount(0)

        await pickFolders(page, [/^设计/])
        await expect(page.getByRole('button', { name: '移除 设计' })).toBeVisible()
        await expect(page.getByText(/将公开 3 项书签 · 2 个分组/)).toBeVisible()

        // D171：未保存的排除在预览里就生效——设计条目消失，其余照旧；站点还没有重新发布
        const previewed = await previewHtml(page)
        expect(previewed).not.toContain('设计灵感条目')
        expect(previewed).toContain('GitHub 主页')
        expect((await detailOf()).itemCount).toBe(4)

        await page.getByRole('button', { name: '保存', exact: true }).click()

        await expect.poll(async () => (await detailOf()).scope.excludeFolderIds).toEqual([designId])
        expect((await detailOf()).revision).toBeGreaterThan(before.revision)
        const html = await publicHtml()
        expect(html).not.toContain('设计灵感条目')
        expect(html).toContain('GitHub 主页')
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()
        await page.close()
    })

    test('③ 指定目录：一个都没选时置灰；显式选「私人收藏」可发布；只改明暗不重新发布', async ({}, testInfo) => {
        testInfo.setTimeout(40_000)
        const page = await openPage()
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()

        await page.getByRole('button', { name: '指定目录', exact: true }).click()
        await expect(page.getByText('至少选择一个目录')).toBeVisible()
        await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled()

        await pickFolders(page, [/私人收藏/])
        await expect(page.getByRole('button', { name: '移除 私人收藏' })).toBeVisible()
        // 敏感条目离开范围 → 警示行消失
        await expect(page.getByText(/命中敏感词表/)).toHaveCount(0)
        await page.getByRole('button', { name: '保存', exact: true }).click()

        await expect.poll(async () => (await detailOf()).scope.mode).toBe('custom')
        const custom = await detailOf()
        expect(custom.scope.folderIds.length).toBe(1)
        const html = await publicHtml()
        expect(html).toContain('私人收藏未标私密条目')
        expect(html).not.toContain('GitHub 主页')
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()

        // 只改明暗 → 「保存」→ 走配置更新：revision 不变（访客密码凭证不失效），公开页生效
        await settingsMenu(page).getByRole('button', { name: '外观' }).click()
        await page.getByRole('button', { name: '深色', exact: true }).click()
        const saveBtn = page.getByRole('button', { name: '保存', exact: true })
        await expect(saveBtn).toBeEnabled()
        await saveBtn.click()
        await expect.poll(async () => (await detailOf()).config.themeMode).toBe('dark')
        expect((await detailOf()).revision).toBe(custom.revision)
        expect(await publicHtml()).toContain('data-theme="dark"')
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()
        await page.close()
    })

    test('D187 · 八版式逐一预览、保存和回显，发布范围和凭证版本不变', async () => {
        const page = await openPage()
        await settingsMenu(page).getByRole('button', { name: '外观' }).click()
        const initial = await detailOf()
        for (const [id, name] of Object.entries({
            list: '极简清单', cards: '书签速查', home: '个人主页', grid: '经典宫格',
            coast: '海岸灯塔', journal: '纸上杂志', board: '效率看板', orbit: '星轨桌面',
        })) {
            const before = await detailOf()
            const button = page.getByRole('button', { name, exact: true })
            await button.click()
            const preview = await previewHtml(page)
            expect(preview).toContain(`data-template="${id}"`)
            expect((await detailOf()).template).toBe(before.template)
            await page.getByRole('button', { name: '保存', exact: true }).click()
            await expect.poll(async () => (await detailOf()).template).toBe(id)
            expect(await publicHtml()).toContain(`data-template="${id}"`)
            await page.reload()
            await expect(button).toHaveAttribute('aria-pressed', 'true')
            expect(await detailOf()).toMatchObject({ revision: initial.revision, scope: initial.scope })
        }
        await page.close()
    })
    test('D228 · 栏目历史、跨栏目草稿和窄屏布局', async () => {
        const page = await openPage()
        const nav = settingsMenu(page)
        const content = page.getByRole('region', { name: '内容', exact: true })
        const title = page.getByRole('textbox', { name: '站点标题' })
        await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()
        await expect(title).toHaveValue((await detailOf()).title)
        const menuBox = (await nav.boundingBox())!
        const contentBox = (await content.boundingBox())!
        expect(menuBox.x + menuBox.width).toBeLessThan(contentBox.x)

        await title.fill('跨栏目预览')
        await nav.getByRole('button', { name: '访问' }).click()
        await expect(page).toHaveURL(/#nav\/access$/)
        await expect(page.getByLabel('访问密码')).toBeVisible()
        await page.goBack()
        await expect(title).toHaveValue('跨栏目预览')
        await page.goForward()
        await expect(nav.getByRole('button', { name: '访问' })).toHaveAttribute('aria-current', 'page')
        expect(await previewHtml(page)).toContain('跨栏目预览')

        await nav.getByRole('button', { name: '站点化投影' }).click()
        await expect(page.getByText('还没重建过，点「重建」生成站点卡。')).toBeVisible()
        await page.getByRole('button', { name: '重建', exact: true }).click()
        await expect(page.getByRole('list', { name: '投影站点' }).getByRole('listitem').first()).toBeVisible()

        await page.setViewportSize({ width: 375, height: 740 })
        await nav.getByRole('button', { name: '外观' }).click()
        await page.reload()
        const appearance = page.getByRole('region', { name: '外观', exact: true })
        await expect(appearance).toBeVisible()
        const mobileMenu = (await nav.boundingBox())!
        const mobilePanel = (await appearance.boundingBox())!
        expect(mobileMenu.y + mobileMenu.height).toBeLessThan(mobilePanel.y)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375)
        await page.close()
    })

})
