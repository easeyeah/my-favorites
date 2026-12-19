/**
 * D240：原生收藏夹 MCP 补齐——按目录列出、建目录、改、移；删除只出待确认清单。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv

const rpc = async (body: Record<string, unknown>): Promise<Response> =>
    env.app.request('/api/v1/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

const callTool = async (
    name: string,
    args: Record<string, unknown> = {},
): Promise<{ isError?: boolean; text: string; data: Record<string, unknown> }> => {
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const out = (await json(res)) as { result: { content: Array<{ text: string }>; isError?: boolean } }
    const text = out.result.content[0]?.text ?? ''
    let data: Record<string, unknown> = {}
    try {
        data = JSON.parse(text) as Record<string, unknown>
    } catch {
        data = {}
    }
    return { isError: out.result.isError, text, data }
}

beforeAll(() => {
    env = makeEnv(null, true)
})

afterAll(() => env.cleanup())

describe('D240 原生收藏夹 MCP 补齐', () => {
    it('bookmarks_list 只返回指定目录的直接非私密书签', async () => {
        const folder = env.store.createFolder('D240列表', null)
        const other = env.store.createFolder('D240其他', null)
        const visible = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/visible',
            urlCanonical: 'https://d240.example/visible',
            title: '可见书签',
        })
        const nested = env.store.createFolder('D240子目录', folder.id)
        env.store.createBookmark({
            folderId: nested.id,
            urlRaw: 'https://d240.example/nested',
            urlCanonical: 'https://d240.example/nested',
            title: '子目录书签',
        })
        env.store.createBookmark({
            folderId: other.id,
            urlRaw: 'https://d240.example/other',
            urlCanonical: 'https://d240.example/other',
            title: '其他目录',
        })
        const priv = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/private',
            urlCanonical: 'https://d240.example/private',
            title: '私密书签',
        })
        env.store.updateBookmark(priv.id, { is_private: 1 })

        const listed = await callTool('bookmarks_list', { folder_id: folder.id })
        expect(listed.isError).toBeFalsy()
        const bookmarks = listed.data.bookmarks as Array<{ id: string; title: string }>
        expect(bookmarks.map(b => b.id)).toEqual([visible.id])
        expect(listed.data.total).toBe(1)
    })

    it('folders_create 可在指定父目录下建目录，版本可撤销空目录', async () => {
        const parent = env.store.createFolder('D240父目录', null)
        const created = await callTool('folders_create', { name: 'D240新建', parent_id: parent.id })
        expect(created.isError).toBeFalsy()
        const id = String(created.data.id)
        expect(env.store.getFolder(id)?.parent_id).toBe(parent.id)
        const versionId = String(created.data.version_id)
        const rolled = env.organize.rollback(versionId)
        expect(rolled.removedFolders).toBe(1)
        expect(env.store.getFolder(id)).toBeUndefined()
    })

    it('bookmarks_update 可改标题和 URL；冲突失败；可撤销', async () => {
        const folder = env.store.createFolder('D240编辑', null)
        const a = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/edit-a',
            urlCanonical: 'https://d240.example/edit-a',
            title: '原标题',
        })
        env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/edit-b',
            urlCanonical: 'https://d240.example/edit-b',
            title: '占用 URL',
        })
        const conflict = await callTool('bookmarks_update', { id: a.id, url: 'https://d240.example/edit-b' })
        expect(conflict.isError).toBe(true)
        expect(conflict.text).toContain('duplicate_url')

        const updated = await callTool('bookmarks_update', {
            id: a.id,
            title: '新标题',
            url: 'https://d240.example/edit-a2',
        })
        expect(updated.isError).toBeFalsy()
        expect(env.store.getBookmark(a.id)?.title).toBe('新标题')
        expect(env.store.getBookmark(a.id)?.url_raw).toBe('https://d240.example/edit-a2')
        env.organize.rollback(String(updated.data.version_id))
        expect(env.store.getBookmark(a.id)?.title).toBe('原标题')
        expect(env.store.getBookmark(a.id)?.url_raw).toBe('https://d240.example/edit-a')
    })

    it('bookmarks_move / folders_move / folders_update 生效且可撤销', async () => {
        const from = env.store.createFolder('D240来源', null)
        const to = env.store.createFolder('D240去向', null)
        const bm = env.store.createBookmark({
            folderId: from.id,
            urlRaw: 'https://d240.example/move',
            urlCanonical: 'https://d240.example/move',
            title: '待移动',
        })
        const moved = await callTool('bookmarks_move', { id: bm.id, folder_id: to.id })
        expect(moved.isError).toBeFalsy()
        expect(env.store.getBookmark(bm.id)?.folder_id).toBe(to.id)
        env.organize.rollback(String(moved.data.version_id))
        expect(env.store.getBookmark(bm.id)?.folder_id).toBe(from.id)

        const renamed = await callTool('folders_update', { id: from.id, name: 'D240已改名' })
        expect(renamed.isError).toBeFalsy()
        expect(env.store.getFolder(from.id)?.name).toBe('D240已改名')
        env.organize.rollback(String(renamed.data.version_id))
        expect(env.store.getFolder(from.id)?.name).toBe('D240来源')

        const folderMoved = await callTool('folders_move', { id: from.id, parent_id: to.id })
        expect(folderMoved.isError).toBeFalsy()
        expect(env.store.getFolder(from.id)?.parent_id).toBe(to.id)
        env.organize.rollback(String(folderMoved.data.version_id))
        expect(env.store.getFolder(from.id)?.parent_id).toBeNull()
    })

    it('remove 只产生待确认项；确认才删除；取消后数据仍在', async () => {
        const folder = env.store.createFolder('D240待删目录', null)
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/remove',
            urlCanonical: 'https://d240.example/remove',
            title: '待删书签',
        })
        const suggested = await callTool('bookmarks_remove', { id: bm.id })
        expect(suggested.isError).toBeFalsy()
        expect(suggested.data.pending).toBe(true)
        expect(suggested.data.deleted).toBe(false)
        expect(env.store.getBookmark(bm.id)).toBeTruthy()

        const listed = (await json(await env.app.request('/api/v1/mcp/pending-deletes'))) as {
            items: Array<{ id: string; target_id: string }>
        }
        const pending = listed.items.find(x => x.target_id === bm.id)
        expect(pending).toBeTruthy()

        const dismissed = await env.app.request(`/api/v1/mcp/pending-deletes/${pending!.id}/dismiss`, { method: 'POST' })
        expect(dismissed.status).toBe(200)
        expect(env.store.getBookmark(bm.id)).toBeTruthy()

        const again = await callTool('bookmarks_remove', { id: bm.id })
        const pending2 = ((await json(await env.app.request('/api/v1/mcp/pending-deletes'))) as {
            items: Array<{ id: string; target_id: string }>
        }).items.find(x => x.target_id === bm.id)
        expect(again.data.pending).toBe(true)
        const confirmed = await env.app.request(`/api/v1/mcp/pending-deletes/${pending2!.id}/confirm`, { method: 'POST' })
        expect(confirmed.status).toBe(200)
        expect(env.store.getBookmark(bm.id)).toBeUndefined()

        const folderSuggested = await callTool('folders_remove', { id: folder.id })
        expect(folderSuggested.data.deleted).toBe(false)
        expect(env.store.getFolder(folder.id)).toBeTruthy()
        const folderPending = ((await json(await env.app.request('/api/v1/mcp/pending-deletes'))) as {
            items: Array<{ id: string; target_id: string }>
        }).items.find(x => x.target_id === folder.id)
        const folderConfirmed = await env.app.request(`/api/v1/mcp/pending-deletes/${folderPending!.id}/confirm`, {
            method: 'POST',
        })
        expect(folderConfirmed.status).toBe(200)
        expect(env.store.getFolder(folder.id)).toBeUndefined()
    })

    it('私密书签不能被改、移、列入删除建议', async () => {
        const folder = env.store.createFolder('D240私密', null)
        const dest = env.store.createFolder('D240私密去向', null)
        const priv = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://d240.example/priv-edit',
            urlCanonical: 'https://d240.example/priv-edit',
            title: '私密',
        })
        env.store.updateBookmark(priv.id, { is_private: 1 })
        expect((await callTool('bookmarks_update', { id: priv.id, title: '改私密' })).isError).toBe(true)
        expect((await callTool('bookmarks_move', { id: priv.id, folder_id: dest.id })).isError).toBe(true)
        expect((await callTool('bookmarks_remove', { id: priv.id })).isError).toBe(true)
        expect(env.store.getBookmark(priv.id)?.title).toBe('私密')
        expect(env.store.getBookmark(priv.id)?.folder_id).toBe(folder.id)
    })

    it('系统收纳盒不能改名、搬家、删除', async () => {
        const inbox = env.store.inboxFolder() ?? env.store.createFolder('📥 收纳盒', null, 'user', true)
        const dest = env.store.createFolder('D240收纳去向', null)
        expect((await callTool('folders_update', { id: inbox.id, name: '改收纳盒' })).text).toContain('system_folder')
        expect((await callTool('folders_move', { id: inbox.id, parent_id: dest.id })).text).toContain('system_folder')
        expect((await callTool('folders_remove', { id: inbox.id })).text).toContain('system_folder')
        expect(env.store.getFolder(inbox.id)?.is_system_inbox).toBe(1)
    })
})
