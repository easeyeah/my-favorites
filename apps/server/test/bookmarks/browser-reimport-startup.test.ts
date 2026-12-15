/** D151：启动写者顺序、一次性物化闸与备份 crash 窗；仅独立临时数据库和文件。 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserReimportItem } from '@mf/shared'
import { runAsUser } from '../../src/db/tenancy'
import { BrowserReimportService, recoverBrowserReimportsAtStartup } from '../../src/services/browser-reimport'
import { backfillMaterials } from '../../src/services/materials/materials'
import { makeEnv, type TestEnv } from '../test-env'

vi.mock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>()
    return {
        ...actual,
        writeFileSync: vi.fn(actual.writeFileSync),
        fsyncSync: vi.fn(actual.fsyncSync),
        closeSync: vi.fn(actual.closeSync),
        renameSync: vi.fn(actual.renameSync),
    }
})

const DEVICE = 'd151-startup-device'
const FLAG = 'materials_backfilled_v10'
const OLD_VIDEO = 'https://www.bilibili.com/video/BV1D151OLD01'
const NEW_VIDEO = 'https://www.bilibili.com/video/BV1D151NEW01'
let env: TestEnv | undefined
let nativeFs: typeof import('node:fs')

beforeEach(async () => {
    nativeFs = await vi.importActual<typeof import('node:fs')>('node:fs')
    vi.mocked(writeFileSync).mockReset().mockImplementation(nativeFs.writeFileSync)
    vi.mocked(fsyncSync).mockReset().mockImplementation(nativeFs.fsyncSync)
    vi.mocked(closeSync).mockReset().mockImplementation(nativeFs.closeSync)
    vi.mocked(renameSync).mockReset().mockImplementation(nativeFs.renameSync)
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new Error('D151 startup test forbids network access')))
})

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    env?.userDbs.closeAll()
    env?.store.db.close()
    env?.cleanup()
    env = undefined
})

function setup() {
    env = makeEnv()
    return new BrowserReimportService(env.store, env.registry, env.dataDir)
}

function source(url = 'https://reimport-startup.test/new'): BrowserReimportItem {
    return { url, title: '新来源书签', folderPath: ['浏览器来源'] }
}

function seed(url = 'https://reimport-startup.test/old') {
    const folder = env!.store.ensurePath(['原书签库'])
    return env!.store.createBookmark({ folderId: folder.id, urlRaw: url, urlCanonical: url, title: '原书签' })
}

function upload(service: BrowserReimportService, items = [source()]) {
    const task = service.create({
        deviceId: DEVICE, scope: 'all', total: items.length,
        revision: service.preflight().revision, clientKey: `startup-${randomUUID()}`,
    })
    service.stage(task.id, 0, items)
    return task
}

function ownerDir(owner = 'self') {
    return path.join(env!.dataDir, 'backups', 'browser-reimport', createHash('sha256').update(owner).digest('hex'))
}

function formal() {
    return Object.fromEntries(['bookmarks', 'folders', 'material', 'content_cache', 'material_conversion_candidate', 'inbox_state', 'changes', 'prefs']
        .map(table => [table, env!.store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]))
}

/** 与 index 共用真正的恢复入口；测试只驱动恢复和本地回灌，不启动网络/后台计时器。 */
function startup() {
    recoverBrowserReimportsAtStartup(env!.store, env!.registry, env!.dataDir)
    for (const uid of env!.registry.listUserIds()) runAsUser(uid, () => backfillMaterials(env!.store))
}

