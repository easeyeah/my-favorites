import { driveSync } from './sync-driver'
/** D151：真实 GUI 重导后手动重开同步，不复制目录、不折叠标准根。
 * 每例独立账号 + 空 userDataDir；仅使用 AUTH fixture，绝不清理树来制造通过。
 * helpers 沿用 options-ui 的启动顺序，但不 import spec（避免注册其他 tests）。
 */
import { test, expect, chromium, type BrowserContext, type Page, type TestInfo } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import type { BrowserReimportPreflight, BrowserReimportTask } from '../../../packages/shared/src/domains/bookmark/reimport'
import {
    AUTH_BASE,
    EXTENSION_PATH,
    createAuthUser,
    FIXTURE_ADMIN,
    ensureBlockProxy,
    startAuthServer,
    stopServer,
    withStrayBlock,
} from './fixtures'

test.setTimeout(60_000)
const OLD_URL = 'https://old.example.org/d151/old'
type Headers = Record<string, string>
interface Source { parentId: '1' | '2'; title: string; url?: string }
interface SeededFolder extends Source { id: string; bookmarkId?: string; bookmarkTitle?: string }
interface TreeNode { id: string; parentId?: string; title: string; url?: string; children?: TreeNode[] }
interface FolderSummary { id: string; parentId: string | null; title: string; directUrlCount: number }
interface BookmarkSummary { id: string; parentId: string | null; title: string; url: string }
interface LibraryFolder {
    id: string; parent_id: string | null; name: string; root: string; is_system_inbox: number
    source: string; created_at: string; rev: number
}
interface LibraryBookmark { id: string; folder_id: string; title: string; url_raw: string }
interface FolderIdentity { browser_folder_id: string; app_folder_id: string }
interface Snapshot {
    tree: TreeNode[]
    folders: FolderSummary[]
    bookmarks: BookmarkSummary[]
    libraryFolders: LibraryFolder[]
    libraryBookmarks: LibraryBookmark[]
    folderIdentities: FolderIdentity[]
}
interface SyncReply { error?: string; info?: { ok: boolean; state?: string; error?: string } }

