import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { BrowserReimportPreflight, BrowserReimportTask } from '../../../packages/shared/src/domains/bookmark/reimport'
import {
    AUTH_BASE,
    authServerDataDir,
    BASE,
    EXTENSION_PATH,
    FIXTURE_ADMIN,
    startAuthServer,
    startServer,
    stopServer,
    withStrayBlock,
} from './fixtures'

let token = ''
let expectedStats: { total: number; folders: number; navSites: number }

test.beforeAll(async () => {
    await startServer()
    await startAuthServer()
    const login = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(FIXTURE_ADMIN),
    })
    expect(login.ok).toBe(true)
    token = ((await login.json()) as { token: string }).token
    const stats = await fetch(`${AUTH_BASE}/api/v1/stats`, { headers: { authorization: `Bearer ${token}` } })
    expect(stats.ok).toBe(true)
    expectedStats = await stats.json()
})
test.afterAll(() => stopServer())

async function openOptions(logged = true, accountToken = token): Promise<{ ctx: BrowserContext; page: Page }> {
    const ctx = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
            viewport: { width: 900, height: 1000 },
        }),
    )
    try {
        const sw =
            ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://')) ??
            (await ctx.waitForEvent('serviceworker', {
                predicate: w => w.url().startsWith('chrome-extension://'),
                timeout: 60_000,
            }))
        // options 启动前一次性注入隔离实例，避免 boot 的 read-modify-write 覆写测试配置。
        await sw.evaluate(
            ({ auth, anonymous, token }) =>
                chrome.storage.local.set({
                    serverUrl: auth,
                    activeServer: auth,
                    accountName: 'admin',
                    token,
                    serverTokens: { [auth]: token },
                    servers: [
                        { url: auth, label: '测试账号服务' },
                        { url: anonymous, label: '测试匿名服务' },
                    ],
                }),
            { auth: AUTH_BASE, anonymous: BASE, token: logged ? accountToken : '' },
        )
        const page = await ctx.newPage()
        await page.goto(`chrome-extension://${new URL(sw.url()).host}/options.html`)
        await page.waitForLoadState('domcontentloaded')
        await expect(page.locator('#conn-url')).toHaveText(AUTH_BASE)
        return { ctx, page }
    } catch (err) {
        await ctx.close()
        throw err
    }
}

async function expectStats(page: Page): Promise<void> {
    await expect(page.locator('#stats dd')).toHaveText([
        String(expectedStats.total),
        String(expectedStats.folders),
        String(expectedStats.navSites),
    ])
}

/** 破坏性重导只在独立测试账号里执行，不接触其他用例的数据。 */
async function openResetOptions(): Promise<{ ctx: BrowserContext; page: Page; headers: Record<string, string> }> {
    const register = await fetch(`${AUTH_BASE}/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: `reset-${Date.now()}`, password: 'reset-test-password' }),
    })
    expect(register.ok).toBe(true)
    const { token: accountToken } = (await register.json()) as { token: string }
    const headers = { authorization: `Bearer ${accountToken}`, 'content-type': 'application/json' }
    const seed = await fetch(`${AUTH_BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
            idempotencyKey: 'reset-seed',
            items: [{ url: 'https://old.example.org/before-reset', title: '旧书签', folderPath: ['旧目录'] }],
        }),
    })
    expect(seed.ok).toBe(true)
    return { ...(await openOptions(true, accountToken)), headers }
}

const REIMPORT_API = '/api/v1/bookmarks/reimport'
const OLD_URL = 'https://old.example.org/before-reset'
const NEW_URL = 'https://new.example.org/after-reset'
const SCOPE_LABELS = ['完整书签树（默认）', '仅收藏夹栏', '仅其他书签']

type AccountHeaders = Record<string, string>
interface AccountBookmark { id: string; title: string; url_raw: string; folder_id: string }

async function accountJson<T>(resource: string, headers: AccountHeaders): Promise<T> {
    const res = await fetch(`${AUTH_BASE}/api/v1${resource}`, { headers })
    const raw = await res.text()
    expect(res.ok, `${resource}: ${raw}`).toBe(true)
    return JSON.parse(raw) as T
}

