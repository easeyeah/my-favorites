import { attachFixtureAccount } from './fixtures'
import { test, expect, chromium, type BrowserContext, type Page } from '@playwright/test'
import { cpSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import type { BrowserReimportPreflight, BrowserReimportTask } from '../../../packages/shared/src/domains/bookmark/reimport'
import {
    AUTH_BASE,
    authServerDataDir,
    createAuthUser,
    BASE,
    EXTENSION_PATH,
    FIXTURE_ADMIN,
    startAuthServer,
    startServer,
    stopServer,
    withStrayBlock,
} from './fixtures'

let token = ''


test.beforeAll(async () => {
    await startServer()
    await startAuthServer()
    const login = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({...FIXTURE_ADMIN,label:'extension'}),
    })
    expect(login.ok).toBe(true)
    token = ((await login.json()) as { token: string }).token
})
test.afterAll(() => stopServer())

async function openOptions(logged = true, accountToken = token, extensionPath = EXTENSION_PATH): Promise<{ ctx: BrowserContext; page: Page }> {
    const ctx = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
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
        await page.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`)
        await page.waitForLoadState('domcontentloaded')
        await expect(page.getByText(logged?'打开管理台':'连接你的书签库',{exact:true})).toBeVisible()
        return { ctx, page }
    } catch (err) {
        await ctx.close()
        throw err
    }
}

/** 破坏性重导只在独立测试账号里执行，不接触其他用例的数据。 */
async function openResetOptions(): Promise<{ ctx: BrowserContext; page: Page; headers: Record<string, string> }> {
    const { token: accountToken } = await createAuthUser(`reset-${Date.now()}`, 'reset-test-password')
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
    const {ctx,page}=await openOptions(true,accountToken)
    await page.goto(new URL('imports.html',page.url()).href)
    return {ctx,page,headers}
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

test('D195 插件衔接管理台，控制当前浏览器，核对导入窗口与账号隔离', async ({}, testInfo) => {
    const { ctx, page } = await openOptions()
    try {
        await expect(page.locator('#sync-master,#stats,#inbox-parent')).toHaveCount(0)
        await expect(page.getByLabel('管理插件连接')).toBeVisible()
        await page.evaluate(()=>{window.close=()=>{}})
        await page.getByLabel('管理插件连接').click()
        await page.screenshot({ path: testInfo.outputPath('connection.png') })
        await page.getByText('返回',{exact:true}).click()
        const next = ctx.waitForEvent('page')
        await page.getByText('打开管理台',{exact:true}).click()
        const admin = await next
        await admin.waitForURL(AUTH_BASE + '/#overview')
        await expect.poll(() => admin.evaluate(() => !!localStorage.getItem('mf-admin-token'))).toBe(true)
        expect(await admin.evaluate(() => localStorage.getItem('mf-admin-token'))).not.toBe(token)
        await admin.goto(AUTH_BASE + '/#settings/browser')
        await expect(admin.locator('#sync-master')).toBeVisible()
        await admin.screenshot({ path: testInfo.outputPath('browser.png') })
        // 同一浏览器的另一个服务即使持有有效票据，也不能控制本机插件。
        const foreign = await ctx.newPage()
        await foreign.goto(BASE + '/')
        const issued = await fetch(AUTH_BASE + '/api/v1/auth/browser-ticket', {
            method: 'POST',
            headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'enable' }),
        })
        expect(issued.ok).toBe(true)
        const rejected = await foreign.evaluate(
            ({ id, code }) => chrome.runtime.sendMessage(id, { action: 'enable', code }),
            { id: new URL(page.url()).host, code: (await issued.json()).code },
        )
        expect(rejected).toBeFalsy()
        expect(await page.evaluate(async () => !!(await chrome.storage.local.get('favoritesSync')).favoritesSync)).toBe(
            false,
        )
        await foreign.close()
        await admin.locator('#sync-master').check()
        await expect(admin.locator('#sync-status-line')).toContainText('同步完成', { timeout: 20000 })
        await admin.locator('#sync-master').uncheck()
        await expect(admin.locator('#sync-status-line')).toContainText('关闭')
        await admin.getByLabel('投递文件夹位置').selectOption('2')
        await expect
            .poll(() => page.evaluate(async () => (await chrome.storage.local.get('inboxParent')).inboxParent))
            .toBe('2')
        await admin.goto(AUTH_BASE + '/#settings/data')
        const popup = ctx.waitForEvent('page')
        await admin.getByText('补入缺失书签…').click()
        const dialog = await popup
        await expect(dialog.locator('#missing-dialog')).toBeVisible()
        await dialog.close()
        await admin.getByText('高级操作 · 替换整个书签库').click()
        const full = ctx.waitForEvent('page')
        await admin.getByText('从浏览器重新导入…').click()
        const replace = await full
        await expect(replace.locator('#browser-reimport-dialog')).toBeVisible()
        await replace.close()
        const other = await createAuthUser('other195', 'different-195')
        await admin.evaluate(t => localStorage.setItem('mf-admin-token', t), other.token)
        await admin.reload()
        const mismatchStatus = admin.getByRole('button', { name: '账号不一致' })
        await expect(mismatchStatus).toBeVisible()
        await expect(admin.getByText('补入缺失书签…')).toHaveCount(0)
        await expect(admin.getByRole('button', { name: '导入 JSON 或 HTML…' })).toBeEnabled()
        await expect(admin.getByRole('region', { name: '浏览器连接' })).toHaveCount(0)
        await expect(admin.getByText(/插件使用了其他账号/)).toHaveCount(0)
        await mismatchStatus.click()
        await expect(admin.getByRole('region', { name: '浏览器连接' }).getByText(/插件使用了其他账号/)).toBeVisible()
        const mismatch = ctx.waitForEvent('page')
        await page.getByText('打开管理台',{exact:true}).click()
        await expect((await mismatch).getByText(/账号不一致/)).toBeVisible()
        await admin.goto(AUTH_BASE + '/#settings/account')
        await admin.getByRole('button', { name: '退出登录' }).click()
        await expect(admin.getByText(/插件登录的是其他账号/)).toBeVisible()
        expect(await page.evaluate(async () => (await chrome.storage.local.get('token')).token)).toBe(token)
    } finally {
        await ctx.close()
    }
})

test('D195 未配对时文件可用，连接后从弹窗打开；演示不调用插件', async ({}, testInfo) => {
    const { ctx, page } = await openOptions(false)
    try {
        await page.setViewportSize({ width: 360, height: 780 })
        await page.emulateMedia({ colorScheme: 'dark' })
        await expect(page.getByText('连接你的书签库')).toBeVisible()
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        await page.screenshot({ path: testInfo.outputPath('connection-mobile.png') })
        const web = await ctx.newPage()
        await web.goto(AUTH_BASE + '/')
        await web.evaluate(t => localStorage.setItem('mf-admin-token', t), token)
        await web.goto(AUTH_BASE + '/#settings/data')
        await web.reload()
        await expect(web.getByRole('button', { name: '浏览器未连接' })).toBeVisible()
        await expect(web.getByRole('region', { name: '浏览器连接' })).toHaveCount(0)
        await expect(web.getByText(/正在检查插件连接|请安装或重新加载插件|连接当前浏览器/)).toHaveCount(0)
        await expect(web.getByText('补入缺失书签…')).toHaveCount(0)
        await expect(web.getByRole('button', { name: '导出 JSON' })).toBeEnabled()
        await web.getByRole('button', { name: '导入 JSON 或 HTML…' }).click()
        await expect(web.getByRole('dialog', { name: '导入书签' })).toBeVisible()
        await web.keyboard.press('Escape')
        await expect(web.getByRole('dialog', { name: '导入书签' })).toHaveCount(0)
        await web.getByText('高级操作 · 替换整个书签库').click()
        await expect(web.getByText('从备份恢复（清空后重建）')).toBeVisible()
        await web.getByText('高级操作 · 替换整个书签库').click()
        await web.screenshot({ path: testInfo.outputPath('data-unpaired.png'), fullPage: true })
        await attachFixtureAccount(page)
        await expect(page.getByLabel('管理插件连接')).toBeVisible()
        await expect
            .poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('inboxExtId')).inboxExtId))
            .toBe(true)
        const popup = await ctx.newPage()
        await popup.setViewportSize({ width: 336, height: 548 })
        await popup.goto(new URL('popup.html', page.url()).href)
        await expect(popup.getByLabel('管理插件连接')).toBeVisible()
        await popup.screenshot({ path: testInfo.outputPath('popup.png') })
        const opened = ctx.waitForEvent('page')
        await popup.getByText('打开管理台').click()
        const admin = await opened
        await admin.waitForURL(AUTH_BASE + '/#overview')
        await expect(admin.getByText('设置', { exact: true }).first()).toBeVisible()
        expect(await admin.evaluate(() => localStorage.getItem('mf-admin-token'))).toBe(token)
        await page.getByLabel('管理插件连接').click()
        await page.getByText('断开连接').click()
        await page.getByText('确认断开').click()
        await expect(page.getByText('连接你的书签库')).toBeVisible()
        for (const route of ['browser', 'data']) {
            await web.goto(AUTH_BASE + '/?mock#settings/' + route)
            await expect(
                web.getByText(route === 'browser' ? '当前浏览器' : '补入缺失书签…', { exact: true }),
            ).toBeVisible()
            await web.screenshot({ path: testInfo.outputPath('mock-' + route + '.png'), fullPage: true })
        }
        await web.getByRole('button', { name: '补入缺失书签…' }).click()
        await expect(web.getByRole('alert')).toContainText('演示模式不会打开本机插件')
    } finally {
        await ctx.close()
    }
})

test('D220 网页先登录，在浏览器与同步查看安装和连接说明，配对不启同步', async ({}, testInfo) => {
    // 程序打开弹窗没有用户点击授予的 activeTab。只给隔离副本测试端口权限。
    const extension = testInfo.outputPath('test-extension')
    cpSync(EXTENSION_PATH, extension, {recursive:true})
    const manifestPath = path.join(extension,'manifest.json')
    const manifest = JSON.parse(readFileSync(manifestPath,'utf8'))
    manifest.host_permissions.push(AUTH_BASE+'/*')
    writeFileSync(manifestPath,JSON.stringify(manifest))
    const { ctx, page } = await openOptions(false,token,extension)
    try {
        const web = await ctx.newPage()
        await web.goto(AUTH_BASE + '/')
        await web.locator('#login-username').fill(FIXTURE_ADMIN.username)
        await web.locator('#login-password').fill(FIXTURE_ADMIN.password)
        await web.locator('button[type=submit]').click()
        const badge = web.getByRole('button', { name: '浏览器未连接' })
        await expect(badge).toBeVisible()
        await expect(web.getByRole('region', { name: '连接当前浏览器' })).toHaveCount(0)
        await badge.click()
        await expect(web).toHaveURL(AUTH_BASE + '/#settings/browser')
        const guide = web.getByRole('region', { name: '浏览器连接' })
        await expect(guide.getByText('当前浏览器尚未连接')).toBeVisible()
        await guide.getByText('安装插件').click()
        await expect(web.getByText(/选中包含 manifest/)).toBeVisible()
        await web.screenshot({path:testInfo.outputPath('browser-setup.png')})
        await guide.getByRole('button',{name:'连接浏览器',exact:true}).click()
        await expect(web.getByText('打开插件即可连接')).toBeVisible()
        await web.screenshot({path:testInfo.outputPath('pair.png')})
        await web.bringToFront()
        // Edge 工具栏弹窗不是普通标签，通过同一扩展的视图检查真实 UI。
        await page.evaluate(()=>chrome.action.openPopup())
        const popupText = () => page.evaluate(()=>chrome.extension.getViews({type:'popup'})[0]?.document.body.innerText)
        await expect.poll(popupText).toContain('浏览器已连接')
        expect(await popupText()).not.toContain('使用管理台账号连接')
        await expect(web.locator('#sync-master')).toBeVisible()
        await expect(web.locator('#sync-master')).not.toBeChecked()
        const extToken = await page.evaluate(async()=>(await chrome.storage.local.get('token')).token)
        expect(extToken).toBeTruthy()
        expect(extToken).not.toBe(await web.evaluate(()=>localStorage.getItem('mf-admin-token')))
        await page.evaluate(()=>chrome.extension.getViews({type:'popup'})[0]?.close())
        await web.reload()
        await expect(web.getByRole('button',{name:'浏览器已连接'})).toBeVisible()
        await expect(web.locator('#sync-master')).not.toBeChecked()
        await web.screenshot({path:testInfo.outputPath('connected.png')})
    } finally {
        await ctx.close()
        rmSync(extension,{recursive:true,force:true})
    }
})

test('D205 从插件发起，在原标签网页登录后自动连接，无需重新打开工具栏', async () => {
    const { ctx, page } = await openOptions(false, token)
    try {
        await page.getByText('服务连接').click()
        const next = ctx.waitForEvent('page')
        await page.getByText('保存并前往管理台').click()
        const web = await next
        await web.locator('#login-username').waitFor()
        // 同源的另一个标签即使拿到公开摘要，也没有原标签的启动授权。
        const worker = ctx.serviceWorkers()[0]!
        const challenge = await worker.evaluate(async () => (await chrome.storage.session.get('pairLaunch')).pairLaunch.challenge)
        const other = await ctx.newPage()
        await other.goto(AUTH_BASE + '/#settings/browser?pair=1')
        const response = await other.evaluate(({ id, challenge }) =>
            chrome.runtime.sendMessage(id, { action: 'pair', code: challenge }),
            { id: new URL(worker.url()).host, challenge })
        expect(response?.ok).not.toBe(true)
        expect(await worker.evaluate(async () => !!(await chrome.storage.local.get('token')).token)).toBe(false)
        await other.close()
        await web.bringToFront()
        await web.locator('#login-username').fill(FIXTURE_ADMIN.username)
        await web.locator('#login-password').fill(FIXTURE_ADMIN.password)
        await web.locator('button[type=submit]').click()
        await expect(web.getByRole('button', { name: '浏览器已连接' })).toBeVisible()
        await expect(web).toHaveURL(AUTH_BASE + '/#overview')
        await web.goto(AUTH_BASE + '/#settings/browser')
        await expect(web.locator('#sync-master')).toBeVisible()
        await expect(web.locator('#sync-master')).not.toBeChecked()
    } finally {
        await ctx.close()
    }
})

test('D206 管理台退出清除本机同账号插件，保留其他会话，再登录不恢复同步', async ({}, testInfo) => {
    const { ctx, page } = await openOptions(false)
    const sessionStatus = async (value: string) =>
        (await fetch(AUTH_BASE + '/api/v1/auth/me', { headers: { authorization: 'Bearer ' + value } })).status
    try {
        const next = ctx.waitForEvent('page')
        await page.getByRole('button', { name: '前往管理台登录' }).click()
        const web = await next
        const login = async () => {
            await web.locator('#login-username').fill(FIXTURE_ADMIN.username)
            await web.locator('#login-password').fill(FIXTURE_ADMIN.password)
            await web.locator('button[type=submit]').click()
            await expect(web.getByRole('button', { name: '浏览器已连接' })).toBeVisible()
            await expect(web.locator('#sync-master')).not.toBeChecked()
        }
        await login()
        const worker = ctx.serviceWorkers()[0]!
        const read = () => worker.evaluate(() => chrome.storage.local.get(['serverTokens','token','favoritesSync','accountName']))
        const ext = (await read()).token
        const browserToken = await web.evaluate(() => localStorage.getItem('mf-admin-token'))
        expect(ext).toBeTruthy()
        expect(browserToken).toBeTruthy()
        await web.locator('#sync-master').check()
        await expect(web.locator('#sync-status-line')).toContainText('同步完成', { timeout: 20000 })
        await web.goto(AUTH_BASE + '/#settings/account')
        await web.getByRole('button', { name: '退出登录' }).click()
        await expect(web.locator('#login-username')).toBeVisible({ timeout: 25000 })
        expect(await read()).toMatchObject({token:'',accountName:'',favoritesSync:false})
        expect((await read()).serverTokens[AUTH_BASE]).toBeUndefined()
        expect(await sessionStatus(ext)).toBe(401)
        expect(await sessionStatus(browserToken!)).toBe(401)
        expect(await sessionStatus(token)).toBe(200)
        const popup = await ctx.newPage()
        await popup.goto(new URL('popup.html',worker.url()).href)
        await expect(popup.getByText('连接你的书签库')).toBeVisible()
        await popup.getByRole('main').screenshot({path:testInfo.outputPath('logout.png')})
        await popup.close()
        await web.bringToFront()
        await login()
        expect((await read()).token).not.toBe(ext)
        expect(await sessionStatus((await read()).token)).toBe(200)
        // 联动退出后改用不同身份，不得自动把本机收藏连接到另一个书签库。
        await web.goto(AUTH_BASE + '/#settings/account')
        await web.getByRole('button', { name: '退出登录' }).click()
        await web.locator('#login-username').waitFor()
        const alternate = { username: 'alternate206', password: 'test-D206-account' }
        await createAuthUser(alternate.username, alternate.password)
        await web.locator('#login-username').fill(alternate.username)
        await web.locator('#login-password').fill(alternate.password)
        await web.locator('button[type=submit]').click()
        await expect(web.getByText('登录账号已更换，插件未自动连接。')).toBeVisible()
        expect((await read()).token).toBe('')
        // 模拟扩展已停用。网页仍须退出，并明确告知本机插件状态无法确认。
        await web.evaluate(() => localStorage.setItem('mf-browser-id', 'a'.repeat(32)))
        await web.goto(AUTH_BASE + '/#settings/account')
        await web.getByRole('button', { name: '退出登录' }).click()
        await expect(web.getByText(/无法确认插件是否退出/)).toBeVisible()
        expect(await web.evaluate(() => localStorage.getItem('mf-admin-token'))).toBeNull()
    } finally {
        await ctx.close()
    }
})