test.beforeAll(async () => {
    await startAuthServer()
    const login = await fetch(`${AUTH_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(FIXTURE_ADMIN),
        signal: AbortSignal.timeout(5000),
    })
    expect(login.ok).toBe(true)
    expect((await login.json() as { token: string }).token).toBeTruthy()
    await ensureBlockProxy()
})
test.afterAll(() => stopServer())

async function api<T>(resource: string, headers: Headers, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${AUTH_BASE}/api/v1${resource}`, {
        ...init, headers, signal: AbortSignal.timeout(5000),
    })
    const raw = await response.text()
    expect(response.ok, `${resource}: HTTP ${response.status} ${raw}`).toBe(true)
    return JSON.parse(raw) as T
}

async function openOptions(): Promise<{ ctx: BrowserContext; page: Page; headers: Headers }> {
    // 破坏性重导只替换本例账号；两个用例不共用 owner 库或另一个用例的账号。
    const username = `resync-${randomUUID().slice(0, 12)}`
    const { token } = await createAuthUser(username, 'resync-fixture-password')
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    await api('/bookmarks/ingest', headers, {
        method: 'POST',
        body: JSON.stringify({
            idempotencyKey: 'resync-old',
            items: [{ url: OLD_URL, title: '重导前旧书签', folderPath: ['旧目录'] }],
        }),
    })
    const ctx = await chromium.launchPersistentContext('', withStrayBlock({
        channel: 'msedge', headless: true, timeout: 10_000,
        args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
        viewport: { width: 900, height: 1000 },
    }))
    try {
        ctx.setDefaultTimeout(8000)
        const sw = ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://')) ??
            await ctx.waitForEvent('serviceworker', {
                predicate: w => w.url().startsWith('chrome-extension://'), timeout: 10_000,
            })
        // 与 options-ui 同套路：页面 boot 前一次性注入完整连接信息，避免旧配置覆写。
        await sw.evaluate(({ base, token, username }) => chrome.storage.local.set({
            serverUrl: base, activeServer: base, accountName: username, token,
            serverTokens: { [base]: token }, servers: [{ url: base, label: '重导同步隔离测试' }],
            favoritesSync: false,
            favoritesSyncPref: false,
        }), { base: AUTH_BASE, token, username })
        const page = await ctx.newPage()
        await page.goto(`chrome-extension://${new URL(sw.url()).host}/popup.html`, { waitUntil: 'domcontentloaded' })
        await expect(page.getByLabel('管理插件连接')).toBeVisible()
        return { ctx, page, headers }
    } catch (error) {
        await ctx.close()
        throw error
    }
}

function summarize(tree: TreeNode[]): { folders: FolderSummary[]; bookmarks: BookmarkSummary[] } {
    const folders: FolderSummary[] = []
    const bookmarks: BookmarkSummary[] = []
    const visit = (nodes: TreeNode[]): void => {
        for (const node of nodes) {
            const common = { id: node.id, parentId: node.parentId ?? null, title: node.title }
            if (node.url) bookmarks.push({ ...common, url: node.url })
            else folders.push({ ...common, directUrlCount: (node.children ?? []).filter(child => !!child.url).length })
            visit(node.children ?? [])
        }
    }
    visit(tree)
    return { folders, bookmarks }
}

async function snapshot(page: Page, headers: Headers): Promise<Snapshot> {
    const { mfDeviceId } = await page.evaluate(() => chrome.storage.local.get('mfDeviceId'))
    expect(typeof mfDeviceId).toBe('string')
    const [tree, libraryFolders, libraryBookmarks, identity] = await Promise.all([
        page.evaluate(() => chrome.bookmarks.getTree()),
        api<LibraryFolder[]>('/folders', headers),
        api<LibraryBookmark[]>('/bookmarks?limit=100', headers),
        api<{ identities: FolderIdentity[] }>(`/browser/folder-identities?deviceId=${encodeURIComponent(mfDeviceId)}`, headers),
    ])
    return { tree, ...summarize(tree), libraryFolders, libraryBookmarks, folderIdentities: identity.identities }
}

/** 每个阶段都检查真实 root/name/parent 与 URL 落点，不从当前错误库态反推预期。
 * soft 只为继续记录手动开同步后的结果；任何重导阶段的错根/折叠仍让整例失败。
 */
function expectLibraryLocations(state: Snapshot, sources: SeededFolder[], phase: string, includeEmpty: boolean): void {
    const expected = sources.filter(source => includeEmpty || source.url)
    const folders = state.libraryFolders.filter(folder => folder.is_system_inbox !== 1)
    expect.soft(folders, `${phase}: 非系统目录总数`).toHaveLength(expected.length)
    const groups = new Map<string, LibraryFolder[]>()
    for (const folder of folders) {
        const key = JSON.stringify([folder.root, folder.parent_id, folder.name])
        groups.set(key, [...(groups.get(key) ?? []), folder])
    }
    expect.soft([...groups.values()].filter(group => group.length > 1), `${phase}: 同 root/父/名不能多出副本`).toEqual([])
    for (const source of expected) {
        const root = source.parentId === '1' ? 'bar' : 'other'
        const matches = folders.filter(folder => folder.root === root && folder.parent_id === null && folder.name === source.title)
        expect.soft(matches, `${phase}: root=${root} 顶级「${source.title}」必须恰一个`).toHaveLength(1)
        const urls = state.libraryBookmarks.filter(bookmark => bookmark.folder_id === matches[0]?.id).map(bookmark => bookmark.url_raw)
        expect.soft(urls, `${phase}: root=${root}「${source.title}」的 URL 不能跨根`).toEqual(source.url ? [source.url] : [])
        if (includeEmpty) {
            const identities = state.folderIdentities.filter(identity => identity.browser_folder_id === source.id)
            expect.soft(identities, `${phase}: 原浏览器目录 ${source.id} 必须有且只有一个身份`).toHaveLength(1)
            expect.soft(identities[0]?.app_folder_id, `${phase}: 原目录身份必须指向对应根的库目录`).toBe(matches[0]?.id)
        }
    }
    expect.soft(state.libraryBookmarks.map(bookmark => bookmark.url_raw).sort(), `${phase}: 不丢失、不复制、不复活旧 URL`)
        .toEqual(sources.flatMap(source => source.url ? [source.url] : []).sort())
}

function expectBrowserLocations(state: Snapshot, sources: SeededFolder[], phase: string): void {
    for (const rootId of ['1', '2']) expect.soft(state.folders.some(folder => folder.id === rootId), `${phase}: 保留标准根 ${rootId}`).toBe(true)
    for (const title of new Set(sources.map(source => source.title))) {
        expect.soft(state.folders.filter(folder => folder.title === title).map(folder => folder.id).sort(), `${phase}:「${title}」不能新建同名副本`)
            .toEqual(sources.filter(source => source.title === title).map(source => source.id).sort())
    }
    for (const source of sources) {
        expect.soft(state.folders.filter(folder => folder.parentId === source.parentId && folder.title === source.title), `${phase}: 原根下仅保留原目录 ID`)
            .toEqual([{ id: source.id, parentId: source.parentId, title: source.title, directUrlCount: source.url ? 1 : 0 }])
        if (source.url) {
            expect.soft(state.bookmarks.filter(bookmark => bookmark.url === source.url), `${phase}: 原 URL 节点 ID、标题、父目录不变`)
                .toEqual([{ id: source.bookmarkId, parentId: source.id, title: source.bookmarkTitle, url: source.url }])
        }
    }
}

async function syncNow(page: Page): Promise<SyncReply> {
    return page.evaluate(() => new Promise<SyncReply>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('sync-now 未在 10 秒内回包')), 10_000)
        chrome.runtime.sendMessage({ type: 'sync-now' }, response => {
            clearTimeout(timer)
            const error = chrome.runtime.lastError
            if (error) reject(new Error(error.message))
            else resolve(response)
        })
    }))
}