async function accountBookmarks(headers: AccountHeaders): Promise<AccountBookmark[]> {
    return accountJson('/bookmarks', headers)
}

async function currentReimport(page: Page, headers: AccountHeaders): Promise<BrowserReimportTask | null> {
    const { mfDeviceId } = await page.evaluate(() => chrome.storage.local.get('mfDeviceId'))
    expect(typeof mfDeviceId).toBe('string')
    return (await accountJson<{ task: BrowserReimportTask | null }>(
        `/bookmarks/reimport/tasks/current?deviceId=${encodeURIComponent(mfDeviceId)}`, headers,
    )).task
}

async function expectImportEntries(page: Page): Promise<void> {
    await expect(page.locator('main #reimport-row button')).toHaveText(['补入缺失书签…', '从浏览器重新导入…'])
    await expect(page.locator('#realign-run, #resetimport-run, #reimport-scope')).toHaveCount(0)
    await expect(page.locator('main').getByLabel('来源范围', { exact: true })).toHaveCount(0)
    for (const id of ['missing-dialog', 'browser-reimport-dialog']) {
        // 闭合 dialog 的选项仍在 DOM，不能用只检索可见可访问树的 getByRole('option')。
        const select = page.locator(`#${id} select`)
        await expect(select.locator('option')).toHaveText(SCOPE_LABELS)
        await expect(select.locator('option[value="all"]')).toHaveCount(1)
        await expect(select.locator('option[value="bar"]')).toHaveCount(1)
        await expect(select.locator('option[value="other"]')).toHaveCount(1)
        await expect(select).toHaveValue('all')
    }
}

async function expectPauseReleased(page: Page): Promise<void> {
    await expect.poll(() => page.evaluate(() => chrome.storage.local.get(['favoritesSync', 'mfBrowserWritePause'])))
        .toEqual({ favoritesSync: false, mfBrowserWritePause: null })
}

