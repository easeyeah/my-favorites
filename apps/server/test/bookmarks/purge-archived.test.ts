/**
 * D108 追加：清空已归档（POST /bookmarks/purge-archived）
 * - 只删 status='archived' 的书签；正常/失效/疑似不受影响
 * - 走 deleteBookmark 内核：有浏览器身份映射的入队 remove 镜像、变更日志逐条记录
 * - 快照行随书签移除（计数返回）；响应带 deleted / freedSnapshots
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
beforeEach(() => {
    env = makeEnv()
})

/** 管理台弹窗确认后的请求形态：请求体必须带 confirm: true（缺省即裸调用，服务端拒绝） */
const purge = (confirmed = true) =>
    env.app.request('/api/v1/bookmarks/purge-archived', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(confirmed ? { confirm: true } : {}),
    })

describe('POST /bookmarks/purge-archived（清空已归档）', () => {
    it('只删归档书签：正常/失效/疑似全部保留；响应计数正确；快照行随删', async () => {
        const keep1 = env.store.createBookmark({
            folderId: env.store.ensurePath(['开发']).id,
            urlRaw: 'https://keep.example/a',
            urlCanonical: 'https://keep.example/a',
            title: '保留-正常',
        })
        const keep2 = env.store.createBookmark({
            folderId: keep1.folder_id,
            urlRaw: 'https://dead.example/b',
            urlCanonical: 'https://dead.example/b',
            title: '保留-失效',
        })
        env.store.updateBookmark(keep2.id, { status: 'dead' })
        const gone1 = env.store.createBookmark({
            folderId: keep1.folder_id,
            urlRaw: 'https://old.example/c',
            urlCanonical: 'https://old.example/c',
            title: '归档-1',
        })
        const gone2 = env.store.createBookmark({
            folderId: keep1.folder_id,
            urlRaw: 'https://old2.example/d',
            urlCanonical: 'https://old2.example/d',
            title: '归档-2',
        })
        env.store.updateBookmark(gone1.id, { status: 'archived' })
        env.store.updateBookmark(gone2.id, { status: 'archived' })
        env.store.db
            .prepare(
                "INSERT INTO snapshot (id, bookmark_id, format, path, size, created_at) VALUES ('snap-1', ?, 'mhtml', '/x', 10, '2026-01-01')",
            )
            .run(gone1.id)

        const res = await purge()
        expect(res.status).toBe(200)
        const body = (await res.json()) as { deleted: number; freedSnapshots: number }
        expect(body.deleted).toBe(2)
        expect(body.freedSnapshots).toBe(1)

        expect(env.store.getBookmark(gone1.id)).toBeUndefined()
        expect(env.store.getBookmark(gone2.id)).toBeUndefined()
        expect(env.store.getBookmark(keep1.id)).toBeDefined()
        expect(env.store.getBookmark(keep2.id)).toBeDefined()
        expect((env.store.db.prepare('SELECT COUNT(*) AS c FROM snapshot').get() as { c: number }).c).toBe(0)
        // 变更日志逐条 delete（同步与浏览器镜像的真相源）
        const dels = env.store.db
            .prepare("SELECT entity_id FROM changes WHERE op = 'delete' AND entity = 'bookmark'")
            .all() as Array<{ entity_id: string }>
        expect(new Set(dels.map(d => d.entity_id))).toEqual(new Set([gone1.id, gone2.id]))
    })

    it('有浏览器身份映射的归档书签：清空时入队 remove 镜像（尊重设备同步开关）', async () => {
        const bm = env.store.createBookmark({
            folderId: env.store.ensurePath(['开发']).id,
            urlRaw: 'https://sync.example/a',
            urlCanonical: 'https://sync.example/a',
            title: '同步书签',
        })
        env.store.updateBookmark(bm.id, { status: 'archived' })
        env.store.ensureDevice('dev-1')
        env.store.upsertIdentity({ deviceId: 'dev-1', browserBookmarkId: 'browser-1', appBookmarkId: bm.id })
        env.store.ensureDevice('dev-2')
        env.store.upsertIdentity({ deviceId: 'dev-2', browserBookmarkId: 'browser-2', appBookmarkId: bm.id })
        env.store.setDeviceSyncEnabled('dev-2', true) // 已同步设备停发镜像（由引擎收敛）

        const res = await purge()
        expect(res.status).toBe(200)
        expect(((await res.json()) as { deleted: number }).deleted).toBe(1)
        const ops = env.store.pendingBrowserOps('dev-1')
        expect(ops.filter(o => o.op === 'remove')).toHaveLength(1)
        expect(env.store.pendingBrowserOps('dev-2').filter(o => o.op === 'remove')).toHaveLength(0)
    })

    it('无归档书签时幂等：deleted=0', async () => {
        const res = await purge()
        expect(res.status).toBe(200)
        expect(((await res.json()) as { deleted: number }).deleted).toBe(0)
    })

    it('未显式确认（请求体不带 confirm: true）→ 400 confirm_required，一条都不删', async () => {
        // D108 事故：一次被当作「端点存在性验证」的裸调用清空了 63 条归档——不可恢复的批量删除必须显式确认
        const gone = env.store.createBookmark({
            folderId: env.store.ensurePath(['开发']).id,
            urlRaw: 'https://guard.example/a',
            urlCanonical: 'https://guard.example/a',
            title: '归档-受保护',
        })
        env.store.updateBookmark(gone.id, { status: 'archived' })
        const res = await purge(false)
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string; hint: string }
        expect(body.error).toBe('confirm_required')
        expect(body.hint).toContain('confirm: true')
        expect(env.store.getBookmark(gone.id)).toBeDefined()
    })
})
