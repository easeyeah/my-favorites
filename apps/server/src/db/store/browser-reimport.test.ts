/** D151 纯数据回归：仅内存库/独立临时目录，不起 app、不访问开发实例。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { canonicalizeUrl, type BrowserReimportItem } from '@mf/shared'
import { openDb, now, type Db } from '../connection'
import { backupDb, BROWSER_REIMPORT_PROTECTED_TABLES, MIGRATIONS } from '../migrate'
import { registerReimportGuard, runAsReimportCommit, withLibraryWriteScope } from '../reimport-guard'
import { Store, type ReimportCreateInput } from '../store'

const connections = new Set<Db>()
const dirs: string[] = []
const DEVICE = 'reimport-device-0001'
const URL_OLD = 'https://old.test/home'
const URL_PRIVATE = 'https://old.test/secret'

function remember(db: Db): Db {
    connections.add(db)
    return db
}

function memory() {
    const db = remember(new DatabaseSync(':memory:'))
    db.exec('PRAGMA foreign_keys = ON')
    registerReimportGuard(db)
    for (const migration of MIGRATIONS) migration.up(db)
    return { db, store: new Store(db) }
}

function file() {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mf-reimport-store-'))
    dirs.push(dir)
    const db = remember(openDb(dir))
    return { dir, db, store: new Store(db) }
}

afterEach(() => {
    vi.restoreAllMocks()
    for (const db of connections) db.close()
    connections.clear()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
})

function item(url = 'https://new.test/one', browserId = 'browser-new-1'): BrowserReimportItem {
    return { url, title: url, folderPath: ['浏览器', '子目录'], browserId, addedAt: '2025-01-02T03:04:05.000Z' }
}

function seed(store: Store) {
    const inbox = store.createFolder('📥 收纳盒', null, 'user', true)
    const folder = store.createFolder('旧目录', null)
    const old = store.createBookmark({ folderId: folder.id, urlRaw: URL_OLD, urlCanonical: URL_OLD, title: '旧书签' })
    const secret = store.createBookmark({ folderId: folder.id, urlRaw: `${URL_PRIVATE}?utm_source=old`, urlCanonical: URL_PRIVATE, title: '旧私密', isPrivate: true })
    store.upsertMaterial({ bookmarkId: secret.id, type: 'video' })
    store.upsertCache({ bookmarkId: old.id, l2Text: '旧正文', fetchedVia: 'extension_capture' })
    store.upsertInboxState(old.id, 'placed', 0.9, '已归位')
    store.upsertIdentity({ deviceId: DEVICE, browserBookmarkId: 'old-browser', appBookmarkId: old.id })
    store.upsertFolderIdentity({ deviceId: DEVICE, browserFolderId: 'old-folder', appFolderId: folder.id })
    store.enqueueBrowserOp({ deviceId: DEVICE, op: 'move', browserBookmarkId: 'old-browser', payload: { folderName: '旧目录' } })
    store.insertSnapshot('old-snapshot', old.id, '/unused/snapshot.mhtml', 12)
    store.setBookmarkEmbedding(old.id, [1, 0], 'old-fingerprint', 'local-test')
    store.setPrototype(folder.id, [1, 0], 1, 'local-test')
    // 为每个受保护表预备一行，下面 INSERT/UPDATE/DELETE 必须真实经过 trigger。
    store.db.prepare(`INSERT INTO material_conversion_candidate
        (bookmark_id, entry_id, url_raw, content_revision, privacy_revision, state, updated_at)
        VALUES (?,?,?,1,0,'pending',?)`).run(old.id, 'old-entry', URL_OLD, now())
    store.ensureDevice(DEVICE)
    return { inbox, folder, old, secret }
}

function input(store: Store, total = 1, clientKey = 'reimport-key-0001'): ReimportCreateInput {
    return { deviceId: DEVICE, scope: 'all', total, clientKey, revision: store.browserReimportInventory().revision }
}

function staged(store: Store, items = [item()], key = 'reimport-key-0001') {
    const task = store.createBrowserReimport(input(store, items.length, key))
    store.stageBrowserReimport(task.id, 0, items)
    return task
}

function formal(db: Db) {
    const tables = [...BROWSER_REIMPORT_PROTECTED_TABLES, 'audit_log', 'library_write_epoch']
    return Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
}

function expectCode(fn: () => unknown, code: string) {
    expect(fn).toThrowError(expect.objectContaining({ code, hint: expect.any(String) }))
}

function batchCount(db: Db, id: string): number {
    return Number(db.prepare('SELECT COUNT(*) n FROM browser_reimport_batch WHERE task_id = ?').get(id)!.n)
}

describe('D151 浏览器重导 Store：暂存、互斥与确认', () => {
    it('预检包含私密/隐藏/软归档及全部资料，只计算非系统目录；指纹可发现不记 changes 的同条数修改', () => {
        const { db, store } = memory()
        const { inbox, folder, old, secret } = seed(store)
        store.updateBookmark(old.id, { status: 'archived', archived_into: secret.id })
        db.prepare('UPDATE bookmarks SET materialized_at = ?, folder_id = ? WHERE id = ?').run(now(), inbox.id, secret.id)
        store.dismissMaterial(store.getMaterialByBookmark(secret.id)!.id)
        const before = store.browserReimportInventory()
        expect(before.counts).toEqual({ bookmarks: 2, folders: 1, materials: 1, privateBookmarks: 1 })
        const watermark = store.maxChangeId()
        db.prepare('UPDATE folders SET name = ? WHERE id = ?').run('同数量改名', folder.id)
        const after = store.browserReimportInventory()
        expect(after.counts).toEqual(before.counts)
        expect(store.maxChangeId()).toBe(watermark)
        expect(after.revision).not.toBe(before.revision)
        expectCode(() => store.createBrowserReimport({ ...input(store), revision: before.revision }), 'library_changed')
        expect(store.activeBrowserReimport()).toBeNull()
    })

    it('建任务和上传只写暂存，clientKey/offset 同形幂等，异形冲突，gap/溢出拒绝', () => {
        const { db, store } = memory()
        seed(store)
        const before = formal(db)
        const request = input(store, 2)
        const task = store.createBrowserReimport(request)
        expect(task).toMatchObject({ state: 'uploading', total: 2, received: 0, before: { bookmarks: 2, privateBookmarks: 1 } })
        expect(store.createBrowserReimport(request)).toEqual(task)
        expectCode(() => store.createBrowserReimport({ ...request, scope: 'bar' }), 'idempotency_conflict')
        expectCode(() => store.createBrowserReimport({ ...request, clientKey: 'another-key-0001' }), 'browser_reimport_active')
        expectCode(() => store.stageBrowserReimport(task.id, 1, [item()]), 'batch_gap')
        const first = store.stageBrowserReimport(task.id, 0, [item()])
        expect(first.received).toBe(1)
        expect(store.stageBrowserReimport(task.id, 0, [{ ...item(), title: item().title }]).received).toBe(1)
        expect(batchCount(db, task.id)).toBe(1)
        expectCode(() => store.stageBrowserReimport(task.id, 0, [item('https://different.test')]), 'batch_conflict')
        expectCode(() => store.stageBrowserReimport(task.id, 1, [item(), item()]), 'upload_overflow')
        expect(formal(db)).toEqual(before)
        expect(store.latestBrowserReimport(DEVICE)?.id).toBe(task.id)
        expect(store.latestBrowserReimport('different-device')).toBeNull()
        expect(store.getBrowserReimport('missing')).toBeNull()
        expectCode(() => store.cancelBrowserReimport('missing'), 'task_not_found')
    })

    it('迁移单活动槽是数据库约束，任务删除会 FK 级联清理批次', () => {
        const { db, store } = memory()
        const task = staged(store)
        expect(() => db.exec(`INSERT INTO browser_reimport_task
            (id, client_key, device_id, scope, state, total, received, before_json, revision, created_at, updated_at, expires_at)
            SELECT 'rogue-task', 'rogue-key', device_id, scope, state, total, received, before_json, revision, created_at, updated_at, expires_at
            FROM browser_reimport_task LIMIT 1`)).toThrow(/UNIQUE/)
        expect(batchCount(db, task.id)).toBe(1)
        db.prepare('DELETE FROM browser_reimport_task WHERE id = ?').run(task.id)
        expect(batchCount(db, task.id)).toBe(0)
    })

    it('全体正式表三个写操作都 fail-closed，但账号设置和暂存仍可操作；任务创建也受闸', () => {
        const { db, store } = memory()
        seed(store)
        const before = formal(db)
        const task = store.createBrowserReimport(input(store))
        for (const table of BROWSER_REIMPORT_PROTECTED_TABLES) {
            expect(Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n), table).toBeGreaterThan(0)
            const firstColumn = (db.prepare(`PRAGMA table_info(${table})`).get() as { name: string }).name
            expect(() => db.exec(`INSERT INTO ${table} SELECT * FROM ${table} LIMIT 1`), `${table} insert`).toThrow('browser_reimport_active')
            expect(() => db.exec(`UPDATE ${table} SET ${firstColumn} = ${firstColumn}`), `${table} update`).toThrow('browser_reimport_active')
            expect(() => db.exec(`DELETE FROM ${table}`), `${table} delete`).toThrow('browser_reimport_active')
        }
        expect(() => db.prepare("INSERT INTO organize_session(id, message, status, created_at) VALUES ('s1','整理','proposed',?)").run(now())).toThrow('browser_reimport_active')
        expect(() => db.prepare("INSERT INTO organize_task(id, request_id, folder_id, folder_name, status, created_at) VALUES ('o1','r1','','全库','queued',?)").run(now())).toThrow('browser_reimport_active')
        expect(() => db.prepare("INSERT INTO link_check_task(id, started_at) VALUES ('l1',?)").run(now())).toThrow('browser_reimport_active')
        expect(() => store.setPref('language', 'zh-CN')).not.toThrow()
        expect(() => store.setSetting('some-account-setting', 'on')).not.toThrow()
        store.stageBrowserReimport(task.id, 0, [item()])
        expect(formal(db)).toEqual(before)
    })

    it('同步未关、整理/撤销或失效检测未结束时拒绝创建；空来源拒绝且不占槽', () => {
        const { db, store } = memory()
        const { folder } = seed(store)
        const request = input(store)
        expectCode(() => store.createBrowserReimport({ ...request, total: 0 }), 'empty_source')
        store.setDeviceSyncEnabled(DEVICE, true)
        expectCode(() => store.createBrowserReimport(request), 'sync_enabled')
        store.setDeviceSyncEnabled(DEVICE, false)
        db.prepare("INSERT INTO organize_task(id, request_id, folder_id, folder_name, status, created_at) VALUES ('o1','r1',?,'旧目录','running',?)").run(folder.id, now())
        expectCode(() => store.createBrowserReimport(request), 'organize_task_active')
        db.prepare("UPDATE organize_task SET status = 'completed', undo_status = 'running'").run()
        expectCode(() => store.createBrowserReimport(request), 'organize_task_active')
        db.prepare("UPDATE organize_task SET undo_status = 'none'").run()
        db.prepare("INSERT INTO link_check_task(id, started_at, status) VALUES ('l1',?,'stopping')").run(now())
        expectCode(() => store.createBrowserReimport(request), 'link_check_task_active')
        db.prepare("UPDATE link_check_task SET status = 'stopped'").run()
        expect(store.createBrowserReimport(request).state).toBe('uploading')
    })

    it('至少一条有效 URL 且所有批次完整覆盖才准提交，空/缺批不会清库', () => {
        const { db, store } = memory()
        seed(store)
        const before = formal(db)
        const task = store.createBrowserReimport(input(store, 2))
        store.stageBrowserReimport(task.id, 0, [item()])
        expectCode(() => store.prepareBrowserReimportCommit(task.id), 'upload_incomplete')
        // 即使 received 被错误修改为 total，真实批次覆盖仍必须完整。
        db.prepare('UPDATE browser_reimport_task SET received = total WHERE id = ?').run(task.id)
        expectCode(() => store.prepareBrowserReimportCommit(task.id), 'upload_incomplete')
        expect(formal(db)).toEqual(before)
        store.cancelBrowserReimport(task.id)
        const empty = staged(store, [item('javascript:alert(1)'), item('file:///tmp/local', 'br-invalid')], 'empty-source-key')
        expectCode(() => store.prepareBrowserReimportCommit(empty.id), 'empty_source')
        expect(formal(db)).toEqual(before)
        expectCode(() => store.finishBrowserReimport(empty.id, 'backup.json'), 'invalid_state')
        expect(formal(db)).toEqual(before)
    })

    it('暂存指纹损坏或提交前库修订变化也拒绝；原库保持其真实当前状态', () => {
        const { db, store } = memory()
        const { old } = seed(store)
        const task = staged(store)
        const before = formal(db)
        db.prepare("UPDATE browser_reimport_batch SET fingerprint = 'corrupt' WHERE task_id = ?").run(task.id)
        expectCode(() => store.prepareBrowserReimportCommit(task.id), 'upload_incomplete')
        expect(formal(db)).toEqual(before)
        store.cancelBrowserReimport(task.id)
        const next = staged(store, [item()], 'revision-check-key')
        runAsReimportCommit(db, '__schema__', () => store.updateBookmark(old.id, { title: '受控维护改动' }))
        const changed = formal(db)
        expectCode(() => store.prepareBrowserReimportCommit(next.id), 'library_changed')
        expect(formal(db)).toEqual(changed)
    })

    it('取消/TTL 释放槽并清暂存；轮询不续租，有效上传重放才续租；committing 不因 TTL 放行', () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store)
        const shortLease = new Date(Date.now() + 60_000).toISOString()
        db.prepare('UPDATE browser_reimport_task SET expires_at = ? WHERE id = ?').run(shortLease, task.id)
        expect(store.getBrowserReimport(task.id)?.expiresAt).toBe(shortLease)
        expect(store.activeBrowserReimport()?.expiresAt).toBe(shortLease)
        expect(store.latestBrowserReimport(DEVICE)?.expiresAt).toBe(shortLease)
        expect(Date.parse(store.stageBrowserReimport(task.id, 0, [item()]).expiresAt)).toBeGreaterThan(Date.parse(shortLease))
        const cancelled = store.cancelBrowserReimport(task.id)
        expect(cancelled.state).toBe('cancelled')
        expect(store.cancelBrowserReimport(task.id)).toEqual(cancelled)
        expect(batchCount(db, task.id)).toBe(0)
        expect(() => store.createFolder('取消后可写', null)).not.toThrow()
        const expired = staged(store, [item()], 'expired-key-0001')
        db.prepare("UPDATE browser_reimport_task SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expired.id)
        // trigger 自己识别过期，不依赖先查询任务才能解锁。
        expect(() => store.createFolder('过期后可写', null)).not.toThrow()
        expect(store.activeBrowserReimport()).toBeNull()
        expect(store.getBrowserReimport(expired.id)).toMatchObject({ state: 'expired', error: { code: 'expired' } })
        expect(batchCount(db, expired.id)).toBe(0)
        const committing = staged(store, [item()], 'committing-key-0001')
        store.prepareBrowserReimportCommit(committing.id)
        db.prepare("UPDATE browser_reimport_task SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(committing.id)
        expect(store.activeBrowserReimport()?.state).toBe('committing')
        expect(() => store.createFolder('仍不可写', null)).toThrow('browser_reimport_active')
        expectCode(() => store.cancelBrowserReimport(committing.id), 'invalid_state')
    })

    it('账号写闸彼此独立', () => {
        const a = memory()
        const b = memory()
        seed(a.store)
        seed(b.store)
        staged(a.store)
        expect(() => a.store.createFolder('A 被锁', null)).toThrow('browser_reimport_active')
        expect(() => b.store.createFolder('B 可写', null)).not.toThrow()
        expect(b.store.createBrowserReimport(input(b.store)).state).toBe('uploading')
    })
})

describe('D152 重导来源目录身份：v30 载荷与原子提交', () => {
    function sourceItem(overrides: Partial<BrowserReimportItem> = {}): BrowserReimportItem {
        return { ...item(), folderPath: ['AI', '开发'], root: 'bar', browserFolderIds: ['6', '7'], ...overrides }
    }

    it('暂存/准备不改身份，提交内绑定全部 source 链；同名兄弟、跨根同名和重复 URL 不折叠目录', () => {
        const { db, store } = memory()
        const { folder: oldFolder } = seed(store)
        const before = formal(db)
        const task = store.createBrowserReimport(input(store, 4))
        store.stageBrowserReimport(task.id, 0, [sourceItem(), sourceItem({
            url: 'https://new.test/two', browserId: 'new-node-2', browserFolderIds: ['6', '8'],
        })])
        store.stageBrowserReimport(task.id, 2, [sourceItem({
            url: 'https://new.test/other', browserId: 'other-node', root: 'other', browserFolderIds: ['9', '10'],
        }), sourceItem({ browserId: 'duplicate-node', folderPath: ['重复来源'], browserFolderIds: ['11'] })])
        expect(formal(db)).toEqual(before)
        expect(store.folderIdentities(DEVICE)).toEqual([expect.objectContaining({ app_folder_id: oldFolder.id })])
        expect(store.findAppFolderId(DEVICE, '6')).toBeUndefined()
        store.prepareBrowserReimportCommit(task.id)
        expect(formal(db)).toEqual(before)
        const completed = store.finishBrowserReimport(task.id, 'source-backup.json')
        expect(completed.report).toMatchObject({ imported: 3, skippedDuplicate: 1, folders: 6 })
        const identities = store.folderIdentities(DEVICE)
        expect(identities).toHaveLength(6)
        expect(identities.every(row => row.app_exists)).toBe(true)
        expect(new Set(identities.map(row => row.app_folder_id)).size).toBe(6)
        const id = (source: string) => store.findAppFolderId(DEVICE, source)!
        expect(store.getFolder(id('6'))).toMatchObject({ name: 'AI', parent_id: null, root: 'bar' })
        expect(store.getFolder(id('7'))).toMatchObject({ name: '开发', parent_id: id('6'), root: 'bar' })
        expect(store.getFolder(id('8'))).toMatchObject({ name: '开发', parent_id: id('6'), root: 'bar' })
        expect(store.getFolder(id('9'))).toMatchObject({ name: 'AI', parent_id: null, root: 'other' })
        expect(store.getFolder(id('10'))).toMatchObject({ name: '开发', parent_id: id('9'), root: 'other' })
        expect(store.findByCanonical('https://new.test/one')?.folder_id).toBe(id('7'))
        expect(store.findByCanonical('https://new.test/two')?.folder_id).toBe(id('8'))
        expect(store.findByCanonical('https://new.test/other')?.folder_id).toBe(id('10'))
        expect(store.findAppBookmarkId(DEVICE, 'duplicate-node')).toBe(store.findAppBookmarkId(DEVICE, 'browser-new-1'))
        expect(store.findAppFolderId(DEVICE, 'old-folder')).toBeUndefined()
        const after = formal(db)
        expect(store.finishBrowserReimport(task.id, 'replay.json')).toEqual(completed)
        expect(formal(db)).toEqual(after)
    })

    it('legacy scope=other 从任务恢复 root；all 无来源元数据仍兼容默认 bar，不猜目录身份', () => {
        const { store } = memory()
        const request = { ...input(store, 2), scope: 'other' as const }
        const task = store.createBrowserReimport(request)
        store.stageBrowserReimport(task.id, 0, [item(), { ...item('https://new.test/loose', 'loose-node'), folderPath: [] }])
        store.prepareBrowserReimportCommit(task.id)
        store.finishBrowserReimport(task.id, 'other-backup.json')
        expect(store.listFolders().every(row => row.root === 'other')).toBe(true)
        expect(store.folderIdentities(DEVICE)).toHaveLength(0)
        const all = staged(store, [item()], 'legacy-all-key')
        store.prepareBrowserReimportCommit(all.id)
        store.finishBrowserReimport(all.id, 'all-backup.json')
        expect(store.listFolders().every(row => row.root === 'bar')).toBe(true)
        expect(store.folderIdentities(DEVICE)).toHaveLength(0)
    })

    it.each([
        { folderPath: ['另父', '开发'], browserFolderIds: ['8', '7'] },
        { root: 'other' as const },
        { folderPath: ['AI', '另名'] },
    ])('跨批 source 链不一致在备份/清空前结构化拒绝 %#', changed => {
        const { db, store } = memory()
        seed(store)
        const before = formal(db)
        const task = store.createBrowserReimport(input(store, 2))
        store.stageBrowserReimport(task.id, 0, [sourceItem()])
        store.stageBrowserReimport(task.id, 1, [sourceItem({ ...changed, url: 'https://new.test/conflict' })])
        expectCode(() => store.prepareBrowserReimportCommit(task.id), 'folder_source_conflict')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.state).toBe('uploading')
    })

    it('共同 helper 单次链绑定失败即回滚，不依赖重导外层事务；系统冲突不留下祖先身份', () => {
        const { db, store } = memory()
        seed(store)
        const before = formal(db)
        const bind = store.upsertFolderIdentity.bind(store)
        const faulty = vi.spyOn(store, 'upsertFolderIdentity').mockImplementation(value => {
            if (value.browserFolderId === '7') throw new Error('injected_path_binding_failure')
            bind(value)
        })
        expect(() => store.ensureImportedPath(sourceItem(), DEVICE)).toThrow('injected_path_binding_failure')
        expect(formal(db)).toEqual(before)
        faulty.mockRestore()
        const parent = store.createFolder('父目录', null, 'user', false, 'other')
        const system = store.createFolder('自定义系统盒', parent.id, 'user', true, 'other')
        const idsBefore = store.folderIdentities(DEVICE)
        const fallback = store.ensureImportedPath({
            folderPath: ['父目录', '自定义系统盒', '源子目录'], root: 'other', browserFolderIds: ['6', '7', '8'],
        }, DEVICE)
        expect(fallback).toMatchObject({ name: '未整理', root: 'other', is_system_inbox: 0 })
        expect(store.folderIdentities(DEVICE)).toEqual(idsBefore)
        expect(store.getFolder(system.id)?.is_system_inbox).toBe(1)
        expect(store.listFolders().some(folder => folder.name === '源子目录')).toBe(false)
    })

    it('source 目录绑定中途失败回滚全部新旧目录/身份/私密/日志/epoch，备份和原库仍可保留', () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store, [sourceItem()])
        store.prepareBrowserReimportCommit(task.id)
        const before = formal(db)
        const bind = store.upsertFolderIdentity.bind(store)
        vi.spyOn(store, 'upsertFolderIdentity').mockImplementation(value => {
            if (value.browserFolderId === '7') throw new Error('injected_folder_identity_failure')
            bind(value)
        })
        expect(() => store.finishBrowserReimport(task.id, 'retained-backup.json')).toThrow('injected_folder_identity_failure')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.state).toBe('committing')
        expect(batchCount(db, task.id)).toBe(1)
        store.failBrowserReimport(task.id, 'commit_failed', '原库已保留', 'retained-backup.json')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.backup?.filename).toBe('retained-backup.json')
    })

    it('系统盒 source 链不绑定给未整理，源子树不创建，叶身份仍可回填', () => {
        const { store } = memory()
        const system = store.createFolder('📥 收纳盒', null, 'user', true)
        const task = staged(store, [sourceItem({ folderPath: ['📥 收纳盒', '子目录'], root: 'other' })])
        store.prepareBrowserReimportCommit(task.id)
        store.finishBrowserReimport(task.id, 'system-backup.json')
        expect(store.folderIdentities(DEVICE)).toHaveLength(0)
        const bookmark = store.findByCanonical('https://new.test/one')!
        expect(store.getFolder(bookmark.folder_id)).toMatchObject({ name: '未整理', root: 'other', is_system_inbox: 0 })
        expect(bookmark.folder_id).not.toBe(system.id)
        expect(store.findAppBookmarkId(DEVICE, 'browser-new-1')).toBe(bookmark.id)
        expect(store.getMaterialCandidate(bookmark.id)).toBeUndefined()
        expect(store.getInboxState(bookmark.id)).toBeUndefined()
        expect(store.listFolders().some(row => row.name === '子目录')).toBe(false)
    })
})

describe('D151 浏览器重导 Store：原子替换与恢复', () => {
    it('合法 commit 原子替换，继承 private/时间/层级，跨批重复仍映射；回执重放不再清库，审计同事务', () => {
        const { db, store } = memory()
        const { inbox, old, secret } = seed(store)
        const task = store.createBrowserReimport(input(store, 4))
        store.stageBrowserReimport(task.id, 0, [item(`${URL_PRIVATE}?utm_source=new`, 'secret-first'), item()])
        store.stageBrowserReimport(task.id, 2, [item('javascript:invalid', 'invalid-node'), item(URL_PRIVATE, 'secret-duplicate')])
        store.prepareBrowserReimportCommit(task.id)
        const watermark = store.maxChangeId()
        const completed = store.finishBrowserReimport(task.id, 'pre-reimport-test.json')
        expect(completed).toMatchObject({
            state: 'completed', received: 4,
            backup: { filename: 'pre-reimport-test.json', createdAt: expect.any(String) },
            report: { imported: 2, skippedDuplicate: 1, skippedInvalid: 1, folders: 2, privateRestored: 1 },
            error: null,
        })
        expect(store.getBookmark(old.id)).toBeUndefined()
        expect(store.getBookmark(secret.id)).toBeUndefined()
        const inherited = store.findByCanonical(URL_PRIVATE)!
        expect(inherited.is_private).toBe(1)
        expect(inherited.added_at).toBe('2025-01-02T03:04:05.000Z')
        expect(store.folderPath(inherited.folder_id)).toEqual(['浏览器', '子目录'])
        expect(store.findAppBookmarkId(DEVICE, 'secret-first')).toBe(inherited.id)
        expect(store.findAppBookmarkId(DEVICE, 'secret-duplicate')).toBe(inherited.id)
        expect(store.findAppBookmarkId(DEVICE, 'old-browser')).toBeUndefined()
        expect(store.findAppBookmarkId(DEVICE, 'invalid-node')).toBeUndefined()
        expect(store.getFolder(inbox.id)?.is_system_inbox).toBe(1)
        expect(store.countVersions()).toBe(0) // 整库替换不冒充普通 organize_version 撤销
        for (const table of ['material', 'content_cache', 'inbox_state', 'material_conversion_candidate', 'snapshot', 'bookmark_embedding', 'folder_prototype', 'folder_identity']) {
            expect(Number(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n), table).toBe(0)
        }
        expect(store.pendingBrowserOps(DEVICE)).toHaveLength(0)
        const otherChanges = store.pullChanges(watermark, 'another-device', 100).items
        expect(otherChanges.length).toBeGreaterThan(0)
        expect(otherChanges.every(change => change.device === DEVICE)).toBe(true)
        const privateChanges = otherChanges.filter(change => change.entity_id === inherited.id)
        expect(privateChanges).toHaveLength(1)
        expect(privateChanges[0]?.payload).toMatchObject({ is_private: 1 })
        expect(otherChanges.find(change => change.entity_id === secret.id)?.payload).toMatchObject({ is_private: 1 })
        expect(store.pullChanges(watermark, DEVICE, 100).items).toHaveLength(0)
        expect(store.deviceSyncEnabled(DEVICE)).toBe(false)
        expect(batchCount(db, task.id)).toBe(0)
        expect(Number(db.prepare('SELECT epoch FROM library_write_epoch').get()!.epoch)).toBe(1)
        expect(store.listAudit().filter(row => row.kind === 'data.reimport_from_browser')).toHaveLength(1)
        const after = formal(db)
        expect(store.prepareBrowserReimportCommit(task.id)).toEqual(completed)
        expect(store.finishBrowserReimport(task.id, 'ignored-replay.json')).toEqual(completed)
        expect(store.failBrowserReimport(task.id, 'late-error', '不能覆盖成功结果')).toEqual(completed)
        expectCode(() => store.cancelBrowserReimport(task.id), 'invalid_state')
        expect(formal(db)).toEqual(after)
    })

    it('旧查重键版本的隐藏/软归档私密条目，按当前规范 URL 继承保护', () => {
        const { db, store } = memory()
        const { old, secret } = seed(store)
        const legacyUrl = `${URL_PRIVATE}?utm_source=legacy`
        expect(canonicalizeUrl(legacyUrl)?.canonical).toBe(URL_PRIVATE)
        db.prepare(`UPDATE bookmarks SET url_raw = ?, url_canonical = ?, url_key_version = 1,
            materialized_at = ?, archived_into = ?, status = 'archived' WHERE id = ?`).run(legacyUrl, legacyUrl, now(), old.id, secret.id)
        const task = staged(store, [item(URL_PRIVATE)])
        store.prepareBrowserReimportCommit(task.id)
        expect(store.finishBrowserReimport(task.id, 'backup.json').report?.privateRestored).toBe(1)
        expect(store.findByCanonical(URL_PRIVATE)).toMatchObject({ is_private: 1, url_key_version: 2, archived_into: null, materialized_at: null })
    })

    it('来源命中任意系统目录名/子树都落普通安全目录，不登记候选或收纳盒状态', () => {
        const { db, store } = memory()
        const system = store.createFolder('未整理', null, 'user', true)
        const task = staged(store, [{ ...item(), folderPath: ['未整理', '源子目录'] }])
        store.prepareBrowserReimportCommit(task.id)
        store.finishBrowserReimport(task.id, 'backup.json')
        const imported = store.findByCanonical('https://new.test/one')!
        expect(imported.folder_id).not.toBe(system.id)
        expect(store.folderPath(imported.folder_id)).toEqual(['未整理（导入）'])
        expect(store.getFolder(imported.folder_id)?.is_system_inbox).toBe(0)
        expect(Number(db.prepare('SELECT COUNT(*) n FROM material_conversion_candidate').get()!.n)).toBe(0)
        expect(Number(db.prepare('SELECT COUNT(*) n FROM inbox_state').get()!.n)).toBe(0)
        expect(store.listFolders().some(folder => folder.parent_id === system.id)).toBe(false)
    })

    it('批量 reset 性能内核不可退回逐身份 deleteBookmark', () => {
        const { store } = memory()
        const { old } = seed(store)
        for (let i = 0; i < 300; i++) store.upsertIdentity({ deviceId: `old-device-${i}`, browserBookmarkId: 'same-node', appBookmarkId: old.id })
        const reset = vi.spyOn(store, 'resetLibraryForReimport')
        const forbidden = vi.spyOn(store, 'deleteBookmark').mockImplementation(() => { throw new Error('must_not_delete_individually') })
        const task = staged(store)
        store.prepareBrowserReimportCommit(task.id)
        expect(store.finishBrowserReimport(task.id, 'backup.json').state).toBe('completed')
        expect(reset).toHaveBeenCalledTimes(1)
        expect(forbidden).not.toHaveBeenCalled()
    })

    it('中途插入失败整事务回滚正式库/日志/身份/epoch，仍 committing，fail 保留备份并释放写闸', () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store, [item(), item('https://new.test/two', 'new-node-2')])
        store.prepareBrowserReimportCommit(task.id)
        const before = formal(db)
        const insert = store.createBookmark.bind(store)
        vi.spyOn(store, 'createBookmark').mockImplementation(value => {
            if (value.urlRaw === 'https://new.test/two') throw new Error('injected_insert_failure')
            return insert(value)
        })
        expect(() => store.finishBrowserReimport(task.id, 'retained-backup.json')).toThrow('injected_insert_failure')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.state).toBe('committing')
        expect(batchCount(db, task.id)).toBe(1)
        expect(() => store.createFolder('回滚后尚锁定', null)).toThrow('browser_reimport_active')
        const failed = store.failBrowserReimport(task.id, 'commit_failed', '事务插入失败，原库未改变', 'retained-backup.json')
        expect(failed).toMatchObject({ state: 'failed', backup: { filename: 'retained-backup.json' }, error: { code: 'commit_failed' } })
        expect(batchCount(db, task.id)).toBe(0)
        expect(formal(db)).toEqual(before)
        expect(() => store.createFolder('失败后可写', null)).not.toThrow()
        expect(store.cancelBrowserReimport(task.id).state).toBe('failed')
    })

    it('成功审计写入失败也回滚整次替换，不能出现 completed 后服务层才报失败', () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store)
        store.prepareBrowserReimportCommit(task.id)
        const before = formal(db)
        vi.spyOn(store, 'audit').mockImplementation(() => { throw new Error('injected_audit_failure') })
        expect(() => store.finishBrowserReimport(task.id, 'backup.json')).toThrow('injected_audit_failure')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.state).toBe('committing')
    })

    it('最后 completed 回执失败也撤销已写审计与 epoch，不留下已换库但未完成的半状态', () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store)
        store.prepareBrowserReimportCommit(task.id)
        const before = formal(db)
        db.exec(`CREATE TRIGGER reject_completed_receipt BEFORE UPDATE OF state ON browser_reimport_task
            WHEN NEW.state = 'completed' BEGIN SELECT RAISE(ABORT, 'injected_receipt_failure'); END`)
        expect(() => store.finishBrowserReimport(task.id, 'backup.json')).toThrow('injected_receipt_failure')
        expect(formal(db)).toEqual(before)
        expect(store.getBrowserReimport(task.id)?.state).toBe('committing')
        expect(batchCount(db, task.id)).toBe(1)
        expect(Number(db.prepare('SELECT epoch FROM library_write_epoch').get()!.epoch)).toBe(0)
        expect(store.getPref('materials_backfilled_v10')).toBeFalsy() // 内部完成位也必须随最后回执失败回滚。
        expect(store.listAudit().filter(row => row.kind === 'data.reimport_from_browser')).toHaveLength(0)
    })

    it('初次连接恢复把遗留 committing 标 interrupted、清过期暂存，但不碰正式库或成功回执', () => {
        const { db, store } = memory()
        seed(store)
        const interrupted = staged(store)
        store.prepareBrowserReimportCommit(interrupted.id)
        const before = formal(db)
        store.recoverBrowserReimports()
        expect(store.getBrowserReimport(interrupted.id)).toMatchObject({ state: 'failed', error: { code: 'interrupted' } })
        expect(batchCount(db, interrupted.id)).toBe(0)
        expect(formal(db)).toEqual(before)
        const expired = staged(store, [item()], 'recover-expired-key')
        db.prepare("UPDATE browser_reimport_task SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(expired.id)
        store.recoverBrowserReimports()
        expect(store.getBrowserReimport(expired.id)?.state).toBe('expired')
        expect(batchCount(db, expired.id)).toBe(0)
        expect(formal(db)).toEqual(before)
        const final = staged(store, [item()], 'recover-completed-key')
        store.prepareBrowserReimportCommit(final.id)
        const completed = store.finishBrowserReimport(final.id, 'backup.json')
        const after = formal(db)
        store.recoverBrowserReimports()
        expect(store.getBrowserReimport(final.id)).toEqual(completed)
        expect(formal(db)).toEqual(after)
    })

    it('文件副连接可只读正式库/真实备份；无 UDF 的裸写连接 fail-closed，第二写连接不能抢活动槽', () => {
        const { dir, db, store } = file()
        const { old } = seed(store)
        const task = staged(store)
        const observer = remember(new DatabaseSync(path.join(dir, 'my-favorites.db'), { readOnly: true }))
        expect(observer.prepare('SELECT title FROM bookmarks WHERE id = ?').get(old.id)?.title).toBe('旧书签')
        const bare = remember(new DatabaseSync(path.join(dir, 'my-favorites.db')))
        expect(() => bare.prepare('UPDATE bookmarks SET title = ? WHERE id = ?').run('裸连接写入', old.id)).toThrow(/mf_reimport_task/)
        const second = remember(openDb(dir))
        expectCode(() => new Store(second).createBrowserReimport(input(store, 1, 'second-connection-key')), 'browser_reimport_active')
        const backupPath = path.join(dir, 'backups', 'reimport-real.db')
        backupDb(db, path.join(dir, 'my-favorites.db'), backupPath)
        const saved = remember(new DatabaseSync(backupPath, { readOnly: true }))
        expect(saved.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
        store.prepareBrowserReimportCommit(task.id)
        store.finishBrowserReimport(task.id, 'reimport-real.db')
        expect(saved.prepare('SELECT COUNT(*) n FROM bookmarks').get()?.n).toBe(2)
        expect(saved.prepare('SELECT is_private FROM bookmarks WHERE url_canonical = ?').get(URL_PRIVATE)?.is_private).toBe(1)
        expect(db.prepare('SELECT COUNT(*) n FROM bookmarks').get()?.n).toBe(1)
    })

    it('epoch 拒绝 commit 后迟到的旧 async 写者；新上下文可写，已完成任务的 cap 不能继续绕过', async () => {
        const { db, store } = memory()
        seed(store)
        await withLibraryWriteScope(async () => {
            store.listFolders() // 旧 async scope 捕获 epoch 0
            withLibraryWriteScope(() => {
                const task = staged(store)
                store.prepareBrowserReimportCommit(task.id)
                // 外层 cap 在内层提交返回后仍存在，trigger 必须查 task 当前状态，而非仅信任非空 UDF。
                runAsReimportCommit(db, task.id, () => {
                    store.finishBrowserReimport(task.id, 'backup.json')
                    expect(() => store.createFolder('已完成 cap 不得写', null)).toThrow('library_write_stale')
                })
            }, true)
            await Promise.resolve()
            expect(() => store.createFolder('旧 async 不得写', null)).toThrow('library_write_stale')
        })
        expect(() => withLibraryWriteScope(() => store.createFolder('新上下文可写', null), true)).not.toThrow()
    })

    it('提交 cap 的异步后代在 finally 后撤权，不能把 bypass 带出同步事务', async () => {
        const { db, store } = memory()
        seed(store)
        const task = staged(store)
        store.prepareBrowserReimportCommit(task.id)
        let late!: Promise<unknown>
        runAsReimportCommit(db, task.id, () => {
            late = Promise.resolve().then(() => store.createFolder('迟到 cap', null))
        })
        await expect(late).rejects.toThrow('browser_reimport_active')
        expect(store.getBrowserReimport(task.id)?.state).toBe('committing')
    })

    it('连接被回收重开后，旧 async 仍按逻辑目录 key 保持旧 epoch，不能靠新 DatabaseSync 逃逸', async () => {
        const env = file()
        seed(env.store)
        let current = env.db
        const store = new Store(() => current)
        await withLibraryWriteScope(async () => {
            store.listFolders()
            withLibraryWriteScope(() => {
                const task = staged(env.store)
                env.store.prepareBrowserReimportCommit(task.id)
                env.store.finishBrowserReimport(task.id, 'backup.json')
            }, true)
            current.close()
            connections.delete(current)
            current = remember(openDb(env.dir))
            await Promise.resolve()
            expect(() => store.createFolder('重开连接也不可旧写', null)).toThrow('library_write_stale')
        })
        expect(() => withLibraryWriteScope(() => store.createFolder('新请求可写', null), true)).not.toThrow()
    })
})