test('D151 两个原生入口：真实预检、整库重导不自动下载；主动下载原备份且浏览器树不变', async ({}, testInfo) => {
    const { ctx, page, headers } = await openResetOptions()
    try {
        const before = await page.evaluate(async url => {
            const folder = await chrome.bookmarks.create({ parentId: '1', title: '重导目录' })
            await chrome.bookmarks.create({ parentId: folder.id, title: '新书签', url })
            return chrome.bookmarks.getTree()
        }, NEW_URL)
        const downloads: string[] = []
        const forbidden: string[] = []
        page.on('download', download => downloads.push(download.suggestedFilename()))
        page.on('request', request => {
            const pathname = new URL(request.url()).pathname
            if (pathname === '/api/v1/export/user' || /^\/api\/v1\/bookmarks\/(reset-library|realign|ingest)$/.test(pathname))
                forbidden.push(pathname)
        })
        await expectImportEntries(page)
        await page.getByRole('button', { name: '从浏览器重新导入…', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog).toBeVisible()
        await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
        await expect(dialog.getByLabel('来源范围', { exact: true })).toHaveValue('all')
        await expect(dialog.locator('#browser-reimport-source')).toContainText('来源有效链接：1 条')
        for (const [id, value] of [['bookmarks', '1'], ['folders', '1'], ['materials', '0'], ['private', '0']])
            await expect(dialog.locator(`#reimport-count-${id}`)).toHaveText(value)
        await expect(dialog.locator('#browser-reimport-msg')).toHaveAttribute('role', 'status')
        await expect(dialog.locator('#browser-reimport-warning')).toContainText('来源范围不限制整库清空')
        await expect(dialog.getByRole('button', { name: '备份并重新导入', exact: true })).toBeEnabled()
        await page.screenshot({ path: testInfo.outputPath('options-reimport-preflight.png'), fullPage: true })

        const committed = page.waitForResponse(response => response.request().method() === 'POST' &&
            new URL(response.url()).pathname.startsWith(`${REIMPORT_API}/tasks/`) && response.url().endsWith('/commit'))
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        const response = await committed
        expect(response.status()).toBe(200)
        const task = (await response.json()) as BrowserReimportTask
        expect(task).toMatchObject({
            state: 'completed', total: 1, received: 1, scope: 'all',
            before: { bookmarks: 1, folders: 1, materials: 0, privateBookmarks: 0 },
            report: { imported: 1, skippedDuplicate: 0, skippedInvalid: 0, privateRestored: 0 },
            backup: { filename: expect.any(String), createdAt: expect.any(String) }, error: null,
        })
        await expect(dialog.locator('#browser-reimport-report')).toContainText('重新导入完成：入库 1 条')
        await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeEnabled()
        await expect(page.locator('#msg-reimport')).toContainText('重新导入完成')
        await expect(dialog.locator('#browser-reimport-backup')).toContainText(task.backup!.filename)
        await expect(dialog.locator('#browser-reimport-count-title')).toHaveText('本次操作前的全库数据')
        expect(downloads).toEqual([])
        expect(forbidden).toEqual([])
        expect((await accountBookmarks(headers)).map(b => b.url_raw)).toEqual([NEW_URL])
        expect(await page.evaluate(() => chrome.bookmarks.getTree())).toEqual(before)
        await expectPauseReleased(page)
        await page.screenshot({ path: testInfo.outputPath('options-reimport-complete.png'), fullPage: true })

        const backupResponse = page.waitForResponse(response => response.request().method() === 'GET' &&
            new URL(response.url()).pathname === `${REIMPORT_API}/tasks/${task.id}/backup`)
        const downloaded = page.waitForEvent('download')
        await dialog.getByRole('button', { name: '下载本次原始备份', exact: true }).click()
        const attachment = await backupResponse
        expect(attachment.status()).toBe(200)
        expect(attachment.headers()['content-disposition']).toContain('attachment;')
        const download = await downloaded
        expect(download.suggestedFilename()).toBe(task.backup!.filename)
        const file = testInfo.outputPath('backup.json')
        await download.saveAs(file)
        // 下载内容只作为 JSON 数据读取，不执行、不作为脚本或项目加载。
        const backup = JSON.parse(readFileSync(file, 'utf8')) as { bookmarks: Array<{ url_raw: string }> }
        expect(backup.bookmarks.map(b => b.url_raw)).toContain(OLD_URL)
        expect(backup.bookmarks.map(b => b.url_raw)).not.toContain(NEW_URL)
        expect(downloads).toEqual([task.backup!.filename])
        expect(forbidden).toEqual([])
        await dialog.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(dialog).not.toBeVisible()
        await expect(page.locator('#browser-reimport-run')).toBeFocused()
        // 已完成任务重开先展示原结果与备份，不把再次打开当作新确认。
        await page.locator('#browser-reimport-run').click()
        await expect(dialog.locator('#browser-reimport-report')).toContainText('重新导入完成')
        await expect(dialog.locator('#browser-reimport-confirm')).toBeHidden()
        await dialog.getByRole('button', { name: '重新读取与预检', exact: true }).click()
        await expect(dialog.locator('#browser-reimport-confirm')).toBeEnabled()
        await expect(dialog.locator('#reimport-count-bookmarks')).toHaveText('1')
        expect((await currentReimport(page, headers))?.id).toBe(task.id)
    } catch (error) {
        await page.screenshot({ path: testInfo.outputPath('options-reimport-failure.png'), fullPage: true })
        throw error
    } finally {
        await ctx.close()
    }
})

test('D151 其他书签来源为空时禁确认、不建任务、不清空管理台', async () => {
    const { ctx, page, headers } = await openResetOptions()
    try {
        const before = await accountBookmarks(headers)
        const writes: string[] = []
        page.on('request', request => {
            if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/v1/bookmarks/'))
                writes.push(request.url())
        })
        await page.locator('#browser-reimport-run').click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog.getByLabel('来源范围', { exact: true })).toBeEnabled()
        await dialog.getByLabel('来源范围', { exact: true }).selectOption('other')
        await expect(dialog.locator('#browser-reimport-source')).toContainText('来源有效链接：0 条')
        await expect(dialog.locator('#browser-reimport-msg')).toContainText('未创建任务，也不会清空管理台')
        await expect(dialog.locator('#browser-reimport-confirm')).toBeDisabled()
        await expect(dialog.locator('#reimport-count-bookmarks')).toHaveText('1')
        expect(writes).toEqual([])
        expect(await accountBookmarks(headers)).toEqual(before)
        expect(await currentReimport(page, headers)).toBeNull()
        await dialog.getByRole('button', { name: '取消', exact: true }).click()
        await expect(dialog).not.toBeVisible()
    } finally {
        await ctx.close()
    }
})

