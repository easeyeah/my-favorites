/**
 * D148：全量重导「清空库」端点。锁三件事：
 *  ① 清空范围精确（书签/非系统目录/资料/候选/盒状态/身份映射全清，系统收纳盒保留，绝不留下半套）；
 *  ② 删除类安全网——无 confirm 拒绝、执行前服务端备份落盘；
 *  ③ runAsSyncDevice 防回环：发起设备的 pullChanges 看不到这批删除（浏览器书签绝不被动），
 *     其他设备视角仍可见（库是它们的真源）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

const DEV = 'device-reset-0001'

async function seed() {
    env = makeEnv()
    const s = env.store
    s.createFolder('📥 收纳盒', null, 'user', true) // 系统投递盒：reset 必须幸存
    const a = s.createFolder('A AI', null, 'ai_created')
    const b = s.createFolder('B 开发', null, 'user')
    const x1 = s.createBookmark({ folderId: a.id, urlRaw: 'https://r.test/1', urlCanonical: 'https://r.test/1', title: 'r1', urlKeyVersion: 1 })
    const x2 = s.createBookmark({ folderId: b.id, urlRaw: 'https://r.test/2', urlCanonical: 'https://r.test/2', title: 'r2', urlKeyVersion: 1 })
    s.updateBookmark(x2.id, { is_private: 1 })
    s.upsertMaterial({ bookmarkId: x2.id, type: 'video', signals: [] })
    s.upsertInboxState(x1.id, 'placed', null, 'manual', 0)
    s.upsertIdentity({ deviceId: DEV, browserBookmarkId: 'br-1', appBookmarkId: x1.id })
    s.enqueueBrowserOpIdempotent({ deviceId: DEV, op: 'move', browserBookmarkId: 'br-1', payload: { folderName: 'x' } })
    return { a, b, x1, x2 }
}

function postReset(body: unknown) {
    return env.app.request('/api/v1/bookmarks/reset-library', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
}

describe('POST /bookmarks/reset-library（D148）', () => {
    it('未显式 confirm 一律 400，库分毫不动', async () => {
        await seed()
        const res = await postReset({ deviceId: DEV })
        expect(res.status).toBe(400)
        expect(env.store.listBookmarks({ limit: 'all' })).toHaveLength(2)
    })

    it('confirm 后全清 + 系统盒保留 + 备份落盘；发起设备 pull 看不到删除（浏览器安全），他机可见', async () => {
        const { a } = await seed()
        const res = await postReset({ deviceId: DEV, confirm: true })
        expect(res.status).toBe(200)
        const body = (await res.json()) as {
            bookmarks: number
            folders: number
            materials: number
            identities: number
            backup: string
        }
        expect(body).toMatchObject({ bookmarks: 2, materials: 1, identities: 1 })
        expect(body.folders).toBeGreaterThanOrEqual(2) // A AI + B 开发（系统收纳盒不在删除数）
        expect(env.store.listBookmarks({ limit: 'all' })).toHaveLength(0)
        expect(env.store.findByCanonical('https://r.test/1')).toBeUndefined()
        expect(env.store.getFolder(a.id)).toBeUndefined()
        expect(env.store.inboxFolder()).toBeTruthy() // 系统目录幸存
        expect(env.store.pendingBrowserOps(DEV)).toHaveLength(0) // 残留镜像操作已取消
        expect(existsSync(path.join(env.dataDir, 'backups', body.backup))).toBe(true) // 备份先于删除落盘

        // 防回环核心断言：发起设备拉不到这批删除——浏览器收藏夹不会被动
        const own = env.store.pullChanges(0, DEV, 500)
        expect(own.items.filter(i => i.entity === 'bookmark' && i.op === 'delete')).toHaveLength(0)
        expect(own.items.filter(i => i.entity === 'folder' && i.op === 'delete')).toHaveLength(0)
        // 其他设备视角：删除可见（库是其真源）
        const other = env.store.pullChanges(0, 'device-other-9999', 500)
        expect(other.items.some(i => i.entity === 'bookmark' && i.op === 'delete')).toBe(true)
    })

    it('D150：服务器备份目录不可用时拒绝清空，书签/目录/资料/镜像队列不变', async () => {
        await seed()
        const bookmarks = env.store.listBookmarks({ limit: 'all' })
        const folders = env.store.listFolders()
        const materials = env.store.listMaterials({ includePrivate: true })
        expect(materials).toHaveLength(1)
        const pending = env.store.pendingBrowserOps(DEV)
        // 夹具迁移已建 backups；先保留到另一目录，再占用原路径触发真实文件系统失败。
        const backupDir = path.join(env.dataDir, 'backups')
        renameSync(backupDir, path.join(env.dataDir, 'migration-backups'))
        writeFileSync(backupDir, 'not a directory', { flag: 'wx' })
        const res = await postReset({ deviceId: DEV, confirm: true })
        expect(res.status).toBe(500)
        expect(await res.json()).toMatchObject({ error: 'backup_failed', hint: expect.any(String) })
        expect(env.store.listBookmarks({ limit: 'all' })).toEqual(bookmarks)
        expect(env.store.listFolders()).toEqual(folders)
        expect(env.store.listMaterials({ includePrivate: true })).toEqual(materials)
        expect(env.store.pendingBrowserOps(DEV)).toEqual(pending)
    })

    it('D150：显式导出仍返回 JSON 附件，不受重导取消自动下载影响', async () => {
        await seed()
        const res = await env.app.request('/api/v1/export/user')
        expect(res.status).toBe(200)
        expect(res.headers.get('content-disposition')).toContain('attachment;')
        expect(await res.json()).toMatchObject({ bookmarks: expect.arrayContaining([expect.objectContaining({ title: 'r1' })]) })
        expect(env.store.listBookmarks({ limit: 'all' })).toHaveLength(2)
    })

    it('双向同步开着时 reset 一律 409，退役 realign 返回 410', async () => {
        await seed()
        env.store.setDeviceSyncEnabled(DEV, true)
        const res = await postReset({ deviceId: DEV, confirm: true })
        expect(res.status).toBe(409)
        expect(((await res.json()) as { error: string }).error).toBe('sync_enabled')
        expect(env.store.listBookmarks({ limit: 'all' }).length).toBeGreaterThan(0) // 库未被清
        const re = await env.app.request('/api/v1/bookmarks/realign', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items: [{ url: 'https://r.test/1', folderPath: ['X'] }], deviceId: DEV }),
        })
        expect(re.status).toBe(410)
        expect(await re.json()).toMatchObject({ error: 'realign_retired' })
    })

    it('性能回归锁：数百书签 × 百级设备身份下 reset 有界完成（不得逐条走带镜像删除）', async () => {
        env = makeEnv()
        const s = env.store
        s.createFolder('📥 收纳盒', null, 'user', true)
        const top = s.createFolder('A AI', null, 'ai_created')
        // 复现真实形态：每条书签挂 ~80 个设备身份映射（历史多次安装残留 → 本例 300×80=2.4 万）
        for (let i = 0; i < 300; i++) {
            const url = `https://perf.test/${i}`
            const bm = s.createBookmark({ folderId: top.id, urlRaw: url, urlCanonical: url, title: `p${i}`, urlKeyVersion: 1 })
            for (let d = 0; d < 80; d++) s.upsertIdentity({ deviceId: `perf-dev-${d}`, browserBookmarkId: `b-${d}-${i}`, appBookmarkId: bm.id })
        }
        const t0 = Date.now()
        const res = await postReset({ deviceId: 'perf-dev-0', confirm: true })
        const ms = Date.now() - t0
        expect(res.status).toBe(200)
        const body = (await res.json()) as { bookmarks: number; identities: number }
        expect(body.bookmarks).toBe(300)
        expect(body.identities).toBe(300 * 80)
        expect(s.listBookmarks({ limit: 'all' })).toHaveLength(0)
        // 旧实现逐条 deleteBookmark 会遍历 2.4 万身份并每条重新 prepare SQL → 秒级到卡死；
        // 批量删除后应远小于该上限（放宽到 5s 防机器抖动；若有人写回逐条镜像循环会显著超时）
        expect(ms).toBeLessThan(5000)
    }, 30000)

    it('清空后重导链路可整库重建（URL 查重不再挡旧数据）', async () => {
        await seed()
        await postReset({ deviceId: DEV, confirm: true })
        const ing = await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'Idempotency-Key': 'reset-then-ingest-1' },
            body: JSON.stringify({
                idempotencyKey: 'reset-then-ingest-1',
                deviceId: DEV,
                items: [
                    { url: 'https://r.test/1', title: 'r1', folderPath: ['01 前端'], browserId: 'br-1' },
                    { url: 'https://r.test/2', title: 'r2', folderPath: ['02 后端'] },
                ],
            }),
        })
        expect(ing.status).toBe(200)
        const r = (await ing.json()) as { imported: number; skipped_duplicate: number }
        expect(r).toMatchObject({ imported: 2, skipped_duplicate: 0 }) // 旧行已清，不再误判重复
        const fe = env.store.listFolders().find(f => f.name === '01 前端')!
        expect(env.store.findByCanonical('https://r.test/1')!.folder_id).toBe(fe.id)
    })
})