describe('D151 启动与资料回灌同一写入边界', () => {
    it('运行中新账号 ingest 视频后 uploading 再重开连接，初始化/直接回灌均不抛，原库和完成位不动', async () => {
        const service = setup() // 服务先运行，再出现新账号，不能只用启动时已回灌过的 owner 夹具。
        const user = env!.registry.createUser('d151-new-video-user', 'synthetic-unused-password-hash')
        const token = env!.registry.createToken(user.id, 'd151-startup-fixture').token
        const ingested = await env!.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
            body: JSON.stringify({ items: [source(OLD_VIDEO)], deviceId: DEVICE, idempotencyKey: 'd151-startup-video-ingest' }),
        })
        expect(ingested.status).toBe(200)
        const task = runAsUser(user.id, () => upload(service))
        const before = runAsUser(user.id, () => {
            expect(env!.store.getPref(FLAG)).toBeFalsy()
            expect(env!.store.countMaterials().total).toBe(0)
            return formal()
        })
        expect(runAsUser(user.id, () => backfillMaterials(env!.store))).toEqual({ scanned: 0, created: 0 })
        env!.userDbs.closeAll()
        expect(() => startup()).not.toThrow()
        runAsUser(user.id, () => {
            expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'uploading', received: 1 })
            expect(formal()).toEqual(before)
            expect(env!.store.getPref(FLAG)).toBeFalsy()
        })
    })

    it('index 使用的逐账号恢复入口在任何 HTTP 前释放遗留 committing，原库保留且不自动 apply', () => {
        const service = setup()
        const users = ['d151-startup-a', 'd151-startup-b'].map(name => env!.registry.createUser(name, 'synthetic-unused-password-hash'))
        const interrupted = users.map(user => runAsUser(user.id, () => {
            seed()
            const task = upload(service)
            env!.store.prepareBrowserReimportCommit(task.id)
            return { user, task, before: formal() }
        }))
        env!.userDbs.closeAll()
        // 不先访问 /current 或 /preflight 来替真正启动流程补 recovery。
        recoverBrowserReimportsAtStartup(env!.store, env!.registry, env!.dataDir)
        for (const { user, task, before } of interrupted) runAsUser(user.id, () => {
            expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'failed', error: { code: 'interrupted' }, report: null })
            expect(env!.store.activeBrowserReimport()).toBeNull()
            expect(formal()).toEqual(before)
            expect(env!.store.findByCanonical(source().url)).toBeUndefined()
            expect(() => backfillMaterials(env!.store)).not.toThrow()
            expect(() => env!.store.createFolder('启动后可写', null)).not.toThrow()
        })
    })

    it('成功 finish 的内部完成位持久化；新来源视频在下一次启动不被旧的一次性回灌物化', () => {
        const service = setup()
        const user = env!.registry.createUser('d151-completed-video-user', 'synthetic-unused-password-hash')
        const completed = runAsUser(user.id, () => {
            seed()
            const task = upload(service, [source(NEW_VIDEO)])
            const result = service.commit(task.id)
            expect(env!.store.getPref(FLAG)).toBe(true)
            expect(env!.store.countMaterials().total).toBe(0)
            return result
        })
        env!.userDbs.closeAll()
        startup()
        runAsUser(user.id, () => {
            expect(env!.store.getBrowserReimport(completed.id)).toEqual(completed)
            expect(env!.store.getPref(FLAG)).toBe(true)
            expect(backfillMaterials(env!.store)).toEqual({ scanned: 0, created: 0 })
            expect(env!.store.countMaterials().total).toBe(0)
            expect(env!.store.findByCanonical(NEW_VIDEO)).toMatchObject({ materialized_at: null })
        })
    })
})