test('D151 真实服务器备份目录失败：dialog 说明原因，任务 failed，旧库未替换', async () => {
    const { ctx, page, headers } = await openResetOptions()
    try {
        await page.evaluate(url => chrome.bookmarks.create({ parentId: '1', title: '待重导', url }), NEW_URL)
        const before = await accountBookmarks(headers)
        const preflight = await accountJson<BrowserReimportPreflight>('/bookmarks/reimport/preflight', headers)
        const ownerHash = createHash('sha256').update(preflight.accountId).digest('hex')
        const backupRoot = path.join(authServerDataDir(), 'backups', 'browser-reimport')
        mkdirSync(backupRoot, { recursive: true })
        // 仅占用本例独立账号尚不存在的哈希子目录；不删、不覆盖其他账号或迁移备份。
        const blocker = path.join(backupRoot, ownerHash)
        writeFileSync(blocker, 'D151 fixture: not a directory', { flag: 'wx' })
        await page.locator('#browser-reimport-run').click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog.locator('#browser-reimport-confirm')).toBeEnabled()
        const failedResponse = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/commit'))
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        const response = await failedResponse
        expect(response.status()).toBe(500)
        expect(await response.json()).toMatchObject({ error: 'backup_failed', hint: expect.any(String) })
        await expect(dialog.locator('#browser-reimport-msg')).toContainText('备份失败')
        await expect(dialog.locator('#browser-reimport-report')).toContainText('原库未替换')
        await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeEnabled()
        const task = await currentReimport(page, headers)
        expect(task).toMatchObject({ state: 'failed', backup: null, error: { code: 'backup_failed' } })
        expect(await accountBookmarks(headers)).toEqual(before)
        expect(readFileSync(blocker, 'utf8')).toBe('D151 fixture: not a directory')
        await expect(dialog.getByRole('button', { name: '下载本次原始备份', exact: true })).toBeHidden()
        await expectPauseReleased(page)
    } finally {
        await ctx.close()
    }
})

test('D151 暂存响应挂起时可取消：服务端 cancelled、旧库完整、不发 commit', async () => {
    const { ctx, page, headers } = await openResetOptions()
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    try {
        await page.evaluate(url => chrome.bookmarks.create({ parentId: '1', title: '可取消来源', url }), NEW_URL)
        const before = await accountBookmarks(headers)
        let staged: BrowserReimportTask | null = null
        let commits = 0
        page.on('request', request => {
            if (request.method() === 'POST' && request.url().endsWith('/commit')) commits++
        })
        await page.route(`${AUTH_BASE}${REIMPORT_API}/tasks/*/batches`, async route => {
            const response = await route.fetch() // 真正暂存成功，再挂住回包；不是伪造 Task。
            expect(response.ok()).toBe(true)
            staged = (await response.json()) as BrowserReimportTask
            await held
            await route.fulfill({ response }).catch(() => {}) // 取消/卸载后浏览器可以已销毁 route。
        })
        await page.locator('#browser-reimport-run').click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog.locator('#browser-reimport-confirm')).toBeEnabled()
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        await expect.poll(() => staged?.received).toBe(1)
        const uploading = staged as unknown as BrowserReimportTask
        expect(uploading.state).toBe('uploading')
        expect(await accountBookmarks(headers)).toEqual(before)
        expect((await page.evaluate(() => chrome.storage.local.get('mfBrowserWritePause'))).mfBrowserWritePause)
            .toMatchObject({ leaseId: uploading.clientKey, serverUrl: AUTH_BASE })
        const cancelled = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/cancel'))
        await dialog.getByRole('button', { name: '取消重新导入', exact: true }).click()
        await expect(dialog.locator('#browser-reimport-msg')).toContainText('取消')
        release() // 已要求取消，放行在途回包；下一步必须是取消，而不是提交。
        const response = await cancelled
        expect(response.status()).toBe(200)
        expect(await response.json()).toMatchObject({ id: uploading.id, state: 'cancelled' })
        await expect(dialog).not.toBeVisible()
        await expect(page.locator('#msg-reimport')).toContainText('已取消')
        expect(await currentReimport(page, headers)).toMatchObject({ id: uploading.id, state: 'cancelled', backup: null })
        expect(await accountBookmarks(headers)).toEqual(before)
        expect(commits).toBe(0)
        await expectPauseReleased(page)
    } finally {
        release()
        await ctx.close()
    }
})