interface ReimportScenario {
    page: Page
    seeded: SeededFolder[]
    record: (phase: string) => Promise<Snapshot>
    evidence: Record<string, unknown>
}

async function exercise(
    sources: Source[],
    testInfo: TestInfo,
    afterReimport?: (scenario: ReimportScenario) => Promise<void>,
): Promise<void> {
    const { ctx, page, headers } = await openOptions()
    const states: Record<string, Snapshot> = {}
    const evidence: Record<string, unknown> = {}
    const record = async (phase: string): Promise<Snapshot> => {
        const state = states[phase] = await snapshot(page, headers)
        console.log(`[D151 ${phase}] ${JSON.stringify({
            folders: state.folders,
            libraryFolders: state.libraryFolders.map(folder => ({
                id: folder.id, parentId: folder.parent_id, title: folder.name, root: folder.root,
                source: folder.source, createdAt: folder.created_at, rev: folder.rev,
                browserFolderIds: state.folderIdentities.filter(identity => identity.app_folder_id === folder.id)
                    .map(identity => identity.browser_folder_id),
                directUrlCount: state.libraryBookmarks.filter(bookmark => bookmark.folder_id === folder.id).length,
            })),
        })}`)
        return state
    }
    try {
        expect((await driveSync(page,'status')).on).toBe(false)
        expect((await page.evaluate(() => chrome.storage.local.get('favoritesSync'))).favoritesSync).toBe(false)
        // 全新隔离 profile 必须本来就为空；禁止 remove/removeTree/merge 清理输入。
        expect(await page.evaluate(async () => Promise.all(['1', '2'].map(id => chrome.bookmarks.getChildren(id))))).toEqual([[], []])
        const seeded = await page.evaluate(async inputs => {
            const result: SeededFolder[] = []
            for (const input of inputs) {
                const folder = await chrome.bookmarks.create({ parentId: input.parentId, title: input.title })
                const bookmarkTitle = `${input.title} synthetic bookmark`
                const bookmark = input.url ? await chrome.bookmarks.create({ parentId: folder.id, title: bookmarkTitle, url: input.url }) : null
                result.push({ ...input, id: folder.id, ...(bookmark ? { bookmarkId: bookmark.id, bookmarkTitle } : {}) })
            }
            return result
        }, sources)
        evidence.seeded = seeded
        const before = await record('before')
        const preflight = await api<BrowserReimportPreflight>('/bookmarks/reimport/preflight', headers)
        evidence.preflight = preflight
        expect(preflight.counts).toEqual({ bookmarks: 1, folders: 1, materials: 0, privateBookmarks: 0 })
        expect(before.libraryBookmarks.map(bookmark => bookmark.url_raw)).toEqual([OLD_URL])

        const token = await page.evaluate(async () => (await chrome.storage.local.get('token')).token as string)
        const admin = await ctx.newPage()
        await admin.addInitScript(({ token, id }) => {
            localStorage.setItem('mf-admin-token', token)
            localStorage.setItem('mf-browser-id', id)
        }, { token, id: new URL(page.url()).host })
        await admin.goto(AUTH_BASE + '/#settings/data')
        await expect(admin.getByRole('button', { name: '从浏览器重新导入…' })).toBeVisible({ timeout: 15_000 })
        await admin.getByRole('button', { name: '从浏览器重新导入…' }).click()
        const dialog = admin.getByRole('dialog', { name: '从浏览器重新导入', exact: true })
        await expect(dialog).toBeVisible()
        const total = sources.filter(source => source.url).length
        await expect(dialog.getByText(`来源有效链接：${total} 条`)).toBeVisible()
        const counts = [
            preflight.counts.bookmarks, preflight.counts.folders,
            preflight.counts.materials, preflight.counts.privateBookmarks,
        ]
        for (const [index, count] of counts.entries())
            await expect(dialog.locator('dd').nth(index)).toHaveText(String(count))
        await expect(dialog.getByRole('button', { name: '备份并重新导入', exact: true })).toBeEnabled()
        await admin.screenshot({ path: testInfo.outputPath('reimport-preflight.png'), fullPage: true, timeout: 3000 })
        await dialog.getByRole('button', { name: '备份并重新导入', exact: true }).click()
        await expect.poll(async () => {
            const { mfDeviceId } = await page.evaluate(() => chrome.storage.local.get('mfDeviceId'))
            if (typeof mfDeviceId !== 'string') return null
            return (await api<{ task: BrowserReimportTask | null }>(
                `/bookmarks/reimport/tasks/current?deviceId=${encodeURIComponent(mfDeviceId)}`, headers,
            )).task?.state
        }, { timeout: 15_000 }).toBe('completed')
        const { mfDeviceId } = await page.evaluate(() => chrome.storage.local.get('mfDeviceId'))
        const task = (await api<{ task: BrowserReimportTask | null }>(
            `/bookmarks/reimport/tasks/current?deviceId=${encodeURIComponent(mfDeviceId)}`, headers,
        )).task as BrowserReimportTask
        evidence.task = task
        expect(task).toMatchObject({
            state: 'completed', scope: 'all', total, received: total, before: preflight.counts,
            report: { imported: total, skippedDuplicate: 0, skippedInvalid: 0 }, error: null,
        })
        expect(await api<BrowserReimportTask>(`/bookmarks/reimport/tasks/${task.id}`, headers)).toMatchObject({ id: task.id, state: 'completed' })
        await expect(dialog.getByText(`重新导入完成：入库 ${total} 条`)).toBeVisible()
        await expect(dialog.getByRole('status')).toBeVisible()
        await expect.poll(() => page.evaluate(() => chrome.storage.local.get(['favoritesSync', 'mfBrowserWritePause'])), { timeout: 5000 })
            .toEqual({ favoritesSync: false, mfBrowserWritePause: null })
        const reimported = await record('after-reimport')
        expect(reimported.tree, '重新导入完成时本机浏览器树必须原样保留').toEqual(before.tree)
        expectLibraryLocations(reimported, seeded, '重导后/开同步前', false)
        await dialog.getByRole('button', { name: '关闭', exact: true }).first().click()
        await expect(dialog).not.toBeVisible()
        expect((await driveSync(page,'status')).on).toBe(false)
        if (afterReimport) {
            await afterReimport({ page, seeded, record, evidence })
            return
        }

        // 只有用户真实 GUI check 才开启，不能用 storage 或直接 sync-set 代替。
        await driveSync(page,'on')
        expect((await driveSync(page,'status')).on).toBe(true)
        await record('after-enable')
        for (let round = 1; round <= 2; round++) {
            const reply = await syncNow(page)
            evidence[`sync-now-${round}`] = reply
            await record(`after-sync-now-${round}`)
            expect(reply?.error, `sync-now ${round} 不得失败`).toBeUndefined()
            expect(reply?.info, `sync-now ${round} 必须完成真实同步`).toMatchObject({ ok: true, state: 'ok' })
        }
        // 不做合并、删除、重命名或重建 identity 以消除错误；全部预期来自最初输入。
        for (const phase of ['after-enable', 'after-sync-now-1', 'after-sync-now-2']) {
            expectBrowserLocations(states[phase]!, seeded, phase)
            expectLibraryLocations(states[phase]!, seeded, phase, true)
        }
    } catch (error) {
        try { await record('failure') }
        catch (diagnosticError) { evidence.diagnosticError = String(diagnosticError) }
        throw error
    } finally {
        try {
            try {
                await page.screenshot({ path: testInfo.outputPath('reimport-resync-final.png'), fullPage: true, timeout: 3000 })
            } catch (error) { evidence.screenshotError = String(error) }
            // 固定落在测试输出目录；list reporter 不一定持久化只有 body 的附件。
            const treesPath = testInfo.outputPath('reimport-resync-trees.json')
            writeFileSync(treesPath, JSON.stringify({ ...evidence, states }, null, 2), { flag: 'wx' })
            await testInfo.attach('reimport-resync-trees.json', { path: treesPath, contentType: 'application/json' })
        } finally {
            await ctx.close()
        }
    }
}

