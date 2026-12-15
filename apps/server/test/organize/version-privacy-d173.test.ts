/**
 * D173 返工：私密撤销门禁 / 删除后泄露 / 数量泄露 / N+1 / 逆向语义。
 * 先红后绿；断言真实库状态与完整响应 JSON。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

function seedBase(store: TestEnv['store']) {
    const inbox = store.createFolder('📥 收纳盒', null, 'user', true)
    const dest = store.createFolder('开发工具', null)
    return { inbox, dest }
}

describe('D173 返工 · 隐私与撤销', () => {
    it('P0：隐藏动作存在时默认禁止整批撤销，且无库副作用', async () => {
        env = makeEnv(null)
        const { inbox, dest } = seedBase(env.store)
        const pub = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.d173/pub',
            urlCanonical: 'https://ex.d173/pub',
            title: '公开书签',
        })
        const secret = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.d173/sec',
            urlCanonical: 'https://ex.d173/sec',
            title: '私密日记',
            isPrivate: true,
        })
        env.store.moveBookmark(pub.id, dest.id)
        env.store.moveBookmark(secret.id, dest.id)
        const versionId = env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: pub.id,
                fromFolderId: inbox.id,
                toFolderId: dest.id,
                revisionAfter: env.store.getBookmark(pub.id)!.content_revision,
            },
            {
                type: 'move',
                bookmarkId: secret.id,
                fromFolderId: inbox.id,
                toFolderId: dest.id,
                revisionAfter: env.store.getBookmark(secret.id)!.content_revision,
            },
        ], { label: '批量移动 2 条' })

        const detail = (await (await env.app.request(`/api/v1/organize/versions/${versionId}`)).json()) as {
            visibleTotal: number
            canRevert: boolean
            actionCount?: number
            headline: string
            label: string | null
            revertBlockedReason?: string | null
        }
        expect(detail.visibleTotal).toBe(1)
        expect(detail.canRevert).toBe(false)
        expect(detail.revertBlockedReason).toBe('private_scope_required')
        // 不得泄露原始总数
        expect(detail.actionCount).toBe(1)
        expect(detail.label).toBe('批量移动 1 条')
        expect(detail.headline).not.toMatch(/2/)
        expect(JSON.stringify(detail)).not.toContain('私密日记')

        const beforeSecret = env.store.getBookmark(secret.id)!
        expect(beforeSecret.is_private).toBe(1)
        expect(beforeSecret.folder_id).toBe(dest.id)
        const beforePub = env.store.getBookmark(pub.id)!

        const denied = await env.app.request(`/api/v1/organize/rollback/${versionId}`, { method: 'POST' })
        expect(denied.status).toBe(403)
        const body = (await denied.json()) as { error: string; hint?: string }
        expect(body.error).toBe('private_scope_required')
        expect(body.hint).toMatch(/私密|显示/)

        // 无副作用：私密位、目录、版本 reverted、学习信号均不变
        expect(env.store.getBookmark(secret.id)).toMatchObject({
            id: secret.id,
            is_private: 1,
            folder_id: dest.id,
            content_revision: beforeSecret.content_revision,
        })
        expect(env.store.getBookmark(pub.id)).toMatchObject({
            id: pub.id,
            folder_id: dest.id,
            content_revision: beforePub.content_revision,
        })
        expect(env.store.getVersion(versionId)!.reverted).toBe(0)

        // 开启私密后可撤销，真实库回落
        const ok = await env.app.request(`/api/v1/organize/rollback/${versionId}`, {
            method: 'POST',
            headers: { 'x-mf-private': '1' },
        })
        expect(ok.status).toBe(200)
        const rolled = (await ok.json()) as { reversed: number }
        expect(rolled.reversed).toBeGreaterThan(0)
        expect(env.store.getBookmark(secret.id)!.folder_id).toBe(inbox.id)
        expect(env.store.getBookmark(secret.id)!.is_private).toBe(1)
        expect(env.store.getBookmark(pub.id)!.folder_id).toBe(inbox.id)
        expect(env.store.getVersion(versionId)!.reverted).toBe(1)
    })

    it('P0：改为私密再删除后，默认详情不得泄露快照标题与路径', async () => {
        env = makeEnv(null)
        const { inbox, dest } = seedBase(env.store)
        const bm = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.d173/leak',
            urlCanonical: 'https://ex.d173/leak',
            title: '敏感标题应消失',
        })
        env.store.moveBookmark(bm.id, dest.id)
        const versionId = env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: bm.id,
                fromFolderId: inbox.id,
                toFolderId: dest.id,
                revisionAfter: env.store.getBookmark(bm.id)!.content_revision,
            },
        ])
        // 后改为私密再删除
        env.store.updateBookmark(bm.id, { is_private: 1 })
        env.store.deleteBookmark(bm.id)
        expect(env.store.getBookmark(bm.id)).toBeUndefined()

        const list = (await (await env.app.request('/api/v1/organize/versions?limit=5')).json()) as {
            versions: Array<Record<string, unknown>>
        }
        const row = list.versions.find(v => v.id === versionId)!
        expect(JSON.stringify(row)).not.toContain('敏感标题应消失')
        expect(row.visibleActionCount).toBe(0)
        expect(row.sample).toBeNull()
        expect(row.canRevert).toBe(false)

        const detail = (await (await env.app.request(`/api/v1/organize/versions/${versionId}`)).json()) as Record<
            string,
            unknown
        >
        expect(JSON.stringify(detail)).not.toContain('敏感标题应消失')
        expect(JSON.stringify(detail)).not.toContain('开发工具')
        expect(detail.visibleTotal).toBe(0)
        expect(detail.canRevert).toBe(false)

        // includePrivate 时可看到不可用占位，仍不暴露？产品：开启私密后可看——删除对象标 unavailable
        const shown = (await (
            await env.app.request(`/api/v1/organize/versions/${versionId}`, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as {
            visibleTotal: number
            actions: Array<{ unavailable: boolean; title: string | null }>
        }
        expect(shown.visibleTotal).toBe(1)
        expect(shown.actions[0]?.unavailable).toBe(true)
        // 删除后即使 includePrivate，标题也不应来自快照冒充仍存在——标不可用且清空标题
        expect(shown.actions[0]?.title).toBeNull()
    })

    it('P1：完整响应不得含原始动作总数；index 为可见序号', async () => {
        env = makeEnv(null)
        const { inbox, dest } = seedBase(env.store)
        const ids: string[] = []
        for (let i = 0; i < 3; i++) {
            const bm = env.store.createBookmark({
                folderId: inbox.id,
                urlRaw: `https://ex.d173/n${i}`,
                urlCanonical: `https://ex.d173/n${i}`,
                title: i === 1 ? '私密中间项' : `公开 ${i}`,
                isPrivate: i === 1,
            })
            env.store.moveBookmark(bm.id, dest.id)
            ids.push(bm.id)
        }
        const versionId = env.store.saveVersion(
            null,
            ids.map(id => ({
                type: 'move',
                bookmarkId: id,
                fromFolderId: inbox.id,
                toFolderId: dest.id,
                revisionAfter: 2,
            })),
            { label: '批量移动 3 条' },
        )

        const detail = (await (await env.app.request(`/api/v1/organize/versions/${versionId}`)).json()) as Record<
            string,
            unknown
        >
        // 完整 JSON 断言：无原始 3、无私密标题
        const raw = JSON.stringify(detail)
        expect(raw).not.toContain('私密中间项')
        expect(raw).not.toMatch(/批量移动 3/)
        expect(detail).toMatchObject({
            visibleTotal: 2,
            actionCount: 2,
            label: '批量移动 2 条',
            canRevert: false,
        })
        const actions = detail.actions as Array<{ index: number; title: string | null }>
        expect(actions.map(a => a.index)).toEqual([0, 1])
        expect(actions.map(a => a.title)).toEqual(['公开 0', '公开 2'])
    })

    it('P1：restoreBookmark / 取消私密 展示方向正确', async () => {
        env = makeEnv(null)
        const { inbox, dest } = seedBase(env.store)
        const bm = env.store.createBookmark({
            folderId: dest.id,
            urlRaw: 'https://ex.d173/mat',
            urlCanonical: 'https://ex.d173/mat',
            title: '长文',
        })
        // 模拟 undo 版本动作：restoreBookmark（转资料的逆）
        const versionId = env.store.saveVersion(
            null,
            [
                {
                    type: 'restoreBookmark',
                    bookmarkId: bm.id,
                    revisionAfter: 1,
                    materializedGeneration: 1,
                },
                {
                    type: 'markPrivate',
                    bookmarkId: bm.id,
                    fromPrivate: 1,
                    fromFolderId: dest.id,
                    toFolderId: null,
                    revisionAfter: 2,
                },
            ],
            { kind: 'undo' },
        )
        const detail = (await (
            await env.app.request(`/api/v1/organize/versions/${versionId}`, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as {
            actions: Array<{ type: string; op: string; fromLabel: string | null; toLabel: string | null }>
        }
        const restore = detail.actions.find(a => a.type === 'restoreBookmark')!
        expect(restore.op).toMatch(/恢复/)
        expect(restore.fromLabel).toContain('资料')
        expect(restore.toLabel).toContain('开发工具')
        expect(restore.fromLabel).not.toBe(restore.toLabel)

        const unpriv = detail.actions.find(a => a.type === 'markPrivate')!
        expect(unpriv.op).toMatch(/取消私密|恢复公开/)
        expect(unpriv.op).not.toBe('标记私密')
    })

    it('P1：投影 120/1000/5000 条动作时 getBookmark=0，查询次数与耗时可观测', async () => {
        env = makeEnv(null)
        const { inbox, dest } = seedBase(env.store)
        const { projectVersionDetail } = await import('../../src/services/organize/version-view')

        async function bench(n: number) {
            const actions = []
            for (let i = 0; i < n; i++) {
                const bm = env.store.createBookmark({
                    folderId: inbox.id,
                    urlRaw: `https://ex.d173/bulk/${n}/${i}`,
                    urlCanonical: `https://ex.d173/bulk/${n}/${i}`,
                    title: `批量 ${n}-${i}`,
                })
                env.store.moveBookmark(bm.id, dest.id)
                actions.push({
                    type: 'move',
                    bookmarkId: bm.id,
                    fromFolderId: inbox.id,
                    toFolderId: dest.id,
                    revisionAfter: 2,
                })
            }
            const versionId = env.store.saveVersion(null, actions)
            const version = env.store.getVersion(versionId)!
            const spyGet = vi.spyOn(env.store, 'getBookmark')
            const spyBatch = vi.spyOn(env.store, 'getBookmarksByIds')
            const spyFolders = vi.spyOn(env.store, 'listFolders')
            const t0 = performance.now()
            const detail = projectVersionDetail(env.store, version, {
                includePrivate: false,
                limit: 10,
                offset: 0,
            })
            const ms = performance.now() - t0
            expect(detail.visibleTotal).toBe(n)
            expect(detail.actions).toHaveLength(10)
            expect(spyGet).toHaveBeenCalledTimes(0)
            // 批量：书签 1 次（或分块 ceil(n/400)）+ 目录 1 次
            const expectedChunks = Math.ceil(n / 400)
            expect(spyBatch).toHaveBeenCalledTimes(1)
            expect(spyFolders).toHaveBeenCalledTimes(1)
            const batchArgs = spyBatch.mock.calls[0]![0] as string[]
            expect(batchArgs.length).toBe(n)
            spyGet.mockRestore()
            spyBatch.mockRestore()
            spyFolders.mockRestore()
            console.log(
                `[d173-bench] ${n} actions → queries: getBookmarksByIds×1 (chunk≤${expectedChunks}), listFolders×1, getBookmark×0; ${ms.toFixed(1)}ms`,
            )
            return ms
        }

        const ms120 = await bench(120)
        expect(ms120).toBeLessThan(500)
        const ms1000 = await bench(1000)
        expect(ms1000).toBeLessThan(2000)
        const ms5000 = await bench(5000)
        expect(ms5000).toBeLessThan(8000)
    })
})

describe('D174 撤销范围与动作方向', () => {
    it.each([true, false])('中断后按原请求恢复，单批=%s', async single => {
        env = makeEnv(null)
        const { store, organizeTasks } = env
        const root = store.createFolder('分批', null)
        const sub = store.createFolder('开发', root.id)
        const insert = (i: number, folderId: string) => {
            const url = 'https://github.com/acme/part-' + i
            return store.createBookmark({ folderId, title: '批量' + i, urlRaw: url, urlCanonical: url }).id
        }
        insert(100, sub.id)
        const ids = Array.from({length: 35}, (_, i) => insert(i, root.id))
        const { task } = organizeTasks.create({ folderId: root.id }, 'restart')
        await organizeTasks.idle()
        const versions = store.taskVersions(task.id)
        expect(versions).toHaveLength(2)
        const first = store.getVersion(versions[0]!.id)!.actions as Array<{bookmarkId:string}>
        expect(first).toHaveLength(30)
        // 在持久化后、worker 启动前中断。恢复入口不能依赖原请求的闭包。
        const pause = vi.spyOn(organizeTasks as unknown as {kickUndo: () => void}, 'kickUndo').mockImplementation(() => {})
        organizeTasks.requestUndo(task.id, single ? versions[0]!.id : undefined)
        pause.mockRestore()
        expect(() => organizeTasks.requestUndo(task.id, single ? undefined : versions[0]!.id)).toThrow(/已有撤销/)
        expect(store.getOrganizeTask(task.id)?.undo_status).toBe('pending')
        organizeTasks.resumeInterrupted()
        organizeTasks.resumeInterrupted()
        await organizeTasks.idle()
        const restored = ids.filter(id => store.getBookmark(id)?.folder_id === root.id)
        expect(new Set(restored)).toEqual(new Set(single ? first.map(a => a.bookmarkId) : ids))
        expect(store.getVersion(versions[1]!.id)?.reverted).toBe(single ? 0 : 1)
        expect(store.getOrganizeTask(task.id)?.undo_status).toBe(single ? 'partial' : 'completed')
    })

    it('恢复时私密范围发生变化，保留整批并等待重新核对', async () => {
        env = makeEnv(null)
        const {store, organizeTasks} = env
        const root = store.createFolder('分批', null)
        const dest = store.createFolder('开发', root.id)
        const url = 'https://example.test/keep'
        const bm = store.createBookmark({folderId:root.id, title:'保留', urlRaw:url, urlCanonical:url})
        const { task } = organizeTasks.create({folderId: root.id}, 'resume-private')
        await organizeTasks.idle()
        store.moveBookmark(bm.id, dest.id)
        const id = store.saveVersion(null, [{
            type: 'move', bookmarkId: bm.id, fromFolderId: root.id, toFolderId: dest.id,
            revisionAfter: store.getBookmark(bm.id)?.content_revision,
        }], { taskId: task.id, taskBatch: 1 })
        const pause = vi.spyOn(organizeTasks as unknown as {kickUndo: () => void}, 'kickUndo').mockImplementation(() => {})
        organizeTasks.requestUndo(task.id, id)
        pause.mockRestore()
        store.updateBookmark(bm.id, {is_private:1})
        organizeTasks.resumeInterrupted()
        await organizeTasks.idle()
        expect(store.getOrganizeTask(task.id)?.undo_status).toBe('failed')
        expect(store.getVersion(id)?.reverted).toBe(0)
        expect(store.getBookmark(bm.id)?.folder_id).toBe(dest.id)
    })

    it('连续撤销后使用当时的实际私密方向', async () => {
        env = makeEnv(null)
        const { store, organize, app } = env
        const { dest } = seedBase(store)
        const url = 'https://example.test/private'
        const bm = store.createBookmark({folderId: dest.id, urlRaw: url, urlCanonical: url, title:'测试', isPrivate:true})
        let id = store.saveVersion(null, [{type:'markPrivate', bookmarkId:bm.id, fromPrivate:0, fromFolderId:dest.id}])
        for (const [flag, op] of [[0,'取消私密'], [1,'标记私密'], [0,'取消私密']] as const) {
            id = organize.rollback(id).undoVersionId
            expect(store.getBookmark(bm.id)?.is_private).toBe(flag)
            const detail = await (await app.request('/api/v1/organize/versions/'+id, { headers:{'X-MF-Private':'1'} })).json() as {headline:string;actions:{op:string}[]}
            expect(detail.actions[0]?.op).toBe(op)
            expect(detail.headline).toContain(op)
        }
    })
})