test('D151 暂存中刷新只恢复 current，不续批或自动提交；恢复后取消用原 clientKey 解暂停', async () => {
    const { ctx, page, headers } = await openResetOptions()
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    try {
        await page.evaluate(url => chrome.bookmarks.create({ parentId: '1', title: '刷新前来源', url }), NEW_URL)
        const before = await accountBookmarks(headers)
        let staged: BrowserReimportTask | null = null
        let batches = 0
        let commits = 0
        page.on('request', request => {
            if (request.method() !== 'POST') return
            if (request.url().endsWith('/batches')) batches++
            if (request.url().endsWith('/commit')) commits++
        })
        await page.route(`${AUTH_BASE}${REIMPORT_API}/tasks/*/batches`, async route => {
            const response = await route.fetch()
            expect(response.ok()).toBe(true)
            staged = (await response.json()) as BrowserReimportTask
            await held
            await route.fulfill({ response }).catch(() => {}) // reload 中止旧页面的响应接收。
        })
        await page.locator('#browser-reimport-run').click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog.locator('#browser-reimport-confirm')).toBeEnabled()
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        await expect.poll(() => staged?.received).toBe(1)
        const uploading = staged as unknown as BrowserReimportTask
        const recoveredResponse = page.waitForResponse(response => response.request().method() === 'GET' &&
            new URL(response.url()).pathname === `${REIMPORT_API}/tasks/current`)
        await page.reload({ waitUntil: 'domcontentloaded' })
        expect(await (await recoveredResponse).json()).toMatchObject({ task: { id: uploading.id, clientKey: uploading.clientKey, state: 'uploading', received: 1 } })
        await expect(page.locator('#msg-reimport')).toContainText('刷新后不自动续传或提交')
        expect((await page.evaluate(() => chrome.storage.local.get('mfBrowserWritePause'))).mfBrowserWritePause)
            .toMatchObject({ leaseId: uploading.clientKey, serverUrl: AUTH_BASE })
        await page.locator('#browser-reimport-run').click()
        await expect(dialog).toBeVisible()
        await expect(dialog.locator('#browser-reimport-confirm')).toBeHidden()
        await expect(dialog.getByRole('button', { name: '刷新任务状态', exact: true })).toBeEnabled()
        await expect(dialog.locator('#browser-reimport-msg')).toContainText('已暂存 1/1 条')
        await dialog.getByRole('button', { name: '刷新任务状态', exact: true }).click()
        await expect(dialog.getByRole('button', { name: '刷新任务状态', exact: true })).toBeEnabled()
        expect(await currentReimport(page, headers)).toMatchObject({ id: uploading.id, received: 1, state: 'uploading' })
        expect(batches).toBe(1)
        expect(commits).toBe(0)
        expect(await accountBookmarks(headers)).toEqual(before)
        release()
        await dialog.getByRole('button', { name: '取消重新导入', exact: true }).click()
        await expect(dialog).not.toBeVisible()
        expect(await currentReimport(page, headers)).toMatchObject({ id: uploading.id, state: 'cancelled' })
        expect(await accountBookmarks(headers)).toEqual(before)
        expect(batches).toBe(1)
        expect(commits).toBe(0)
        await expectPauseReleased(page)
    } finally {
        release()
        await ctx.close()
    }
})