describe('D151 完整备份发布与中断恢复', () => {
    it('只以 task.tmp 写入 0600，fsync/close 后才 rename 为最终 JSON，最终路径从不暴露半成品', () => {
        const service = setup()
        seed()
        const task = upload(service)
        const temporary = path.join(ownerDir(), `${task.id}.tmp`)
        const final = path.join(ownerDir(), `pre-reimport-${task.id}.json`)
        vi.mocked(fsyncSync).mockImplementationOnce(fd => {
            expect(existsSync(final)).toBe(false)
            expect(lstatSync(temporary).isFile()).toBe(true)
            expect(lstatSync(temporary).mode & 0o777).toBe(0o600)
            return nativeFs.fsyncSync(fd)
        })
        expect(service.commit(task.id).state).toBe('completed')
        expect(vi.mocked(renameSync)).toHaveBeenCalledWith(temporary, final)
        const fd = vi.mocked(fsyncSync).mock.calls[0]![0]
        const closeIndex = vi.mocked(closeSync).mock.calls.findIndex(call => call[0] === fd)
        expect(closeIndex).toBeGreaterThanOrEqual(0)
        expect(vi.mocked(fsyncSync).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(closeSync).mock.invocationCallOrder[closeIndex]!)
        expect(vi.mocked(closeSync).mock.invocationCallOrder[closeIndex]).toBeLessThan(vi.mocked(renameSync).mock.invocationCallOrder[0]!)
        expect(existsSync(temporary)).toBe(false)
        expect(JSON.parse(readFileSync(final, 'utf8')).bookmarks).toHaveLength(1)
    })

    it.each(['fsync', 'rename'] as const)('%s 失败时只清本次临时文件，正式库和完成位保持不变', failure => {
        const service = setup()
        seed()
        const task = upload(service)
        const before = formal()
        if (failure === 'fsync') vi.mocked(fsyncSync).mockImplementationOnce(() => { throw new Error('synthetic_fsync_failure') })
        else vi.mocked(renameSync).mockImplementationOnce(() => { throw new Error('synthetic_rename_failure') })
        expect(() => service.commit(task.id)).toThrowError(expect.objectContaining({ code: 'backup_failed' }))
        expect(formal()).toEqual(before)
        expect(readdirSync(ownerDir())).toEqual([])
        expect(env!.store.getPref(FLAG)).toBeFalsy()
        expect(service.get(task.id)).toMatchObject({ state: 'failed', backup: null })
    })

    it.each(['final', 'temporary'] as const)('已有 %s 文件不能被覆盖或失败清理误删', target => {
        const service = setup()
        seed()
        const task = upload(service)
        const before = formal()
        mkdirSync(ownerDir(), { recursive: true })
        const final = path.join(ownerDir(), `pre-reimport-${task.id}.json`)
        const temporary = path.join(ownerDir(), `${task.id}.tmp`)
        const existing = target === 'final' ? final : temporary
        nativeFs.writeFileSync(existing, 'already-owned-file', { flag: 'wx' })
        expect(() => service.commit(task.id)).toThrowError(expect.objectContaining({ code: 'backup_failed' }))
        expect(readFileSync(existing, 'utf8')).toBe('already-owned-file')
        expect(existsSync(target === 'final' ? temporary : final)).toBe(false)
        expect(formal()).toEqual(before)
    })

    it('最终备份已落盘、finish 前进程消失，启动恢复附上真实元数据并可 HTTP 下载清空前原件', async () => {
        const service = setup()
        const old = seed()
        const task = upload(service)
        const before = formal()
        // 模拟进程死亡：最终事务还没执行，连正常 catch 的 fail 写回也没有机会执行。
        const finish = vi.spyOn(env!.store, 'finishBrowserReimport').mockImplementationOnce(() => { throw new Error('synthetic_process_death') })
        const fail = vi.spyOn(env!.store, 'failBrowserReimport').mockImplementationOnce(() => { throw new Error('process_already_gone') })
        expect(() => service.commit(task.id)).toThrow('process_already_gone')
        finish.mockRestore()
        fail.mockRestore()
        expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'committing', backup: null })
        const final = path.join(ownerDir(), `pre-reimport-${task.id}.json`)
        const original = readFileSync(final, 'utf8')
        const createdAt = lstatSync(final).mtime.toISOString()
        expect(existsSync(path.join(ownerDir(), `${task.id}.tmp`))).toBe(false)
        recoverBrowserReimportsAtStartup(env!.store, env!.registry, env!.dataDir)
        const restarted = new BrowserReimportService(env!.store, env!.registry, env!.dataDir)
        expect(restarted.get(task.id)).toMatchObject({
            state: 'failed', error: { code: 'interrupted' },
            backup: { filename: path.basename(final), createdAt },
        })
        expect(formal()).toEqual(before)
        expect(restarted.backup(task.id)).toEqual({ file: final, filename: path.basename(final) })
        const downloaded = await env!.app.request(`/api/v1/bookmarks/reimport/tasks/${task.id}/backup`)
        expect(downloaded.status).toBe(200)
        expect(await downloaded.text()).toBe(original)
        expect(JSON.parse(original).bookmarks[0].id).toBe(old.id)
        expect(env!.store.findByCanonical(source().url)).toBeUndefined()
    })

    it.each(['temporary', 'directory', 'symlink'] as const)('中断恢复忽略 %s，不伪装成可下载完整备份', async kind => {
        const service = setup()
        seed()
        const task = upload(service)
        env!.store.prepareBrowserReimportCommit(task.id)
        mkdirSync(ownerDir(), { recursive: true })
        const final = path.join(ownerDir(), `pre-reimport-${task.id}.json`)
        if (kind === 'temporary') nativeFs.writeFileSync(path.join(ownerDir(), `${task.id}.tmp`), '{"partial":', { flag: 'wx' })
        else if (kind === 'directory') mkdirSync(final)
        else {
            const foreign = path.join(env!.dataDir, 'foreign-backup.json')
            nativeFs.writeFileSync(foreign, '{"not_owned":true}', { flag: 'wx' })
            symlinkSync(foreign, final)
        }
        recoverBrowserReimportsAtStartup(env!.store, env!.registry, env!.dataDir)
        expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'failed', error: { code: 'interrupted' }, backup: null })
        const restarted = new BrowserReimportService(env!.store, env!.registry, env!.dataDir)
        expect(() => restarted.backup(task.id)).toThrowError(expect.objectContaining({ code: 'backup_not_ready' }))
        expect((await env!.app.request(`/api/v1/bookmarks/reimport/tasks/${task.id}/backup`)).status).toBe(404)
    })

    it('只能关联当前 owner 的遗留 committing：别人的同名文件或 uploading 的文件都不改回执', () => {
        const service = setup()
        seed()
        const task = upload(service)
        mkdirSync(ownerDir(), { recursive: true })
        nativeFs.writeFileSync(path.join(ownerDir(), `pre-reimport-${task.id}.json`), '{"complete":true}', { flag: 'wx' })
        new BrowserReimportService(env!.store, env!.registry, env!.dataDir).recover()
        expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'uploading', backup: null })
        env!.store.cancelBrowserReimport(task.id)
        const interrupted = upload(service)
        env!.store.prepareBrowserReimportCommit(interrupted.id)
        const otherOwner = env!.registry.createUser('d151-backup-owner-other', 'synthetic-unused-password-hash')
        mkdirSync(ownerDir(otherOwner.id), { recursive: true })
        nativeFs.writeFileSync(path.join(ownerDir(otherOwner.id), `pre-reimport-${interrupted.id}.json`), '{"foreign":true}', { flag: 'wx' })
        recoverBrowserReimportsAtStartup(env!.store, env!.registry, env!.dataDir)
        expect(env!.store.getBrowserReimport(interrupted.id)).toMatchObject({ state: 'failed', backup: null })
        expect(env!.store.getBrowserReimport(task.id)).toMatchObject({ state: 'cancelled', backup: null })
    })
})
