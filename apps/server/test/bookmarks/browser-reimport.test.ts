/**
 * D151 HTTP/服务编排回归：真实临时 SQLite + 真实备份文件，不访问外网或开发实例。
 * Store 的纯数据边界另有单测；这里锁定调用方协议、鉴权隔离、原子提交和重启接管。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LlmClient } from '@mf/ai/llm-client'
import {
    BROWSER_REIMPORT_IDLE_MS,
    canonicalizeUrl,
    type BrowserReimportItem,
    type BrowserReimportPreflight,
    type BrowserReimportScope,
    type BrowserReimportTask,
} from '@mf/shared'
import { buildApp } from '../../src/app'
import type { BookmarkRow, FolderRow } from '../../src/db/store/rows'
import { fixtureDummyApiKey, fixturePassword, makeEnv, type TestEnv } from '../test-env'
import { hashPasswordSync } from '../../src/security/password'

const ROOT = '/bookmarks/reimport'
const DEV = 'device-reimport-0001'
const OTHER_DEV = 'device-reimport-0002'
const ADDED_AT = '2020-01-02T03:04:05.000Z'

let env: TestEnv | undefined
let auth = ''

beforeEach(() => {
    // app.request 不走 fetch；任何意外模型出站在测试进程中立即失败，不接触真实端点。
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('D151 test forbids network access')))
})

afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    env?.userDbs.closeAll()
    env?.store.db.close()
    env?.cleanup()
    env = undefined
    auth = ''
})

function request(
    url: string,
    method = 'GET',
    body?: unknown,
    token: string | null = auth,
    app = env!.app,
): Promise<Response> {
    const target = url === '/auth/login' || url === '/auth/register' ? url : `/api/v1${url}`
    return Promise.resolve(app.request(target, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }))
}

async function ok<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    expect(res.headers.get('content-type')).toContain('application/json')
    return JSON.parse(text) as T
}

async function error(res: Response, status: number, code: string, context = '') {
    const text = await res.text()
    expect(res.status, `${context}: ${text}`).toBe(status)
    const body = JSON.parse(text) as { error: string; hint: string }
    expect(body, context).toMatchObject({ error: code, hint: expect.any(String) })
    expect(body.hint, context).toMatch(/[\u3400-\u9fff]/) // 不止裸错误码：必须给用户可读的原因/下一步。
    return body
}

async function setup(withAi = false) {
    const llm = new LlmClient({ baseUrl: 'https://llm.reimport.invalid/v1', apiKey: null, model: 'd151-fixture' })
    const chat = vi.spyOn(llm, 'chat').mockRejectedValue(new Error('reimport must not call chat'))
    const chatJson = vi.spyOn(llm, 'chatJson').mockRejectedValue(new Error('reimport must not call chatJson'))
    const embeddings = vi.spyOn(llm, 'embeddings').mockRejectedValue(new Error('reimport must not call embeddings'))
    const crawl = vi.fn().mockResolvedValue({
        ok: false, status: 503, readBody: async () => Buffer.from(''), dispose: () => undefined,
    })
    const cover = vi.fn().mockResolvedValue(null)
    env = makeEnv(withAi ? llm : null, true, {
        adminPassword: fixturePassword(),
        crawlFetcher: crawl,
        coverFetcher: cover,
        // 真正打开自动创建触发器，证明新 API 没有借普通收藏入口偷偷补抓/物化。
        autoCaptureTriggers: withAi,
    })
    const login = await ok<{ token: string }>(await request('/auth/login', 'POST', {
        username: 'admin', password: fixturePassword(), label: 'd151-owner',
    }, null))
    auth = login.token
    expect(auth).toBeTruthy()
    return { chat, chatJson, embeddings, crawl, cover }
}

function item(name: string, folderPath = ['新导航']): BrowserReimportItem {
    return { url: `https://reimport.test/${name}`, title: `来源 ${name}`, folderPath }
}

function seedBookmark(name: string, folderId: string, isPrivate = false) {
    const url = `https://reimport.test/${name}`
    const canonical = canonicalizeUrl(url)!
    return env!.store.createBookmark({
        folderId, urlRaw: url, urlCanonical: canonical.canonical,
        title: `旧库 ${name}`, urlKeyVersion: canonical.rulesVersion, isPrivate,
    })
}

/** 正常、私密、用户归档、合并软归档、资料隐藏、待转换入口，全部真实落库。 */
function seedLibrary() {
    const s = env!.store
    const inbox = s.createFolder('📥 收纳盒', null, 'user', true)
    const old = s.createFolder('旧目录', null, 'user')
    s.createFolder('旧空子目录', old.id, 'imported')
    const other = s.createFolder('旧其他根', null, 'user', false, 'other')
    const normal = seedBookmark('normal', old.id)
    const privateBm = seedBookmark('private', other.id, true)
    const archived = seedBookmark('archived', old.id)
    s.updateBookmark(archived.id, { status: 'archived' })
    const merged = seedBookmark('merged', old.id)
    s.updateBookmark(merged.id, { archived_into: normal.id })
    const hidden = seedBookmark('hidden', old.id)
    s.upsertCache({ bookmarkId: hidden.id, l2Text: '旧资料全文。'.repeat(80), fetchedVia: 'extension_capture' })
    s.upsertMaterial({ bookmarkId: hidden.id, type: 'article', signals: [] })
    expect(s.anchorConvertedBookmark(hidden.id)).toBeTruthy()
    const dismissed = s.upsertMaterial({ bookmarkId: archived.id, type: 'video', signals: [] })
    s.db.prepare("UPDATE material SET status = 'dismissed' WHERE id = ?").run(dismissed.id)
    const pending = seedBookmark('pending', inbox.id)
    s.upsertInboxState(pending.id, 'pending', null, null, 0)
    s.upsertIdentity({ deviceId: DEV, browserBookmarkId: 'old-normal', appBookmarkId: normal.id })
    s.upsertIdentity({ deviceId: OTHER_DEV, browserBookmarkId: 'other-old', appBookmarkId: normal.id })
    s.upsertFolderIdentity({ deviceId: DEV, browserFolderId: 'old-folder', appFolderId: old.id })
    s.enqueueBrowserOpIdempotent({
        deviceId: DEV, op: 'move', browserBookmarkId: 'old-normal', payload: { folderName: old.name },
    })
    s.insertSnapshot('d151-old-snapshot', hidden.id, path.join(env!.dataDir, 'old-snapshot.mhtml'), 123)
    s.setPref('notify_style', 'silent')
    s.addPrivacyPattern('account.reimport.invalid')
    const versionId = s.saveVersion(null, [], { label: 'D151 前的历史' })
    return { inbox, old, other, normal, privateBm, archived, merged, hidden, pending, versionId }
}