test('D151 补入 dialog 只增加缺失 URL，已有书签标题/目录原样不移动', async () => {
    const { ctx, page, headers } = await openResetOptions()
    try {
        const old = (await accountBookmarks(headers))[0]!
        const before = await page.evaluate(async ({ oldUrl, newUrl }) => {
            const folder = await chrome.bookmarks.create({ parentId: '1', title: '浏览器的新目录' })
            await chrome.bookmarks.create({ parentId: folder.id, title: '不应覆盖旧标题', url: oldUrl })
            await chrome.bookmarks.create({ parentId: folder.id, title: '缺失新书签', url: newUrl })
            return chrome.bookmarks.getTree()
        }, { oldUrl: OLD_URL, newUrl: NEW_URL })
        const forbidden: string[] = []
        page.on('request', request => {
            const pathname = new URL(request.url()).pathname
            if (request.method() === 'POST' && (pathname.startsWith(REIMPORT_API) || /\/(reset-library|realign)$/.test(pathname)))
                forbidden.push(pathname)
        })
        await page.getByRole('button', { name: '补入缺失书签…', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '补入缺失书签', exact: true })
        await expect(dialog).toBeVisible()
        await expect(dialog.getByRole('button', { name: '取消', exact: true })).toBeFocused()
        await expect(dialog.getByLabel('来源范围', { exact: true })).toHaveValue('all')
        await dialog.getByLabel('来源范围', { exact: true }).selectOption('bar')
        await expect(dialog.locator('#missing-source')).toContainText('来源有效链接：2 条')
        await expect(dialog.locator('#missing-confirm')).toBeEnabled()
        await dialog.getByRole('button', { name: '补入缺失书签', exact: true }).click()
        await expect(dialog.locator('#missing-msg')).toContainText('补入完成：新增 1 条 · 已存在 1 条原样保留')
        await expect(dialog.locator('#missing-msg')).toContainText('未移动、未改目录')
        const items = await accountBookmarks(headers)
        expect(items).toHaveLength(2)
        expect(items.find(b => b.id === old.id)).toEqual(old)
        expect(items.find(b => b.url_raw === NEW_URL)).toMatchObject({ title: '缺失新书签' })
        const folders = await accountJson<Array<{ id: string; name: string }>>('/folders', headers)
        expect(folders.find(f => f.id === old.folder_id)?.name).toBe('旧目录')
        expect(forbidden).toEqual([])
        expect(await currentReimport(page, headers)).toBeNull()
        expect(await page.evaluate(() => chrome.bookmarks.getTree())).toEqual(before)
        await dialog.getByRole('button', { name: '关闭', exact: true }).click()
        await expect(dialog).not.toBeVisible()
    } finally {
        await ctx.close()
    }
})

test('D151 只选其他书签仍明确整库替换，仅导入 other 来源且本机树不变', async () => {
    const { ctx, page, headers } = await openResetOptions()
    try {
        const otherUrl = 'https://other.example.org/only-other'
        const before = await page.evaluate(async ({ barUrl, otherUrl }) => {
            await chrome.bookmarks.create({ parentId: '1', title: '不应入库的收藏夹栏来源', url: barUrl })
            const folder = await chrome.bookmarks.create({ parentId: '2', title: '其他来源' })
            await chrome.bookmarks.create({ parentId: folder.id, title: '其他范围书签', url: otherUrl })
            return chrome.bookmarks.getTree()
        }, { barUrl: NEW_URL, otherUrl })
        await page.locator('#browser-reimport-run').click()
        const dialog = page.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog.getByLabel('来源范围', { exact: true })).toBeEnabled()
        await dialog.getByLabel('来源范围', { exact: true }).selectOption('other')
        await expect(dialog.locator('#browser-reimport-source')).toContainText('来源有效链接：1 条')
        await expect(dialog.locator('#browser-reimport-warning')).toContainText('来源范围不限制整库清空')
        await expect(dialog.locator('#browser-reimport-description')).toContainText('替换整个管理台书签库')
        await expect(dialog.locator('#reimport-count-bookmarks')).toHaveText('1')
        await expect(dialog.locator('#browser-reimport-confirm')).toBeEnabled()
        const committed = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/commit'))
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        const response = await committed
        expect(response.status()).toBe(200)
        expect(await response.json()).toMatchObject({ state: 'completed', scope: 'other', total: 1, report: { imported: 1 } })
        await expect(dialog.locator('#browser-reimport-report')).toContainText('重新导入完成：入库 1 条')
        await expect(dialog.getByRole('button', { name: '关闭', exact: true })).toBeEnabled()
        expect((await accountBookmarks(headers)).map(b => b.url_raw)).toEqual([otherUrl])
        expect((await accountJson<Array<{ name: string }>>('/folders', headers)).map(f => f.name)).not.toContain('旧目录')
        expect(await page.evaluate(() => chrome.bookmarks.getTree())).toEqual(before)
        await expectPauseReleased(page)
    } finally {
        await ctx.close()
    }
})

