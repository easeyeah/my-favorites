/** D152：仅临时库 + app.request，来源目录身份不能在导入边界退化为名称路径。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ingestRequest, INBOX_FOLDER_TITLE, type BrowserReimportItem } from '@mf/shared'
import { makeEnv, type TestEnv } from '../test-env'

const DEVICE = 'import-folder-device'
let env: TestEnv
let sequence = 0
beforeEach(() => { env = makeEnv() })
afterEach(() => env?.cleanup())

function source(overrides: Partial<BrowserReimportItem> = {}): BrowserReimportItem {
    return {
        url: 'https://import.test/one', title: '来源书签', browserId: 'leaf-one',
        folderPath: ['AI', '开发'], root: 'bar', browserFolderIds: ['6', '7'], ...overrides,
    }
}

function ingest(items: unknown[], deviceId: string | undefined = DEVICE) {
    return env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `folder-import-${++sequence}`, deviceId, items }),
    })
}

function bindings(device = DEVICE) {
    return new Map(env.store.folderIdentities(device).map(row => [row.browser_folder_id, row.app_folder_id]))
}

describe('D152 普通/tree ingest 共用来源目录落点', () => {
    it('逐级保存目录身份，叶身份与原始路径/root 保留', async () => {
        const response = await ingest([source()])
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({ imported: 1 })
        const ids = bindings()
        expect(ids.size).toBe(2)
        expect(env.store.getFolder(ids.get('6')!)).toMatchObject({ name: 'AI', parent_id: null, root: 'bar', source: 'imported' })
        expect(env.store.getFolder(ids.get('7')!)).toMatchObject({ name: '开发', parent_id: ids.get('6'), root: 'bar' })
        const bookmark = env.store.findByCanonical('https://import.test/one')!
        expect(bookmark.folder_id).toBe(ids.get('7'))
        expect(env.store.findAppBookmarkId(DEVICE, 'leaf-one')).toBe(bookmark.id)
    })

    it('同父同名不同 source ID 一对一建目录，不按名称折叠；重复 URL 也保存目录/叶身份', async () => {
        const response = await ingest([
            source({ folderPath: ['开发'], browserFolderIds: ['6'] }),
            source({ browserId: 'leaf-two', folderPath: ['开发'], browserFolderIds: ['8'] }),
        ])
        expect(await response.json()).toMatchObject({ imported: 1, skipped_duplicate: 1 })
        const ids = bindings()
        expect(ids.size).toBe(2)
        expect(ids.get('6')).not.toBe(ids.get('8'))
        expect(env.store.listFolders().filter(folder => folder.name === '开发')).toHaveLength(2)
        expect(env.store.findAppBookmarkId(DEVICE, 'leaf-two')).toBe(env.store.findAppBookmarkId(DEVICE, 'leaf-one'))
        // 同一来源重放仍复用，不再创建第三棵空树。
        expect((await ingest([source({ folderPath: ['开发'], browserFolderIds: ['8'] })])).status).toBe(200)
        expect(env.store.listFolders().filter(folder => folder.name === '开发')).toHaveLength(2)
    })

    it('两根同名路径不合并，other 根裸链接也落 other 未整理', async () => {
        const response = await ingest([
            source({ folderPath: ['开发'], browserFolderIds: ['6'] }),
            source({ url: 'https://import.test/other', browserId: 'leaf-other', root: 'other', folderPath: ['开发'], browserFolderIds: ['8'] }),
            source({ url: 'https://import.test/loose', root: 'other', folderPath: [], browserFolderIds: [] }),
        ])
        expect(await response.json()).toMatchObject({ imported: 3 })
        const ids = bindings()
        expect(env.store.getFolder(ids.get('6')!)?.root).toBe('bar')
        expect(env.store.getFolder(ids.get('8')!)?.root).toBe('other')
        expect(ids.get('6')).not.toBe(ids.get('8'))
        const loose = env.store.findByCanonical('https://import.test/loose')!
        expect(env.store.getFolder(loose.folder_id)).toMatchObject({ name: '未整理', root: 'other' })
        expect(env.store.ensurePath([], 'other').id).toBe(loose.folder_id)
    })

    it('追加按既有 ID 复用：库侧改名、搬家和跨根后不被旧来源路径改回，不移动已有书签', async () => {
        await ingest([source()])
        const ids = bindings()
        const ai = ids.get('6')!
        const dev = ids.get('7')!
        const destination = env.store.createFolder('手动目录', null, 'user', false, 'other')
        env.store.renameFolder(ai, 'A AI')
        env.store.renameFolder(dev, 'B 开发')
        env.store.moveFolder(dev, destination.id)
        const before = env.store.getFolder(dev)
        const bookmark = env.store.findByCanonical('https://import.test/one')!
        env.store.moveBookmark(bookmark.id, destination.id)
        const response = await ingest([source(), source({ url: 'https://import.test/new', browserId: 'leaf-new' })])
        expect(await response.json()).toMatchObject({ imported: 1, skipped_duplicate: 1 })
        expect(env.store.getFolder(dev)).toEqual(before)
        expect(env.store.getFolder(ai)?.name).toBe('A AI')
        expect(env.store.findByCanonical('https://import.test/new')?.folder_id).toBe(dev)
        expect(env.store.getBookmark(bookmark.id)?.folder_id).toBe(destination.id)
        expect(env.store.listFolders().some(folder => folder.name === 'AI' || folder.name === '开发')).toBe(false)
    })

    it('只认领本设备未占用的同父/root/name 非系统目录，不合并或清理旧同名副本', async () => {
        const occupied = env.store.createFolder('开发', null, 'imported')
        const available = env.store.createFolder('开发', null, 'imported')
        env.store.upsertFolderIdentity({ deviceId: DEVICE, browserFolderId: 'occupied-source', appFolderId: occupied.id })
        const response = await ingest([source({ folderPath: ['开发'], browserFolderIds: ['6'] })])
        expect(response.status).toBe(200)
        expect(bindings().get('6')).toBe(available.id)
        expect(env.store.getFolder(occupied.id)).toBeDefined()
        expect(env.store.listFolders().filter(folder => folder.name === '开发')).toHaveLength(2)
        // 另一设备可认领相同应用目录；不同设备的浏览器 ID 不是同一身份空间。
        const second = 'second-import-device'
        await ingest([source({ folderPath: ['开发'], browserFolderIds: ['6'] })], second)
        expect(bindings(second).get('6')).toBe(occupied.id)
    })

    it('来源链无 device 时结构化拒绝，不静默丢目录身份', async () => {
        const before = env.store.listFolders()
        const missing = await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ idempotencyKey: 'source-without-device', items: [source({ url: 'https://import.test/no-device' })] }),
        })
        expect(missing.status).toBe(400)
        expect(await missing.json()).toMatchObject({ error: 'folder_source_device_required', hint: expect.any(String) })
        expect(env.store.listFolders()).toEqual(before)
        expect(env.store.findByCanonical('https://import.test/no-device')).toBeUndefined()
    })

    it.each([
        { title: '同 ID 不同父', changed: { folderPath: ['另父', '开发'], browserFolderIds: ['8', '7'] } },
        { title: '同 ID 不同根', changed: { root: 'other' as const } },
        { title: '同 ID 不同名', changed: { folderPath: ['AI', '另名'] } },
    ])('$title 在正式写前拒绝，首条也不写入', async ({ changed }) => {
        const before = env.store.listFolders()
        const response = await ingest([source(), source({ ...changed, url: 'https://import.test/conflict' })])
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ error: 'folder_source_conflict', hint: expect.any(String) })
        expect(env.store.listFolders()).toEqual(before)
        expect(env.store.countBookmarks().total).toBe(0)
        expect(bindings().size).toBe(0)
    })

    it('native 收纳盒及其子树落安全未整理，不把其 source ID 绑给普通目录，叶身份仍回填', async () => {
        const system = env.store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        const response = await ingest([source({ folderPath: [INBOX_FOLDER_TITLE, '子目录'], root: 'other' })])
        expect(response.status).toBe(200)
        const bookmark = env.store.findByCanonical('https://import.test/one')!
        expect(env.store.getFolder(bookmark.folder_id)).toMatchObject({ name: '未整理', is_system_inbox: 0, root: 'other' })
        expect(bookmark.folder_id).not.toBe(system.id)
        expect(bindings().size).toBe(0)
        expect(env.store.findAppBookmarkId(DEVICE, 'leaf-one')).toBe(bookmark.id)
        expect(env.store.getInboxState(bookmark.id)).toBeUndefined()
        expect(env.store.getMaterialCandidate(bookmark.id)).toBeUndefined()
        expect(env.store.listFolders().some(folder => folder.name === '子目录')).toBe(false)
    })

    it('HTTP 原子重导暂存新字段不写身份，完成即能从引擎既有接口取回 source ID', async () => {
        const old = env.store.createFolder('旧目录', null, 'imported')
        env.store.upsertFolderIdentity({ deviceId: DEVICE, browserFolderId: 'old-source', appFolderId: old.id })
        const before = bindings()
        const post = (url: string, body: unknown) => env.app.request(`/api/v1/bookmarks/reimport${url}`, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        const preflight = await (await env.app.request('/api/v1/bookmarks/reimport/preflight')).json() as { revision: string }
        const created = await post('/tasks', {
            deviceId: DEVICE, scope: 'all', total: 1, revision: preflight.revision,
            confirm: true, idempotencyKey: 'http-source-reimport',
        })
        expect(created.status).toBe(201)
        const task = await created.json() as { id: string }
        const staged = await post(`/tasks/${task.id}/batches`, { offset: 0, items: [source({ root: 'other' })] })
        expect(staged.status).toBe(200)
        expect(bindings()).toEqual(before)
        const completed = await post(`/tasks/${task.id}/commit`, { confirm: true })
        expect(completed.status).toBe(200)
        expect(await completed.json()).toMatchObject({ state: 'completed', report: { imported: 1, folders: 2 } })
        const response = await env.app.request(`/api/v1/browser/folder-identities?deviceId=${DEVICE}`)
        expect(response.status).toBe(200)
        const body = await response.json() as { identities: Array<{ browser_folder_id: string; app_folder_id: string; app_exists: boolean }> }
        expect(body.identities.map(row => row.browser_folder_id).sort()).toEqual(['6', '7'])
        expect(body.identities.every(row => row.app_exists)).toBe(true)
        for (const row of body.identities) expect(env.store.getFolder(row.app_folder_id)?.root).toBe('other')
        expect(env.store.findAppFolderId(DEVICE, 'old-source')).toBeUndefined()
        expect(env.store.deviceSyncEnabled(DEVICE)).toBe(false)
    })

    it('legacy 路径保持兼容，显式 root 同样生效但文件不伪造目录身份', async () => {
        const response = await ingest([
            { url: 'https://legacy.test/bar', title: 'bar', folderPath: ['开发'] },
            { url: 'https://legacy.test/other', title: 'other', folderPath: ['开发'], root: 'other' },
        ])
        expect(response.status).toBe(200)
        expect(env.store.listFolders().filter(folder => folder.name === '开发').map(folder => folder.root).sort()).toEqual(['bar', 'other'])
        expect(bindings().size).toBe(0)
    })

    it('HTML 在剥根前保留 root：all 的同名开发分树，other 裸链接不回落 bar，不伪造浏览器 ID', async () => {
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<DL><p>',
            '<DT><H3>收藏夹栏</H3>', '<DL><p>', '<DT><H3>开发</H3>', '<DL><p>',
            '<DT><A HREF="https://html.test/bar">bar</A>', '</DL><p>', '</DL><p>',
            '<DT><H3>其他收藏夹</H3>', '<DL><p>', '<DT><H3>开发</H3>', '<DL><p>',
            '<DT><A HREF="https://html.test/other">other</A>', '</DL><p>',
            '<DT><A HREF="https://html.test/loose">other loose</A>', '</DL><p>', '</DL><p>',
        ].join('\n')
        const response = await env.app.request('/api/v1/bookmarks/ingest/html', {
            method: 'POST', headers: { 'content-type': 'text/html' }, body: html,
        })
        expect(await response.json()).toMatchObject({ imported: 3 })
        for (const [url, root, name] of [
            ['https://html.test/bar', 'bar', '开发'],
            ['https://html.test/other', 'other', '开发'],
            ['https://html.test/loose', 'other', '未整理'],
        ]) {
            const bookmark = env.store.findByCanonical(url!)!
            expect(env.store.getFolder(bookmark.folder_id)).toMatchObject({ root, name, parent_id: null })
        }
        expect(bindings().size).toBe(0)
    })
})

describe('D152 ingest 来源链 schema（旧载荷仍可解析）', () => {
    it('新字段原样保留，legacy 不补伪 ID', () => {
        const parsed = ingestRequest.parse({ idempotencyKey: 'source-schema-test', deviceId: DEVICE, items: [source(), { url: 'https://legacy.test', title: 'legacy' }] })
        expect(parsed.items[0]).toMatchObject({ root: 'bar', browserFolderIds: ['6', '7'] })
        expect(parsed.items[1]).toEqual({ url: 'https://legacy.test', title: 'legacy', folderPath: [] })
    })

    it.each([
        { browserFolderIds: ['6'] },
        { browserFolderIds: ['6', '7'], root: undefined },
        { browserFolderIds: ['', '7'] },
        { browserFolderIds: ['a'.repeat(65), '7'] },
        { root: 'mobile' },
        { folderPath: Array(17).fill('目录'), browserFolderIds: Array(17).fill('6') },
    ])('拒绝不对齐/缺 root/越界字段 %#', fields => {
        expect(ingestRequest.safeParse({ idempotencyKey: 'source-schema-invalid', items: [{ ...source(), ...fields }] }).success).toBe(false)
    })
})
