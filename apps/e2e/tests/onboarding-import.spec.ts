/**
 * D242：管理台首页导入本机书签。真服务端 + 未打包扩展，断言库侧目录层级成立。
 */
import { test, expect, chromium, type BrowserContext } from '@playwright/test'
import { AUTH_BASE, EXTENSION_PATH, FIXTURE_ADMIN, startAuthServer, stopServer, withStrayBlock } from './fixtures'

let adminToken = ''
let context: BrowserContext

test.beforeAll(async () => {
    await startAuthServer()
    const r = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...FIXTURE_ADMIN, label: 'extension' }),
    })
    adminToken = ((await r.json()) as { token: string }).token
})

test.afterAll(async () => {
    await context?.close()
    stopServer()
})

const api = async (pathName: string): Promise<unknown> => {
    const r = await fetch(`${AUTH_BASE}/api/v1${pathName}`, { headers: { authorization: `Bearer ${adminToken}` } })
    if (!r.ok) throw new Error(`api ${pathName} failed: HTTP ${r.status}`)
    return await r.json()
}
type LibFolder = { id: string; name: string; parent_id: string | null }
type LibBookmark = { id: string; title: string; url_raw: string; folder_id: string }

const createBookmark = (page: import('@playwright/test').Page, parentId: string, title: string, url?: string) =>
    page.evaluate(
        m =>
            new Promise<string>(resolve =>
                chrome.bookmarks.create({ parentId: m.parentId, title: m.title, ...(m.url ? { url: m.url } : {}) }, n =>
                    resolve(n.id),
                ),
            ),
        { parentId, title, url },
    )

test('管理台首页导入本机书签：多级目录入库 + 超长标题不炸批次', async () => {
    context = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
            viewport: { width: 1024, height: 900 },
        }),
    )
    let sw = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    for (let i = 0; i < 120 && !sw; i++) {
        await new Promise(r => setTimeout(r, 500))
        sw = context.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    }
    const extId = new URL(sw!.url()).host
    await sw!.evaluate(auth => chrome.storage.local.set({
        serverUrl: auth,
        activeServer: auth,
        servers: [{ url: auth, label: 'e2e', mode: 'self' }],
    }), AUTH_BASE)
    const popup = await context.newPage()
    await popup.goto(`chrome-extension://${extId}/popup.html`)
    await popup.getByText('服务连接').click()
    const opened = context.waitForEvent('page')
    await popup.getByText('保存并前往管理台').click()
    const web = await opened
    const stamp = Date.now()
    const parentTitle = `验收目录${stamp}`
    const childTitle = `子目录${stamp}`
    const deepUrl = `https://welcome-${stamp}.test/deep`
    const rootUrl = `https://welcome-${stamp}.test/root`
    const longUrl = `https://welcome-${stamp}.test/long`
    const stayUrl = `https://github.com/d244-stay-${stamp}`
    const longTitle = '超长标题'.repeat(200)

    const helper = await context.newPage()
    await helper.goto(`chrome-extension://${extId}/welcome.html`)
    const parentId = await createBookmark(helper, '1', parentTitle)
    const childId = await createBookmark(helper, parentId, childTitle)
    await createBookmark(helper, childId, '深链书签', deepUrl)
    await createBookmark(helper, childId, '应留在原子目录', stayUrl)
    await createBookmark(helper, '1', '根书签', rootUrl)
    await createBookmark(helper, '1', longTitle, longUrl)
    await helper.close()

    await web.locator('#login-username').fill(FIXTURE_ADMIN.username)
    await web.locator('#login-password').fill(FIXTURE_ADMIN.password)
    await web.locator('button[type=submit]').click()
    await expect(web.getByRole('button', { name: '浏览器已连接' })).toBeVisible()
    await expect(web).toHaveURL(AUTH_BASE + '/#overview')

    await expect(web.getByRole('button', { name: /导入本机 4 条/ })).toBeVisible()
    await web.getByRole('button', { name: /导入本机 4 条/ }).click()
    await expect(web.getByTestId('import-result')).toBeVisible({ timeout: 120_000 })
    await expect(web.getByRole('heading', { name: /下午好|早上好|晚上好|中午好/ })).toBeVisible({ timeout: 120_000 })
    await expect(web.getByText(/共 4 条书签/).first()).toBeVisible({ timeout: 120_000 })

    const folders = (await api('/folders')) as LibFolder[]
    const parent = folders.find(f => f.name === parentTitle)
    const child = folders.find(f => f.name === childTitle)
    expect(parent, '父目录应由导入创建在库根').toBeTruthy()
    expect(parent!.parent_id).toBeNull()
    expect(child?.parent_id).toBe(parent!.id)
    expect(folders.some(f => f.name === '开发' && f.parent_id === null), '首次导入不应自动整理出规则目录').toBe(false)

    const bookmarks = (await api('/bookmarks?limit=2000')) as LibBookmark[]
    expect(bookmarks.some(b => b.url_raw === deepUrl)).toBe(true)
    expect(bookmarks.some(b => b.url_raw === rootUrl)).toBe(true)
    const stayed = bookmarks.find(b => b.url_raw === stayUrl)
    expect(stayed, '规则域名书签也应留在导入时的原目录').toBeTruthy()
    expect(stayed!.folder_id).toBe(child!.id)
    const long = bookmarks.find(b => b.url_raw === longUrl)
    expect(long, '超长标题不应导致整批 400').toBeTruthy()
    expect(long!.title.length).toBeLessThanOrEqual(200)
}, 180_000)