test('options 五模块图标、自动概览与管理台深链；窄屏和深色不溢出', async ({}, testInfo) => {
    const { ctx, page } = await openOptions()
    try {
        // 无点击：进入页面即展示真实统计，五个模块标题都有同规格 SVG。
        await expectStats(page)
        await expect(page.getByRole('heading', { level: 1 })).toHaveText('插件设置')
        await expect(page.locator('main h2')).toHaveText(['服务与账号', '收藏夹双向同步', '收纳盒', '管理台设置', '关于'])
        await expect(page.locator('main h2 svg[aria-hidden="true"]')).toHaveCount(5)
        await expect(page.locator('main h2').first()).toHaveCSS('font-size', '18px')
        await expect(page.locator('main h2').first()).toHaveCSS('font-weight', '700')
        await expect(page.locator('#notify-group, .notify-opt')).toHaveCount(0)
        // D151：仅保留两个入口，两个 dialog 各自拥有范围选择，主页面不再共享 scope。
        await expectImportEntries(page)
        await expect(page.getByText('本地模式（预留', { exact: false })).toHaveCount(0)
        await expect(page.getByLabel('当前服务')).toBeVisible()
        await expect(page.getByLabel('投递文件夹位置')).toBeVisible()
        await page.screenshot({ path: testInfo.outputPath('options-desktop.png'), fullPage: true })

        for (const [id, hash] of [
            ['open-admin', 'overview'],
            ['open-notification-settings', 'settings/notify'],
            ['open-privacy-settings', 'settings/privacy'],
        ]) {
            const nextPage = ctx.waitForEvent('page')
            await page.locator(`#${id}`).click()
            const opened = await nextPage
            await expect(opened).toHaveURL(`${AUTH_BASE}/#${hash}`)
            expect(new URL(opened.url()).search).toBe('') // 不在 URL 中传递插件令牌
            await opened.close()
        }

        await page.setViewportSize({ width: 390, height: 844 })
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('options-narrow.png'), fullPage: true })
        await page.emulateMedia({ colorScheme: 'dark' })
        await expect(page.getByRole('heading', { name: '服务与账号', exact: true })).toBeVisible()
        await page.getByLabel('当前服务').focus()
        await page.keyboard.press('Tab')
        await expect(page.locator('#add-toggle')).toBeFocused()
        await expect(page.locator('#add-toggle')).toHaveCSS('outline-color', 'rgb(129, 140, 248)')
        await expect(page.locator('#add-toggle')).toHaveCSS('outline-width', '2px')
        await page.screenshot({ path: testInfo.outputPath('options-dark.png'), fullPage: true })

        // 可选的页面内设计审计：使用真实扩展上下文，避免 file:// 误报模块脚本与品牌资源。
        if (process.env.MF_DESIGN_AUDIT_SCRIPT) {
            const script = readFileSync(process.env.MF_DESIGN_AUDIT_SCRIPT, 'utf8')
            for (const scheme of ['light', 'dark'] as const) {
                await page.emulateMedia({ colorScheme: scheme })
                for (const width of [1440, 768, 390]) {
                    await page.setViewportSize({ width, height: 900 })
                    const report = (await page.evaluate(script)) as {
                        mustFix: Record<string, unknown>
                        advisory: Record<string, unknown>
                    }
                    await testInfo.attach(`options-audit-${scheme}-${width}`, {
                        body: JSON.stringify(report),
                        contentType: 'application/json',
                    })
                    // 扩展到其配置服务的 API 请求是项目必要资源，不是设计稿外链依赖。
                    const { externalResource: _apiRequests, ...defects } = report.mustFix
                    expect(defects).toEqual({})
                }
            }
        }
    } finally {
        await ctx.close()
    }
})

