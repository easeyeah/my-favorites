/**
 * D173：整理版本透明化——详情分页 / 私密闸 / 旧记录兼容 / 摘要与详情一致 / 撤销不覆盖手改。
 * 先写能暴露缺口的断言：旧实现无 GET /organize/versions/:id、列表无私密过滤与 sample。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

function seedFolders(store: TestEnv['store']) {
    const inbox = store.createFolder('📥 收纳盒', null, 'user', true)
    const front = store.createFolder('开发工具', null)
    const sub = store.createFolder('前端', front.id)
    return { inbox, front, sub }
}

describe('D173 整理版本详情与摘要', () => {
    it('写入快照：saveVersion 补 display；详情可分页且含路径与依据', async () => {
        env = makeEnv(null)
        const { inbox, front, sub } = seedFolders(env.store)
        const actions = []
        for (let i = 0; i < 12; i++) {
            const bm = env.store.createBookmark({
                folderId: inbox.id,
                urlRaw: `https://ex.test/p${i}`,
                urlCanonical: `https://ex.test/p${i}`,
                title: i === 0 ? 'React 官方文档' : `书签 ${i}`,
            })
            env.store.moveBookmark(bm.id, sub.id)
            actions.push({
                type: 'move',
                bookmarkId: bm.id,
                fromFolderId: inbox.id,
                toFolderId: sub.id,
                revisionAfter: env.store.getBookmark(bm.id)?.content_revision ?? 1,
                meta: 'inbox_llm',
            })
        }
        const versionId = env.store.saveVersion(null, actions)
        const stored = env.store.getVersion(versionId)!
        const first = stored.actions[0] as { display?: { title?: string; fromPath?: string[]; toPath?: string[]; reason?: string } }
        expect(first.display?.title).toBe('React 官方文档')
        expect(first.display?.fromPath).toEqual(['📥 收纳盒'])
        expect(first.display?.toPath).toEqual(['开发工具', '前端'])
        expect(first.display?.reason).toMatch(/内容|归类/)

        const page1 = (await (
            await env.app.request('/api/v1/organize/versions/' + versionId + '?limit=10&offset=0')
        ).json()) as {
            visibleTotal: number
            headline: string
            actions: Array<{ title: string | null; fromLabel: string | null; toLabel: string | null; reason: string | null }>
            undoHint: string
        }
        expect(page1.visibleTotal).toBe(12)
        expect(page1.actions).toHaveLength(10)
        expect(page1.actions[0]?.title).toBe('React 官方文档')
        expect(page1.actions[0]?.fromLabel).toContain('收纳盒')
        expect(page1.actions[0]?.toLabel).toBe('开发工具 / 前端')
        expect(page1.actions[0]?.reason).toBeTruthy()
        expect(page1.undoHint).toContain('保留你之后的手动修改')
        expect(page1.headline).toMatch(/开发工具|前端|重分类|12/)

        const page2 = (await (
            await env.app.request('/api/v1/organize/versions/' + versionId + '?limit=10&offset=10')
        ).json()) as { actions: unknown[]; visibleTotal: number }
        expect(page2.visibleTotal).toBe(12)
        expect(page2.actions).toHaveLength(2)

        // 改名目录后历史路径仍来自快照，不冒充当前名
        env.store.renameFolder(front.id, '已改名工具')
        const afterRename = (await (
            await env.app.request('/api/v1/organize/versions/' + versionId + '?limit=1&offset=0')
        ).json()) as { actions: Array<{ toLabel: string | null; pathSource: string }> }
        expect(afterRename.actions[0]?.toLabel).toBe('开发工具 / 前端')
        expect(afterRename.actions[0]?.pathSource).toBe('recorded')
    })

    it('列表摘要与详情一致；首页 sample 不逐条请求', async () => {
        env = makeEnv(null)
        const { inbox, sub } = seedFolders(env.store)
        const bm = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/react',
            urlCanonical: 'https://ex.test/react',
            title: 'React 官方文档',
        })
        env.store.moveBookmark(bm.id, sub.id)
        const versionId = env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: bm.id,
                fromFolderId: inbox.id,
                toFolderId: sub.id,
                revisionAfter: 2,
                meta: 'inbox_rule',
            },
        ])

        const list = (await (await env.app.request('/api/v1/organize/versions?limit=10')).json()) as {
            versions: Array<{
                id: string
                headline: string
                visibleActionCount: number
                sample: { title: string | null; fromLabel: string | null; toLabel: string | null; reason: string | null }
            }>
        }
        const row = list.versions.find(v => v.id === versionId)!
        expect(row.visibleActionCount).toBe(1)
        expect(row.sample.title).toBe('React 官方文档')
        expect(row.sample.toLabel).toBe('开发工具 / 前端')
        expect(row.sample.reason).toBeTruthy()
        // 列表不得下发 actions 原文
        expect((row as { actions?: unknown }).actions).toBeUndefined()

        const detail = (await (await env.app.request('/api/v1/organize/versions/' + versionId)).json()) as {
            headline: string
            visibleTotal: number
            actions: Array<{ title: string | null }>
        }
        expect(detail.headline).toBe(row.headline)
        expect(detail.visibleTotal).toBe(row.visibleActionCount)
        expect(detail.actions[0]?.title).toBe(row.sample.title)
    })

    it('私密默认隐藏标题/路径/理由与计数；带头后可见', async () => {
        env = makeEnv(null)
        const { inbox, sub } = seedFolders(env.store)
        const pub = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/public',
            urlCanonical: 'https://ex.test/public',
            title: '公开书签',
        })
        const secret = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/secret',
            urlCanonical: 'https://ex.test/secret',
            title: '私密日记',
            isPrivate: true,
        })
        env.store.moveBookmark(pub.id, sub.id)
        env.store.moveBookmark(secret.id, sub.id)
        const versionId = env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: pub.id,
                fromFolderId: inbox.id,
                toFolderId: sub.id,
                revisionAfter: 2,
                meta: 'inbox_rule',
            },
            {
                type: 'move',
                bookmarkId: secret.id,
                fromFolderId: inbox.id,
                toFolderId: sub.id,
                revisionAfter: 2,
                meta: 'inbox_llm',
            },
        ])

        const hidden = (await (await env.app.request('/api/v1/organize/versions/' + versionId)).json()) as {
            visibleTotal: number
            actionCount: number
            actions: Array<{ title: string | null; index: number }>
            headline: string
            canRevert: boolean
            revertBlockedReason: string | null
        }
        expect(hidden.visibleTotal).toBe(1)
        expect(hidden.actionCount).toBe(1)
        expect(hidden.actions).toHaveLength(1)
        expect(hidden.actions[0]?.title).toBe('公开书签')
        expect(hidden.actions[0]?.index).toBe(0)
        expect(hidden.canRevert).toBe(false)
        expect(hidden.revertBlockedReason).toBe('private_scope_required')
        expect(JSON.stringify(hidden)).not.toContain('私密日记')
        expect(hidden.headline).not.toMatch(/2/)

        const shown = (await (
            await env.app.request('/api/v1/organize/versions/' + versionId, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as { visibleTotal: number; actions: Array<{ title: string | null }> }
        expect(shown.visibleTotal).toBe(2)
        expect(shown.actions.map(a => a.title).sort()).toEqual(['公开书签', '私密日记'])
    })

    it('旧记录缺 display：缺理由标 reasonMissing；未知动作给安全摘要', async () => {
        env = makeEnv(null)
        const { inbox, sub } = seedFolders(env.store)
        const bm = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/old',
            urlCanonical: 'https://ex.test/old',
            title: '旧书签',
        })
        // 模拟迁移前写入的原始 JSON（绕过 enrich）
        const id = 'ver-legacy-d173'
        env.store.db
            .prepare(
                'INSERT INTO organize_version (id, session_id, actions, created_at, reverted, kind, reverts_version_id, label, task_id, task_batch) VALUES (?,?,?,?,0,?,?,?,?,?)',
            )
            .run(
                id,
                null,
                JSON.stringify([
                    {
                        type: 'move',
                        bookmarkId: bm.id,
                        fromFolderId: inbox.id,
                        toFolderId: sub.id,
                        revisionAfter: 1,
                    },
                    { type: 'weird_future_op', bookmarkId: bm.id },
                ]),
                new Date().toISOString(),
                'apply',
                null,
                null,
                null,
                null,
            )

        const detail = (await (await env.app.request('/api/v1/organize/versions/' + id)).json()) as {
            visibleTotal: number
            actions: Array<{
                title: string | null
                reason: string | null
                reasonMissing: boolean
                op: string
                pathSource: string
            }>
        }
        expect(detail.visibleTotal).toBe(2)
        expect(detail.actions[0]?.title).toBe('旧书签')
        expect(detail.actions[0]?.reasonMissing).toBe(true)
        expect(detail.actions[0]?.reason).toBeNull()
        expect(detail.actions[0]?.pathSource).toBe('current')
        expect(detail.actions[1]?.op).toBe('系统处理')
    })

    it('对象消失显示不可用；手工再移动后撤销不覆盖', async () => {
        env = makeEnv(null)
        const { inbox, front, sub } = seedFolders(env.store)
        const bm = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/hand',
            urlCanonical: 'https://ex.test/hand',
            title: '手改书签',
        })
        env.store.moveBookmark(bm.id, sub.id)
        const after = env.store.getBookmark(bm.id)!
        const versionId = env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: bm.id,
                fromFolderId: inbox.id,
                toFolderId: sub.id,
                revisionAfter: after.content_revision ?? 1,
            },
        ])
        // 用户事后手移到另一目录 → revision 变了
        env.store.moveBookmark(bm.id, front.id)
        const rollback = (await (
            await env.app.request('/api/v1/organize/rollback/' + versionId, { method: 'POST' })
        ).json()) as { reversed: number; skipped?: unknown[] }
        expect(rollback.reversed).toBe(0)
        expect(env.store.getBookmark(bm.id)?.folder_id).toBe(front.id)

        // 删除书签后详情标 unavailable
        const goneId = 'ver-gone'
        env.store.db
            .prepare(
                'INSERT INTO organize_version (id, session_id, actions, created_at, reverted, kind, reverts_version_id, label, task_id, task_batch) VALUES (?,?,?,?,0,?,?,?,?,?)',
            )
            .run(
                goneId,
                null,
                JSON.stringify([
                    {
                        type: 'move',
                        bookmarkId: 'does-not-exist',
                        fromFolderId: inbox.id,
                        toFolderId: sub.id,
                        revisionAfter: 1,
                    },
                ]),
                new Date().toISOString(),
                'apply',
                null,
                null,
                null,
                null,
            )
        // D173 返工：关联对象缺失 → 权限未知 → 默认保守隐藏；开启私密后标 unavailable 且不泄露快照标题
        const goneHidden = (await (await env.app.request('/api/v1/organize/versions/' + goneId)).json()) as {
            visibleTotal: number
            actions: unknown[]
            canRevert: boolean
        }
        expect(goneHidden.visibleTotal).toBe(0)
        expect(goneHidden.actions).toHaveLength(0)
        expect(goneHidden.canRevert).toBe(false)

        const gone = (await (
            await env.app.request('/api/v1/organize/versions/' + goneId, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as {
            actions: Array<{ unavailable: boolean; title: string | null }>
            canRevert: boolean
        }
        expect(gone.actions[0]?.unavailable).toBe(true)
        expect(gone.actions[0]?.title).toBeNull()
        expect(gone.canRevert).toBe(true)
    })

    it('覆盖 createFolder / merge / markPrivate / convertToMaterial 投影', async () => {
        env = makeEnv(null)
        const { inbox, front } = seedFolders(env.store)
        const a = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://dup.ex/a',
            urlCanonical: 'https://dup.ex/a',
            title: '重复页 A',
        })
        const b = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://dup.ex/b',
            urlCanonical: 'https://dup.ex/b',
            title: '重复页 B',
        })
        const priv = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://ex.test/p',
            urlCanonical: 'https://ex.test/p',
            title: '待标私密',
        })
        const mat = env.store.createBookmark({
            folderId: front.id,
            urlRaw: 'https://ex.test/article',
            urlCanonical: 'https://ex.test/article',
            title: '长文',
        })
        const newFolder = env.store.createFolder('新主题', front.id)
        const versionId = env.store.saveVersion(null, [
            {
                type: 'createFolder',
                folderId: newFolder.id,
                name: newFolder.name,
                createdParentId: front.id,
                createdRoot: 'bar',
            },
            {
                type: 'merge',
                keepId: a.id,
                archivedRows: [{ id: b.id, folder_id: inbox.id, archived_from: null }],
            },
            {
                type: 'markPrivate',
                bookmarkId: priv.id,
                fromPrivate: 0,
                fromFolderId: inbox.id,
                toFolderId: front.id,
                revisionAfter: 1,
            },
            {
                type: 'convertToMaterial',
                bookmarkId: mat.id,
                fromFolderId: front.id,
                revisionAfter: 1,
                reason: '正文足够长，适合沉淀',
                reasonSource: 'task',
            },
        ])

        const detail = (await (
            await env.app.request('/api/v1/organize/versions/' + versionId, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as {
            visibleTotal: number
            actions: Array<{ type: string; op: string; title: string | null; toLabel: string | null; reason: string | null }>
        }
        expect(detail.visibleTotal).toBe(4)
        const byType = Object.fromEntries(detail.actions.map(x => [x.type, x]))
        expect(byType.createFolder?.op).toBe('新建目录')
        expect(byType.createFolder?.title).toBe('新主题')
        expect(byType.merge?.op).toBe('合并重复')
        expect(byType.markPrivate?.op).toBe('标记私密')
        expect(byType.convertToMaterial?.toLabel).toContain('资料')
        expect(byType.convertToMaterial?.reason).toContain('沉淀')
    })

    it('不存在的版本 404', async () => {
        env = makeEnv(null)
        const res = await env.app.request('/api/v1/organize/versions/nope')
        expect(res.status).toBe(404)
    })
})