/** 对比正式数据和 changes，排除任务/批次/设备心跳/审计这些允许变化的控制面。 */
function libraryState() {
    return Object.fromEntries([
        'bookmarks', 'folders', 'content_cache', 'material', 'material_conversion_candidate',
        'inbox_state', 'bookmark_identity', 'folder_identity', 'pending_browser_ops',
        'snapshot', 'changes', 'library_write_epoch',
    ].map(table => [table, env!.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
}

interface UserBackup {
    format: string
    exported_at: string
    account: { username: string } | null
    bookmarks: BookmarkRow[]
    folders: FolderRow[]
    caches: Array<Record<string, unknown>>
    materials: Array<Record<string, unknown>>
    inbox: Array<Record<string, unknown>>
    organize_versions: Array<{ id: string }>
    preferences: Array<Record<string, unknown>>
    privacy_domains: Array<Record<string, unknown>>
    providers: Array<Record<string, unknown>>
}

function withoutClock(body: UserBackup) {
    return { ...body, exported_at: '' }
}

async function exportLibrary(token = auth, app = env!.app) {
    return withoutClock(await ok<UserBackup>(await request('/export/user', 'GET', undefined, token, app)))
}

interface CreateBody {
    deviceId: string
    scope: BrowserReimportScope
    total: number
    revision: string
    confirm: true
    idempotencyKey: string
}

async function preflight(token = auth, app = env!.app) {
    return ok<BrowserReimportPreflight>(await request(`${ROOT}/preflight`, 'GET', undefined, token, app))
}

async function start(total = 1, overrides: Partial<CreateBody> = {}, token = auth, app = env!.app) {
    const before = await preflight(token, app)
    const input: CreateBody = {
        deviceId: DEV, scope: 'all', total, revision: before.revision,
        confirm: true, idempotencyKey: 'd151-fixture-reimport', ...overrides,
    }
    const task = await ok<BrowserReimportTask>(await request(`${ROOT}/tasks`, 'POST', input, token, app), 201)
    expect(task).toMatchObject({
        id: expect.any(String), clientKey: input.idempotencyKey, deviceId: input.deviceId,
        scope: input.scope, state: 'uploading', total, received: 0, before: before.counts,
        createdAt: expect.any(String), updatedAt: expect.any(String), expiresAt: expect.any(String),
        backup: null, report: null, error: null,
    })
    return { task, input, before }
}

async function stage(id: string, offset: number, items: BrowserReimportItem[], token = auth, app = env!.app) {
    return ok<BrowserReimportTask>(await request(`${ROOT}/tasks/${id}/batches`, 'POST', { offset, items }, token, app))
}

async function commit(id: string, token = auth, app = env!.app) {
    return ok<BrowserReimportTask>(await request(`${ROOT}/tasks/${id}/commit`, 'POST', { confirm: true }, token, app))
}

async function current(deviceId = DEV, token = auth, app = env!.app) {
    return ok<{ task: BrowserReimportTask | null }>(await request(
        `${ROOT}/tasks/current?deviceId=${encodeURIComponent(deviceId)}`, 'GET', undefined, token, app,
    ))
}

async function ingest(items: BrowserReimportItem[], key: string, token = auth) {
    return ok<{ imported: number }>(await request('/bookmarks/ingest', 'POST', {
        deviceId: DEV, idempotencyKey: key, items,
    }, token))
}

function backupFile(accountId: string, task: BrowserReimportTask) {
    const owner = createHash('sha256').update(accountId).digest('hex')
    return path.join(env!.dataDir, 'backups', 'browser-reimport', owner, task.backup!.filename)
}

function expectNoCredentials(value: unknown): void {
    if (!value || typeof value !== 'object') return
    for (const [key, nested] of Object.entries(value)) {
        expect(key).not.toMatch(/^(password(?:_hash)?|admin_password_hash|api_?key|token(?:_hash)?|secret)$/i)
        expectNoCredentials(nested)
    }
}

describe('D151 重新导入 HTTP 契约与真实预检', () => {
    it('预检包含私密、隐藏、归档、合并行与已移出资料，目录只计非系统行，不返回假 0', async () => {
        await setup()
        seedLibrary()
        const res = await request(`${ROOT}/preflight`)
        expect(res.headers.get('cache-control')).toContain('no-store')
        const body = await ok<BrowserReimportPreflight>(res)
        expect(body).toMatchObject({
            accountId: 'self', activeTask: null,
            counts: { bookmarks: 6, privateBookmarks: 1, folders: 3, materials: 2 },
        })
        expect(body.revision).toEqual(expect.any(String))
        expect(body.revision.length).toBeGreaterThan(0)
        expect((await preflight()).revision).toBe(body.revision)
        const exported = await exportLibrary()
        expect(exported.bookmarks).toHaveLength(body.counts.bookmarks)
        expect(exported.materials).toHaveLength(body.counts.materials)
        expect(exported.bookmarks.some(b => b.materialized_at)).toBe(true)
        expect(exported.bookmarks.some(b => b.archived_into)).toBe(true)
    })

    it.each([
        { name: '缺确认', patch: { confirm: undefined }, code: 'confirm_required' },
        { name: '取消确认', patch: { confirm: false }, code: 'confirm_required' },
        { name: '字符串确认', patch: { confirm: 'true' }, code: 'confirm_required' },
        { name: '空来源', patch: { total: 0 }, code: 'invalid_request' },
        { name: '负条数', patch: { total: -1 }, code: 'invalid_request' },
        { name: '小数条数', patch: { total: 1.5 }, code: 'invalid_request' },
        { name: '字符串条数', patch: { total: '1' }, code: 'invalid_request' },
        { name: '超安全整数条数', patch: { total: Number.MAX_SAFE_INTEGER + 1 }, code: 'invalid_request' },
        { name: '非法范围', patch: { scope: 'folder' }, code: 'invalid_request' },
        { name: '过短设备', patch: { deviceId: 'short' }, code: 'invalid_request' },
        { name: '过长设备', patch: { deviceId: 'd'.repeat(65) }, code: 'invalid_request' },
        { name: '空 revision', patch: { revision: '' }, code: 'invalid_request' },
        { name: '过长 revision', patch: { revision: 'r'.repeat(513) }, code: 'invalid_request' },
        { name: '过短幂等键', patch: { idempotencyKey: 'short' }, code: 'invalid_request' },
        { name: '过长幂等键', patch: { idempotencyKey: 'k'.repeat(129) }, code: 'invalid_request' },
    ])('建任务拒绝 $name，正式库和活动槽不变', async ({ patch, code }) => {
        await setup()
        const folder = env!.store.createFolder('原目录', null, 'user')
        seedBookmark('unchanged', folder.id)
        const old = libraryState()
        const { revision } = await preflight()
        await error(await request(`${ROOT}/tasks`, 'POST', {
            deviceId: DEV, scope: 'all', total: 1, revision, confirm: true,
            idempotencyKey: 'd151-invalid-schema', ...patch,
        }), 400, code)
        expect(libraryState()).toEqual(old)
        expect((await preflight()).activeTask).toBeNull()
    })

    it('无效 JSON 不进入任务或提交，未知任务与 current 使用各自的结构化协议', async () => {
        await setup()
        const badJson = await env!.app.request(`/api/v1${ROOT}/tasks`, {
            method: 'POST', headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' }, body: '{',
        })
        await error(badJson, 400, 'confirm_required')
        for (const url of [`${ROOT}/tasks/current`, `${ROOT}/tasks/current?deviceId=short`]) {
            await error(await request(url), 400, 'invalid_request')
        }
        expect(await current()).toEqual({ task: null })
        for (const [suffix, method, body] of [
            ['', 'GET', undefined], ['/backup', 'GET', undefined],
            ['/cancel', 'POST', undefined], ['/commit', 'POST', { confirm: true }],
            ['/batches', 'POST', { offset: 0, items: [item('missing')] }],
        ] as const) {
            await error(await request(`${ROOT}/tasks/missing-task${suffix}`, method, body), 404, 'task_not_found')
        }
        const { task } = await start()
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', {}), 400, 'confirm_required')
        expect((await current()).task?.state).toBe('uploading')
    })

    it('确认期间库发生变化必须重预检；开启同步时必须先停稳并上报关闭', async () => {
        await setup()
        const first = await preflight()
        await ingest([item('changed')], 'd151-before-create-change')
        const input = {
            deviceId: DEV, scope: 'all', total: 1, revision: first.revision,
            confirm: true, idempotencyKey: 'd151-stale-confirmation',
        }
        await error(await request(`${ROOT}/tasks`, 'POST', input), 409, 'library_changed')
        expect((await preflight()).activeTask).toBeNull()
        await ok(await request('/devices/sync-state', 'POST', { deviceId: DEV, enabled: true }))
        const latest = await preflight()
        await error(await request(`${ROOT}/tasks`, 'POST', { ...input, revision: latest.revision }), 409, 'sync_enabled')
        await ok(await request('/devices/sync-state', 'POST', { deviceId: DEV, enabled: false }))
        await start(1, { revision: latest.revision })
    })
})

describe('D151 暂存、原子替换与防回环', () => {
    it('全量暂存期间读到旧库；备份后整库替换、跨批去重、继承私密/层级/时间/身份，零模型与物化', async () => {
        const spies = await setup(true)
        const old = seedLibrary()
        const created = vi.spyOn(env!.pipeline, 'onBookmarkCreated')
        const before = await exportLibrary()
        const state = libraryState()
        const watermark = env!.store.maxChangeId()
        const source: BrowserReimportItem[] = [
            { ...item('private', ['新导航', '工具']), url: 'https://REIMPORT.test/private?utm_source=new', browserId: 'new-private' },
            { ...item('new-article', ['新导航', '开发']), addedAt: ADDED_AT, browserId: 'new-article' },
            { ...item('private', ['重复不得建目录']), url: 'https://reimport.test/private?utm_medium=duplicate', browserId: 'new-private-duplicate' },
            { ...item('new-tools', ['新导航', '工具']), browserId: 'new-tools' },
            { url: 'chrome://settings/', title: '无效的内部页', folderPath: ['无效不得建目录'] },
            { ...item('unfiled', []), browserId: 'new-unfiled' },
        ]
        const { task } = await start(source.length, { scope: 'bar' })
        await error(await request(`${ROOT}/tasks/${task.id}/backup`), 404, 'backup_not_ready')
        expect(await stage(task.id, 0, source.slice(0, 2))).toMatchObject({ state: 'uploading', received: 2, backup: null })
        expect(await exportLibrary()).toEqual(before)
        expect(libraryState()).toEqual(state)
        expect(await stage(task.id, 2, source.slice(2))).toMatchObject({ received: source.length, report: null })
        expect(await exportLibrary()).toEqual(before)
        expect(libraryState()).toEqual(state)
        expect((await preflight()).activeTask).toMatchObject({ id: task.id, received: source.length })

        const completed = await commit(task.id)
        expect(completed).toMatchObject({
            state: 'completed', received: source.length, error: null,
            report: { imported: 4, skippedDuplicate: 1, skippedInvalid: 1, folders: 4, privateRestored: 1 },
            before: { bookmarks: 6, folders: 3, materials: 2, privateBookmarks: 1 },
            backup: { filename: `pre-reimport-${task.id}.json`, createdAt: expect.any(String) },
        })
        const after = await exportLibrary()
        expect(after.bookmarks).toHaveLength(4)
        expect(after.bookmarks.map(b => b.url_canonical).sort()).toEqual([
            'private', 'new-article', 'new-tools', 'unfiled',
        ].map(name => `https://reimport.test/${name}`).sort())
        expect(after.materials).toHaveLength(0)
        expect(after.caches).toHaveLength(0)
        expect(after.inbox).toHaveLength(0)
        expect(after.bookmarks.every(b => b.status === 'normal' && !b.materialized_at && !b.archived_into)).toBe(true)
        for (const bm of before.bookmarks) expect(after.bookmarks.some(b => b.id === bm.id)).toBe(false)
        for (const folder of [old.old, old.other]) expect(after.folders.some(f => f.id === folder.id)).toBe(false)
        expect(after.folders.find(f => f.id === old.inbox.id)).toMatchObject({ is_system_inbox: 1 })
        expect(after.folders.filter(f => !f.is_system_inbox).map(f => f.name).sort()).toEqual(['工具', '开发', '新导航', '未整理'].sort())
        const top = after.folders.find(f => f.name === '新导航')!
        const leaf = after.folders.find(f => f.name === '开发')!
        expect(leaf.parent_id).toBe(top.id)
        expect(leaf.source).toBe('imported')
        const newBm = after.bookmarks.find(b => b.title === '来源 new-article')!
        expect(newBm).toMatchObject({ folder_id: leaf.id, added_at: ADDED_AT, url_raw: source[1]!.url })
        const restored = after.bookmarks.find(b => b.url_canonical === 'https://reimport.test/private')!
        expect(restored).toMatchObject({ is_private: 1, title: '来源 private', url_raw: source[0]!.url })
        // 用户设置保留；内部一次性回灌完成位必须在重导事务里置位，避免重启后自动转资料。
        expect(after.preferences.filter(p => p.key !== 'materials_backfilled_v10')).toEqual(before.preferences.filter(p => p.key !== 'materials_backfilled_v10'))
        expect(env!.store.getPref('materials_backfilled_v10')).toBe(true)
        expect(after.privacy_domains).toEqual(before.privacy_domains)
        expect(after.organize_versions).toEqual(before.organize_versions)
        expect(after.organize_versions.some(v => v.id === old.versionId)).toBe(true)
        expect(env!.store.pendingMaterialCandidates()).toHaveLength(0)
        expect(env!.store.db.prepare('SELECT * FROM snapshot').all()).toHaveLength(0)
        expect(env!.store.deviceSyncEnabled(DEV)).toBe(false)

        const identities = await ok<{ identities: Array<{ browser_bookmark_id: string; app_bookmark_id: string; app_exists: boolean }> }>(
            await request(`/browser/identities?deviceId=${DEV}`),
        )
        expect(identities.identities.map(i => i.browser_bookmark_id).sort()).toEqual([
            'new-private', 'new-private-duplicate', 'new-article', 'new-tools', 'new-unfiled',
        ].sort())
        expect(identities.identities.filter(i => i.app_bookmark_id === restored.id)).toHaveLength(2)
        expect(identities.identities.every(i => i.app_exists)).toBe(true)
        expect(await ok(await request(`/browser/folder-identities?deviceId=${DEV}`))).toEqual({ identities: [] })
        expect(await ok(await request(`/browser/ops?deviceId=${DEV}`))).toEqual({ ops: [] })
        // 同时锁 delete 与 upsert 防回环，不把 reset_required 或 sync_off 的空数组当成成功。
        const own = await ok<{ items: unknown[]; reset_required?: boolean; sync_off?: boolean }>(
            await request(`/sync/pull?cursor=${watermark}&device=${DEV}`),
        )
        expect(own.reset_required).toBeUndefined()
        expect(own.sync_off).toBeUndefined()
        expect(own.items).toEqual([])
        const other = await ok<{ items: Array<{ entity: string; op: string; payload: Record<string, unknown> }> }>(
            await request(`/sync/pull?cursor=${watermark}&device=${OTHER_DEV}`),
        )
        expect(other.items.some(i => i.entity === 'bookmark' && i.op === 'delete')).toBe(true)
        expect(other.items.some(i => i.entity === 'bookmark' && i.op === 'upsert')).toBe(true)
        expect(other.items.some(i => i.entity === 'folder' && i.op === 'delete')).toBe(true)
        expect(other.items.find(i => i.entity === 'bookmark' && i.op === 'delete' && i.payload.url === restored.url_canonical))
            .toMatchObject({ payload: { is_private: 1 } })
        expect(other.items.filter(i => i.entity === 'bookmark' && i.payload.url_canonical === restored.url_canonical && i.op === 'upsert'))
            .toEqual([expect.objectContaining({ payload: expect.objectContaining({ is_private: 1 }) })])

        const download = await request(`${ROOT}/tasks/${task.id}/backup`)
        expect(download.headers.get('content-disposition')).toBe(`attachment; filename="${completed.backup!.filename}"`)
        expect(download.headers.get('cache-control')).toContain('no-store')
        expect(withoutClock(await ok<UserBackup>(download))).toEqual(before)
        expect(existsSync(backupFile('self', completed))).toBe(true)
        expect(withoutClock(JSON.parse(readFileSync(backupFile('self', completed), 'utf8')) as UserBackup)).toEqual(before)
        expect((await preflight()).activeTask).toBeNull()
        expect((await current()).task).toEqual(completed)
        expect(await ok(await request(`${ROOT}/tasks/${task.id}`))).toEqual(completed)
        expect(created).not.toHaveBeenCalled()
        for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
    })

    it('offset 缺口、同位置不同载荷、超总数与上传未齐均拒绝；同载荷重放不重复计数', async () => {
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start(3)
        await error(await request(`${ROOT}/tasks/${task.id}/batches`, 'POST', { offset: 1, items: [item('gap')] }), 409, 'batch_gap')
        const first = [item('first')]
        expect(await stage(task.id, 0, first)).toMatchObject({ received: 1 })
        expect(await stage(task.id, 0, first)).toMatchObject({ received: 1 })
        await error(await request(`${ROOT}/tasks/${task.id}/batches`, 'POST', { offset: 0, items: [item('different')] }), 409, 'batch_conflict')
        await error(await request(`${ROOT}/tasks/${task.id}/batches`, 'POST', { offset: 1, items: [item('2'), item('3'), item('4')] }), 409, 'upload_overflow')
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 409, 'upload_incomplete')
        expect((await current()).task).toMatchObject({ id: task.id, state: 'uploading', received: 1, backup: null })
        expect(libraryState()).toEqual(old)
    })

    it.each([
        { name: '负 offset', body: { offset: -1, items: [item('bad-offset')] } },
        { name: '小数 offset', body: { offset: 0.5, items: [item('bad-offset')] } },
        { name: '字符串 offset', body: { offset: '0', items: [item('bad-offset')] } },
        { name: '空 items', body: { offset: 0, items: [] } },
        { name: '超过 2000 条', body: { offset: 0, items: Array.from({ length: 2001 }, () => item('overflow')) } },
        { name: '空标题', body: { offset: 0, items: [{ ...item('bad-title'), title: '' }] } },
        { name: '超长标题', body: { offset: 0, items: [{ ...item('bad-title'), title: 't'.repeat(513) }] } },
        { name: '超深目录', body: { offset: 0, items: [item('bad-path', Array.from({ length: 17 }, () => '目录'))] } },
        { name: '非法时间', body: { offset: 0, items: [{ ...item('bad-time'), addedAt: 'yesterday' }] } },
        { name: '超长浏览器 ID', body: { offset: 0, items: [{ ...item('bad-id'), browserId: 'b'.repeat(65) }] } },
    ])('批次复用 ingest schema 拒绝 $name，不改变接收进度或正式表', async ({ body }) => {
        await setup()
        const { task } = await start(2001)
        const old = libraryState()
        await error(await request(`${ROOT}/tasks/${task.id}/batches`, 'POST', body), 400, 'invalid_request')
        expect((await current()).task).toMatchObject({ received: 0, state: 'uploading' })
        expect(libraryState()).toEqual(old)
    })

    it('HTTP 单批 2000 条边界可暂存，全部非 HTTP 来源即使传齐也不能提交清空旧库', async () => {
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start(2000)
        const invalid: BrowserReimportItem = { url: 'file:///d151/fixture', title: '本地页', folderPath: [] }
        expect(await stage(task.id, 0, Array.from({ length: 2000 }, () => invalid))).toMatchObject({ received: 2000 })
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 400, 'empty_source')
        expect((await current()).task).toMatchObject({ state: 'uploading', backup: null, report: null })
        expect(libraryState()).toEqual(old)
    })

    it('相同建任务 key 同确认重放返回原进度，修改确认冲突；活动任务占槽不新建第二份', async () => {
        await setup()
        const { task, input } = await start(2)
        await stage(task.id, 0, [item('one')])
        const replay = await ok<BrowserReimportTask>(await request(`${ROOT}/tasks`, 'POST', input), 201)
        expect(replay).toMatchObject({ id: task.id, received: 1, total: 2 })
        for (const patch of [{ total: 3 }, { scope: 'other' }, { deviceId: OTHER_DEV }, { revision: 'changed' }]) {
            await error(await request(`${ROOT}/tasks`, 'POST', { ...input, ...patch }), 409, 'idempotency_conflict')
        }
        await error(await request(`${ROOT}/tasks`, 'POST', { ...input, idempotencyKey: 'd151-another-task' }), 409, 'browser_reimport_active')
        expect((await current()).task?.id).toBe(task.id)
        expect((await current(OTHER_DEV)).task).toBeNull()
    })

    it('完成回包丢失可查询/重放，后续新增也不被第二次清空，原备份不覆盖', async () => {
        await setup()
        seedLibrary()
        const { task, input } = await start()
        await stage(task.id, 0, [item('completed')])
        const completed = await commit(task.id)
        const file = backupFile('self', completed)
        const rawBackup = readFileSync(file, 'utf8')
        const files = readdirSync(path.dirname(file))
        expect(await ingest([item('after-completed')], 'd151-later-normal-ingest')).toMatchObject({ imported: 1 })
        const after = libraryState()
        expect(await commit(task.id)).toEqual(completed)
        expect(await ok(await request(`${ROOT}/tasks`, 'POST', input), 201)).toEqual(completed)
        expect((await current()).task).toEqual(completed)
        expect(libraryState()).toEqual(after)
        expect(readFileSync(file, 'utf8')).toBe(rawBackup)
        expect(readdirSync(path.dirname(file))).toEqual(files)
        await error(await request(`${ROOT}/tasks/${task.id}/cancel`, 'POST'), 409, 'invalid_state')
    })

    it('取消清暂存且原库完整，重复取消幂等并释放账号写入槽', async () => {
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start(2)
        await stage(task.id, 0, [item('cancelled')])
        const cancelled = await ok<BrowserReimportTask>(await request(`${ROOT}/tasks/${task.id}/cancel`, 'POST'))
        expect(cancelled).toMatchObject({ state: 'cancelled', backup: null, report: null })
        expect(await ok(await request(`${ROOT}/tasks/${task.id}/cancel`, 'POST'))).toEqual(cancelled)
        expect((await current()).task).toEqual(cancelled)
        expect(libraryState()).toEqual(old)
        expect(env!.store.db.prepare('SELECT * FROM browser_reimport_batch WHERE task_id = ?').all(task.id)).toHaveLength(0)
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 409, 'invalid_state')
        await error(await request(`${ROOT}/tasks/${task.id}/batches`, 'POST', { offset: 1, items: [item('late')] }), 409, 'invalid_state')
        expect(await ingest([item('after-cancel')], 'd151-write-after-cancel')).toMatchObject({ imported: 1 })
    })

    it('查询不续租，上传续租；30 分钟失联过期保留旧库并释放锁', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2026-12-12T01:00:00.000Z'))
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start(3)
        const first = await stage(task.id, 0, [item('ttl-one')])
        vi.setSystemTime(new Date(Date.parse(first.updatedAt) + BROWSER_REIMPORT_IDLE_MS / 2))
        expect((await current()).task?.expiresAt).toBe(first.expiresAt)
        expect((await preflight()).activeTask?.expiresAt).toBe(first.expiresAt)
        const renewed = await stage(task.id, 1, [item('ttl-two')])
        expect(Date.parse(renewed.expiresAt)).toBe(Date.now() + BROWSER_REIMPORT_IDLE_MS)
        expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(first.expiresAt))
        vi.setSystemTime(new Date(Date.parse(renewed.expiresAt) + 1))
        expect((await current()).task).toMatchObject({
            id: task.id, state: 'expired', error: { code: 'expired', hint: expect.any(String) }, backup: null,
        })
        expect((await preflight()).activeTask).toBeNull()
        expect(libraryState()).toEqual(old)
        expect(env!.store.db.prepare('SELECT * FROM browser_reimport_batch WHERE task_id = ?').all(task.id)).toHaveLength(0)
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 409, 'invalid_state')
        expect(await ingest([item('after-expiry')], 'd151-write-after-expiry')).toMatchObject({ imported: 1 })
    })
})