test('登录与切换账号后概览自动刷新，不显示上个账号的数据', async () => {
    const { ctx, page } = await openOptions(false)
    try {
        await expect(page.locator('#stats')).toContainText('请先登录或重新登录')
        await page.getByLabel('用户名', { exact: true }).fill(FIXTURE_ADMIN.username)
        await page.getByLabel('密码', { exact: true }).fill(FIXTURE_ADMIN.password)
        await page.getByRole('button', { name: '登录', exact: true }).click()
        await expect(page.locator('#acct-in')).toBeVisible()
        await expectStats(page)
        await page.getByRole('button', { name: '切换账号', exact: true }).click()
        await expect(page.locator('#acct-out')).toBeVisible()
        await expect(page.locator('#stats dd')).toHaveCount(0)
        await expect(page.locator('#stats')).toContainText('请先登录或重新登录')
    } finally {
        await ctx.close()
    }
})

test('切服务作废旧概览与模型请求，新服务不能被旧响应覆写', async () => {
    const { ctx, page } = await openOptions()
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => {
        release = resolve
    })
    try {
        await expectStats(page)
        let started = 0
        await page.route(`${AUTH_BASE}/api/v1/{stats,settings/providers}`, async route => {
            started++
            await held
            await route
                .fulfill({
                    json: route.request().url().endsWith('/stats')
                        ? { total: 99999, folders: 99999, navSites: 99999 }
                        : [{ enabled: 1, purpose_models: { organize: '旧服务模型' } }],
                })
                .catch(() => {}) // 切服主动中止请求，浏览器可已销毁 route。
        })
        await page.getByRole('button', { name: '刷新服务端概览' }).click()
        await expect.poll(() => started).toBe(2)
        await page.getByLabel('当前服务').selectOption(BASE)
        await expect(page.locator('#conn-url')).toHaveText(BASE)
        await expect(page.locator('#stats dd')).toHaveCount(3)
        await expect(page.locator('#about-model')).toHaveText('未配置，使用规则引擎')
        release()
        await expect(page.locator('#stats')).not.toContainText('99999')
        await expect(page.locator('#about-model')).not.toContainText('旧服务模型')
    } finally {
        release()
        await ctx.close()
    }
})

test('概览失败可见且刷新重试；慢模型不阻塞统计或本机配置', async () => {
    const { ctx, page } = await openOptions()
    let release: () => void = () => {}
    const held = new Promise<void>(resolve => {
        release = resolve
    })
    try {
        await expectStats(page)
        await page.route(`${AUTH_BASE}/api/v1/stats`, route =>
            route.fulfill({ status: 503, json: { error: 'test_unavailable' } }),
        )
        await page.getByRole('button', { name: '刷新服务端概览' }).click()
        await expect(page.locator('#stats')).toContainText('HTTP 503')
        await expect(page.locator('#refresh')).toBeEnabled()
        await page.unroute(`${AUTH_BASE}/api/v1/stats`)
        await page.route(`${AUTH_BASE}/api/v1/settings/providers`, async route => {
            await held
            await route.fulfill({ json: [] }).catch(() => {})
        })
        await page.getByRole('button', { name: '刷新服务端概览' }).click()
        await expectStats(page)
        await expect(page.locator('#stats')).toHaveAttribute('aria-busy', 'false')
        await expect(page.locator('#refresh')).toBeDisabled()
        await expect(page.locator('#sync-master')).toBeEnabled()
        await expect(page.locator('#inbox-parent')).toBeEnabled()
        release()
        await expect(page.locator('#refresh')).toBeEnabled()
        await expect(page.locator('#about-model')).toHaveText('未配置，使用规则引擎')
    } finally {
        release()
        await ctx.close()
    }
})