test('D151 单根重导后重开同步：AI/开发/空目录不复制，原目录与 URL 节点保留', async ({}, testInfo) => {
    await exercise([
        { parentId: '1', title: 'AI', url: 'https://example.org/d151/resync/ai' },
        { parentId: '1', title: '开发', url: 'https://example.org/d151/resync/development' },
        { parentId: '1', title: '空目录' },
    ], testInfo)
})

test('D151 跨根同名开发目录重导后重开同步：标准根、原目录 ID 与 URL 归属不变', async ({}, testInfo) => {
    await exercise([
        { parentId: '1', title: '开发', url: 'https://example.org/d151/resync/bar-development' },
        { parentId: '2', title: '开发', url: 'https://example.org/d151/resync/other-development' },
    ], testInfo)
})

test('D151 同根改名序列：重导 AI 后 A AI→AI 不生成空影子目录', async ({}, testInfo) => {
    await exercise([
        { parentId: '1', title: 'AI', url: 'https://example.org/d151/resync/renamed-ai' },
    ], testInfo, async ({ page, seeded, record, evidence }) => {
        expect(seeded).toHaveLength(1)
        const original = seeded[0]!
        const prefixed = { ...original, title: 'A AI' }
        // 只模拟用户改名：不触碰书签节点、目录 ID、库行或 identity。
        await page.evaluate(({ id, title }) => chrome.bookmarks.update(id, { title }), prefixed)
        const beforeEnable = await record('before-enable-prefixed')
        expectBrowserLocations(beforeEnable, [prefixed], '原目录改为 A AI，同步仍关闭')
        expect((await driveSync(page,'status')).on).toBe(false)
        await driveSync(page,'on')
        expect((await driveSync(page,'status')).on).toBe(true)
        await record('after-enable-prefixed')
        let prefixedState = beforeEnable
        for (let round = 1; round <= 2; round++) {
            const reply = await syncNow(page)
            evidence[`prefixed-sync-now-${round}`] = reply
            prefixedState = await record(`after-prefixed-sync-now-${round}`)
            expect(reply?.error).toBeUndefined()
            expect(reply?.info).toMatchObject({ ok: true, state: 'ok' })
        }
        expect.soft(prefixedState.folders.filter(folder => folder.parentId === '1' && folder.title === 'AI'),
            '原目录改为 A AI 后不应新增影子 AI（保留失败并继续改回留证）').toEqual([])
        expectBrowserLocations(prefixedState, [prefixed], 'A AI 同步两轮后')
        expectLibraryLocations(prefixedState, [prefixed], 'A AI 同步两轮后', true)
        await page.screenshot({ path: testInfo.outputPath('after-prefixed-sync.png'), fullPage: true, timeout: 3000 })

        // 无论前段是否已出现影子，继续把同一个原目录改回 AI，不合并、不删空壳。
        await page.evaluate(({ id, title }) => chrome.bookmarks.update(id, { title }), original)
        let finalState = await record('before-rename-back-sync')
        for (let round = 1; round <= 2; round++) {
            const reply = await syncNow(page)
            evidence[`rename-back-sync-now-${round}`] = reply
            finalState = await record(`after-rename-back-sync-now-${round}`)
            expect(reply?.error).toBeUndefined()
            expect(reply?.info).toMatchObject({ ok: true, state: 'ok' })
        }
        expectBrowserLocations(finalState, seeded, '原目录改回 AI 后同步两轮')
        expectLibraryLocations(finalState, seeded, '原目录改回 AI 后同步两轮', true)
        expect.soft(finalState.folders.filter(folder => folder.parentId === '1' && folder.title === 'AI'),
            '最终 root1 必须只有原 ID 的一个 AI 目录，不能一套有内容一套空')
            .toEqual([{ id: original.id, parentId: '1', title: 'AI', directUrlCount: 1 }])
    })
})