describe('D151 写入互斥、身份与真实备份', () => {
    it.each(['uploading', 'committing'] as const)('%s 时普通写入口与 GET 扫描均早期 409，导出/查询仍可读且不先发模型', async state => {
        const spies = await setup(true)
        const seeded = seedLibrary()
        const { task } = await start()
        await stage(task.id, 0, [item('pending-commit')])
        if (state === 'committing') env!.store.prepareBrowserReimportCommit(task.id)
        const old = libraryState()
        const mutations: Array<[string, string, unknown?]> = [
            ['POST', '/bookmarks', { url: item('blocked-capture').url, title: '不许调用分类', folderId: seeded.old.id }],
            ['POST', '/bookmarks/ingest', { idempotencyKey: 'd151-blocked-ingest', items: [item('blocked')] }],
            ['POST', '/bookmarks/ingest/html', '<A HREF="https://reimport.test/blocked">blocked</A>'],
            ['POST', '/sync/apply', { deviceId: DEV, mutations: [{ type: 'bookmark.delete', appBookmarkId: seeded.normal.id }] }],
            ['POST', '/organize/sessions', { message: '整理全部书签' }],
            ['POST', '/organize/tasks', { scope: 'library', requestId: 'd151-blocked-organize' }],
            ['POST', '/bookmarks/reset-library', { deviceId: DEV, confirm: true }],
            ['POST', '/bookmarks/realign', { deviceId: DEV, items: [item('normal')] }],
            ['POST', '/import/json', { bookmarks: [] }],
            ['POST', '/materials/convert', { bookmarkId: seeded.normal.id }],
            ['PATCH', `/bookmarks/${seeded.normal.id}`, { title: '不许修改' }],
            ['DELETE', `/folders/${seeded.old.id}`],
            ['GET', '/materials/scan/stream?limit=1'],
        ]
        for (const [method, url, body] of mutations) {
            await error(await request(url, method, body), 409, 'browser_reimport_active', `${method} ${url}`)
        }
        expect(libraryState()).toEqual(old)
        expect((await current()).task?.state).toBe(state) // 同进程查询不能把正在 committing 的请求当作中断。
        expect((await preflight()).activeTask?.id).toBe(task.id)
        const explicit = await request('/export/user')
        expect(explicit.headers.get('content-disposition')).toContain('attachment;')
        expect((await ok<UserBackup>(explicit)).bookmarks).toHaveLength(6)
        expect((await ok<{ bookmarks: BookmarkRow[] }>(await request('/export/json'))).bookmarks.length).toBeGreaterThan(0)
        expect((await ok<BookmarkRow[]>(await request('/bookmarks'))).some(b => b.id === seeded.normal.id)).toBe(true)
        for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
    })

    it('所有新端点都受真实 bearer 鉴权，无凭据/伪凭据不落库、不泄露任务或备份', async () => {
        await setup()
        const { task } = await start()
        const calls: Array<[string, string, unknown?]> = [
            ['GET', `${ROOT}/preflight`], ['GET', `${ROOT}/tasks/current?deviceId=${DEV}`],
            ['GET', `${ROOT}/tasks/${task.id}`], ['GET', `${ROOT}/tasks/${task.id}/backup`],
            ['POST', `${ROOT}/tasks`, {}], ['POST', `${ROOT}/tasks/${task.id}/batches`, { offset: 0, items: [item('unauth')] }],
            ['POST', `${ROOT}/tasks/${task.id}/commit`, { confirm: true }], ['POST', `${ROOT}/tasks/${task.id}/cancel`],
        ]
        for (const token of [null, 'd151-fixture-invalid-bearer']) {
            for (const [method, url, body] of calls) {
                const res = await request(url, method, body, token)
                expect(res.status, `${method} ${url}`).toBe(401)
            }
        }
        expect((await current()).task).toMatchObject({ id: task.id, state: 'uploading', received: 0, backup: null })
    })

    it('owner 与两个注册账号的槽/任务/文件完全隔离；备份含清空前私密却不含凭据，仅能显式下载自己的原备份', async () => {
        await setup()
        seedLibrary()
        env!.store.saveProviderConfig({
            providerId: 'd151-fixture', baseUrl: 'https://model.reimport.invalid/v1',
            apiKey: fixtureDummyApiKey(), purposeModels: { organize: 'fixture' }, enabled: false,
        })
        const users: Array<{ token: string; id: string; name: string }> = [{ token: auth, id: 'self', name: 'admin' }]
        for (const username of ['reimport-alice', 'reimport-bob']) {
            // D214：自建实例取消公开注册；测试直接从注册表建立两个租户（与管理员建号同结果）
            const created = env!.registry.createUser(username, hashPasswordSync(fixturePassword('second')), null, 'user')
            env!.userDbs.dbFor(created.id)
            const reg = env!.registry.createToken(created.id, `d151-${username}`)
            users.push({ token: reg.token, id: created.id, name: username })
        }
        const owner = await start(1, {}, users[0]!.token)
        await error(await request(`${ROOT}/tasks/${owner.task.id}/backup`), 404, 'backup_not_ready')
        // owner 已锁住，别人的正式写入仍正常；相同设备与幂等 key 也只在各自账号内去重。
        const jobs = [{ ...users[0]!, ...owner }]
        for (const user of users.slice(1)) {
            expect(await ingest([item(user.name)], `d151-seed-${user.name}`, user.token)).toMatchObject({ imported: 1 })
            const job = await start(1, {}, user.token)
            expect(job.before).toMatchObject({ accountId: user.id, counts: { bookmarks: 1, privateBookmarks: 0, materials: 0 } })
            jobs.push({ ...user, ...job })
        }
        expect(new Set(jobs.map(j => j.task.id)).size).toBe(3)
        const completed: Array<BrowserReimportTask> = []
        for (const job of jobs) {
            await stage(job.task.id, 0, [item(`replacement-${job.name}`)], job.token)
            completed.push(await commit(job.task.id, job.token))
        }
        const rawBackups: string[] = []
        for (const [i, job] of jobs.entries()) {
            const unauthenticated = await request(`${ROOT}/tasks/${job.task.id}/backup`, 'GET', undefined, null)
            expect(unauthenticated.status).toBe(401) // 文件已经真实存在，也不能匿名下载。
            const res = await request(`${ROOT}/tasks/${job.task.id}/backup`, 'GET', undefined, job.token)
            expect(res.status).toBe(200)
            expect(res.headers.get('content-type')).toContain('application/json')
            expect(res.headers.get('content-disposition')).toBe(`attachment; filename="${completed[i]!.backup!.filename}"`)
            expect(res.headers.get('cache-control')).toContain('no-store')
            const raw = await res.text()
            rawBackups.push(raw)
            const body = JSON.parse(raw) as UserBackup
            expect(body.format).toBe('my-favorites-user-data')
            expect(body.account?.username).toBe(job.name)
            expect(body.bookmarks.some(b => b.title === `来源 replacement-${job.name}`)).toBe(false)
            expect(body.bookmarks.some(b => b.is_private === 1)).toBe(i === 0)
            expect(body.bookmarks).toHaveLength(i === 0 ? 6 : 1)
            if (i > 0) expect(body.bookmarks[0]!.title).toBe(`来源 ${job.name}`)
            expectNoCredentials(body)
            for (const user of users) expect(raw).not.toContain(user.token)
            for (const secret of [fixturePassword(), fixturePassword('second'), fixtureDummyApiKey()]) expect(raw).not.toContain(secret)
            expect(readFileSync(backupFile(job.id, completed[i]!), 'utf8')).toBe(raw)
            expect((await current(DEV, job.token)).task?.id).toBe(job.task.id)
            expect((await preflight(job.token)).counts.bookmarks).toBe(1)
        }
        for (const [i, actor] of jobs.entries()) {
            for (const [j, target] of jobs.entries()) {
                if (i === j) continue
                for (const suffix of ['', '/backup']) {
                    await error(await request(`${ROOT}/tasks/${target.task.id}${suffix}`, 'GET', undefined, actor.token), 404, 'task_not_found')
                }
                await error(await request(`${ROOT}/tasks/${target.task.id}/cancel`, 'POST', undefined, actor.token), 404, 'task_not_found')
            }
            // 客户端 path/filename/accountId 参数不能把本任务下载重定向到另一个账号文件。
            const other = jobs[(i + 1) % jobs.length]!
            const query = new URLSearchParams({
                filename: completed[(i + 1) % jobs.length]!.backup!.filename,
                path: backupFile(other.id, completed[(i + 1) % jobs.length]!), accountId: other.id,
            })
            const res = await request(`${ROOT}/tasks/${actor.task.id}/backup?${query}`, 'GET', undefined, actor.token)
            expect(res.status).toBe(200)
            expect(await res.text()).toBe(rawBackups[i])
        }
    })
})

