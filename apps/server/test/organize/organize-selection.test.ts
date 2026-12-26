/**
 * D229 所选书签重新归类：scope=selection 只整理点名的 ID；
 * 非法/空选择被拒；保护条目只计数；与目录、整库任务共用执行槽。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `d229-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}

async function post(path: string, body?: unknown): Promise<Response> {
    return env.app.request(`/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })
}

async function bookmarks(): Promise<Array<{ id: string; title: string; folder_id: string }>> {
    return (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{
        id: string
        title: string
        folder_id: string
    }>
}

async function folders(): Promise<Array<{ id: string; name: string }>> {
    return (await (await env.app.request('/api/v1/folders')).json()) as Array<{ id: string; name: string }>
}

describe('D229 所选书签重新归类', () => {
    it('只整理提交的 ID；缺 ID、空选择、非法范围被拒', async () => {
        env = makeEnv(null)
        await ingest([
            { url: 'https://d229.example.com/a', title: '甲站', folderPath: ['放错的目录'] },
            { url: 'https://d229.example.com/b', title: '乙站', folderPath: ['放错的目录'] },
            { url: 'https://d229.example.com/c', title: '丙站', folderPath: ['别的目录'] },
        ])
        const rows = await bookmarks()
        const picked = rows.find(b => b.title === '甲站')!
        const other = rows.find(b => b.title === '乙站')!

        const missing = await post('/organize/tasks', { scope: 'selection', requestId: 'sel-empty' })
        expect(missing.status).toBe(400)
        expect(await missing.json()).toMatchObject({ error: 'bookmark_ids_required' })

        const invalid = await post('/organize/tasks', { scope: 'weird', requestId: 'sel-bad' })
        expect(invalid.status).toBe(400)
        expect(await invalid.json()).toMatchObject({ error: 'invalid_scope' })

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id, picked.id, 'missing-id'],
            requestId: 'sel-one',
        })
        expect(created.status).toBe(202)
        const body = (await created.json()) as {
            task: { id: string; scope: string; folder_id: string; folder_name: string; total: number }
        }
        expect(body.task).toMatchObject({
            scope: 'selection',
            folder_id: '',
            folder_name: '甲站',
            total: 1,
        })
        await env.organizeTasks.idle()
        const items = (await (
            await env.app.request(`/api/v1/organize/tasks/${body.task.id}/items?limit=20`)
        ).json()) as { items: Array<{ bookmark_id: string }>; total: number }
        expect(items.total).toBe(1)
        expect(items.items.map(i => i.bookmark_id)).toEqual([picked.id])
        expect(env.store.getBookmark(other.id)?.folder_id).toBe(other.folder_id)
    })

    it('所选范围里的私密书签只计数，不进明细', async () => {
        env = makeEnv(null)
        await ingest([
            { url: 'https://d229.example.com/p', title: '公开页', folderPath: ['待整理'] },
            { url: 'https://d229.example.com/s', title: '私密页', folderPath: ['待整理'] },
        ])
        const rows = await bookmarks()
        const open = rows.find(b => b.title === '公开页')!
        const secret = rows.find(b => b.title === '私密页')!
        env.store.updateBookmark(secret.id, { is_private: 1 })

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [open.id, secret.id],
            requestId: 'sel-private',
        })
        expect(created.status).toBe(202)
        const body = (await created.json()) as {
            task: { id: string; total: number; protected_count: number; folder_name: string }
        }
        expect(body.task.total).toBe(2)
        expect(body.task.protected_count).toBe(1)
        expect(body.task.folder_name).toBe('公开页')
        await env.organizeTasks.idle()
        const items = (await (
            await env.app.request(`/api/v1/organize/tasks/${body.task.id}/items?limit=20`)
        ).json()) as { items: Array<{ bookmark_id: string }> }
        expect(items.items.map(i => i.bookmark_id)).toEqual([open.id])
    })

    it('所选重新归类停在待确认且零变更；目录整理带 preview 仍直接提交', async () => {
        env = makeEnv(null)
        await ingest([
            { url: 'https://github.com/d229/preview', title: 'GitHub 仓库', folderPath: ['待整理'] },
            { url: 'https://d229.example.com/keep', title: '留下的', folderPath: ['待整理'] },
        ])
        const rows = await bookmarks()
        const picked = rows.find(b => b.title === 'GitHub 仓库')!
        const before = env.store.getBookmark(picked.id)!.folder_id

        const selectionPreview = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'sel-preview',
        })
        expect(selectionPreview.status).toBe(202)
        await env.organizeTasks.idle()
        const sel = (await selectionPreview.json()) as { task: { id: string; status: string; scope: string } }
        const view = (await (await env.app.request(`/api/v1/organize/tasks/${sel.task.id}`)).json()) as {
            task: { status: string; scope: string }
        }
        expect(view.task.scope).toBe('selection')
        expect(view.task.status).toBe('review')
        expect(env.store.getBookmark(picked.id)?.folder_id).toBe(before)

        await post(`/organize/tasks/${sel.task.id}/discard`)
        const folder = (await folders()).find(f => f.name === '待整理')!
        const direct = await post('/organize/tasks', {
            folderId: folder.id,
            preview: true,
            requestId: 'folder-preview-ignored',
        })
        expect(direct.status).toBe(202)
        await env.organizeTasks.idle()
        const directView = (await direct.json()) as { task: { id: string } }
        const after = (await (await env.app.request(`/api/v1/organize/tasks/${directView.task.id}`)).json()) as {
            task: { status: string }
        }
        expect(after.task.status).not.toBe('review')
    })

    it('超量 ID 被拒；所选范围里的收纳盒书签参与重新归类', async () => {
        env = makeEnv(null)
        await ingest([{ url: 'https://d229.example.com/inbox', title: '收纳盒页', folderPath: ['待整理'] }])
        const rows = await bookmarks()
        const picked = rows.find(b => b.title === '收纳盒页')!
        const inbox = env.store.inboxFolder() ?? env.store.createFolder('📥 收纳盒', null, 'user', true)
        env.store.updateBookmark(picked.id, { folder_id: inbox.id })

        const tooMany = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: Array.from({ length: 5001 }, (_, i) => `id-${i}`),
            requestId: 'sel-too-many',
        })
        expect(tooMany.status).toBe(400)
        expect(await tooMany.json()).toMatchObject({ error: 'selection_too_large' })

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            requestId: 'sel-inbox',
        })
        expect(created.status).toBe(202)
        const body = (await created.json()) as { task: { id: string; total: number; folder_name: string } }
        expect(body.task.total).toBe(1)
        expect(body.task.folder_name).toBe('收纳盒页')
        await env.organizeTasks.idle()
        const items = (await (
            await env.app.request(`/api/v1/organize/tasks/${body.task.id}/items?limit=20`)
        ).json()) as { items: Array<{ bookmark_id: string }> }
        expect(items.items.map(i => i.bookmark_id)).toEqual([picked.id])
    })
})