describe('D151 备份/事务失败与刷新接管', () => {
    it('真实备份路径被普通文件占用时 500 backup_failed，迁移备份目录与正式库不受损', async () => {
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start()
        await stage(task.id, 0, [item('cannot-backup')])
        const backups = path.join(env!.dataDir, 'backups')
        const originalBackups = readdirSync(backups)
        // 不覆盖/移动夹具已有 backups，只占用 D151 自己的新子路径制造真实 ENOTDIR。
        const blocker = path.join(backups, 'browser-reimport')
        expect(existsSync(blocker)).toBe(false)
        writeFileSync(blocker, 'd151-not-a-directory', { flag: 'wx' })
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 500, 'backup_failed')
        expect(libraryState()).toEqual(old)
        expect(readFileSync(blocker, 'utf8')).toBe('d151-not-a-directory')
        expect(readdirSync(backups).filter(name => name !== 'browser-reimport')).toEqual(originalBackups)
        const failed = await ok<BrowserReimportTask>(await request(`${ROOT}/tasks/${task.id}`))
        expect(failed).toMatchObject({ state: 'failed', error: { code: 'backup_failed', hint: expect.any(String) }, backup: null, report: null })
        expect((await current()).task).toEqual(failed)
        expect((await preflight()).activeTask).toBeNull()
        await error(await request(`${ROOT}/tasks/${task.id}/backup`), 404, 'backup_not_ready')
        expect(await ingest([item('after-backup-failure')], 'd151-after-backup-failure')).toMatchObject({ imported: 1 })
    })

    it('第二条 INSERT 触发 SQLite ABORT，HTTP 500 commit_failed；原库/changes/队列整事务回滚，失败任务仍能下载原备份', async () => {
        await setup()
        seedLibrary()
        const before = await exportLibrary()
        const old = libraryState()
        const { task } = await start(2)
        await stage(task.id, 0, [item('inserted-before-fault'), { ...item('fault'), title: 'D151_INSERT_FAULT' }])
        env!.store.db.exec(`CREATE TEMP TRIGGER d151_insert_fault BEFORE INSERT ON bookmarks
            WHEN NEW.title = 'D151_INSERT_FAULT'
            BEGIN SELECT RAISE(ABORT, 'd151_synthetic_insert_failure'); END`)
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 500, 'commit_failed')
        expect(libraryState()).toEqual(old)
        expect(await exportLibrary()).toEqual(before)
        const failed = await ok<BrowserReimportTask>(await request(`${ROOT}/tasks/${task.id}`))
        expect(failed).toMatchObject({
            state: 'failed', report: null, error: { code: 'commit_failed', hint: expect.any(String) },
            backup: { filename: `pre-reimport-${task.id}.json`, createdAt: expect.any(String) },
        })
        expect((await current()).task).toEqual(failed)
        const res = await request(`${ROOT}/tasks/${task.id}/backup`)
        expect(res.headers.get('content-disposition')).toContain('attachment;')
        expect(withoutClock(await ok<UserBackup>(res))).toEqual(before)
        expect(existsSync(backupFile('self', failed))).toBe(true)
        expect((await preflight()).activeTask).toBeNull()
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }), 409, 'invalid_state')
        expect(libraryState()).toEqual(old)
    })

    it('重建 app 后 current 恢复上传进度，刷新不会自动确认或 apply，继续上传仍不改旧库', async () => {
        await setup()
        seedLibrary()
        const old = libraryState()
        const { task } = await start(2)
        await stage(task.id, 0, [item('resume-one')])
        const reopened = buildApp(env!)
        expect((await current(DEV, auth, reopened)).task).toMatchObject({ id: task.id, received: 1, state: 'uploading', backup: null })
        expect((await current(OTHER_DEV, auth, reopened)).task).toBeNull()
        expect((await preflight(auth, reopened)).activeTask?.id).toBe(task.id)
        expect(libraryState()).toEqual(old)
        expect(await stage(task.id, 1, [item('resume-two')], auth, reopened)).toMatchObject({ received: 2, state: 'uploading' })
        expect((await current(DEV, auth, reopened)).task?.state).toBe('uploading')
        expect(libraryState()).toEqual(old)
        expect(await commit(task.id, auth, reopened)).toMatchObject({ state: 'completed', report: { imported: 2 } })
    })

    it('模拟提交准备后进程中断，新 app 接管为 failed/interrupted，不自动 apply 且旧库完整、锁可释放', async () => {
        const spies = await setup(true)
        seedLibrary()
        const old = libraryState()
        const { task } = await start()
        await stage(task.id, 0, [item('must-not-auto-apply')])
        // 同步 commit 不存在可控 await；只用真实准备屏障构造进程消失时持久化的 committing 状态。
        expect(env!.store.prepareBrowserReimportCommit(task.id).state).toBe('committing')
        expect((await current()).task?.state).toBe('committing')
        const restarted = buildApp(env!)
        const recovered = (await current(DEV, auth, restarted)).task!
        expect(recovered).toMatchObject({
            id: task.id, state: 'failed', report: null, backup: null,
            error: { code: 'interrupted', hint: expect.any(String) },
        })
        expect(libraryState()).toEqual(old)
        expect((await preflight(auth, restarted)).activeTask).toBeNull()
        expect(await ok(await request(`${ROOT}/tasks/${task.id}`, 'GET', undefined, auth, restarted))).toEqual(recovered)
        await error(await request(`${ROOT}/tasks/${task.id}/commit`, 'POST', { confirm: true }, auth, restarted), 409, 'invalid_state')
        expect(libraryState()).toEqual(old)
        expect(env!.store.db.prepare('SELECT * FROM browser_reimport_batch WHERE task_id = ?').all(task.id)).toHaveLength(0)
        for (const spy of Object.values(spies)) expect(spy).not.toHaveBeenCalled()
        const written = await ok<{ imported: number }>(await request('/bookmarks/ingest', 'POST', {
            items: [item('after-interruption')], idempotencyKey: 'd151-after-interruption',
        }, auth, restarted))
        expect(written.imported).toBe(1)
    })
})
