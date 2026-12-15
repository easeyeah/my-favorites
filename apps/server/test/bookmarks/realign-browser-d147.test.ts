/** D151 退役独立 realign，但 D147 已存版本的 prune/recreate 逆放必须继续可用。 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

describe('D147 历史版本兼容与 D151 入口退役', () => {
    it('已存结构重建版本仍可复活旧目录、移回书签并删除新目录', () => {
        env = makeEnv()
        const s = env.store
        const ai = s.createFolder('A AI', null, 'ai_created')
        const dev = s.createFolder('B 开发', null, 'user')
        const x1 = s.createBookmark({ folderId: ai.id, urlRaw: 'https://x.test/1', urlCanonical: 'https://x.test/1', title: 'x1', urlKeyVersion: 1 })
        const x2 = s.createBookmark({ folderId: dev.id, urlRaw: 'https://x.test/2', urlCanonical: 'https://x.test/2', title: 'x2', urlKeyVersion: 1 })
        const fe = s.createFolder('01 前端', null, 'imported')
        const fw = s.createFolder('框架', fe.id, 'imported')
        s.moveBookmark(x1.id, fe.id)
        s.moveBookmark(x2.id, fw.id)
        expect(s.deleteFolderIfEmpty(ai.id)).toBe(true)
        expect(s.deleteFolderIfEmpty(dev.id)).toBe(true)
        // 重放历史格式，而不是保留已无生产调用的 realign 计划生成器。
        const versionId = s.saveVersion(null, [
            ...[fe, fw].map(folder => ({
                type: 'createFolder', folderId: folder.id, folderName: folder.name,
                plannedFolderId: folder.id, createdParentId: folder.parent_id, createdRoot: folder.root ?? 'bar',
            })),
            { type: 'move', bookmarkId: x1.id, fromFolderId: ai.id, toFolderId: fe.id, revisionAfter: s.getBookmark(x1.id)!.content_revision },
            { type: 'move', bookmarkId: x2.id, fromFolderId: dev.id, toFolderId: fw.id, revisionAfter: s.getBookmark(x2.id)!.content_revision },
            ...[ai, dev].map(folder => ({ type: 'pruneFolder', folder })),
        ], { label: '以浏览器为准重建 · 移动 2 条' })

        const undo = env.organize.rollback(versionId)
        expect(undo.reversed).toBeGreaterThan(0)
        expect(s.getBookmark(x1.id)?.folder_id).toBe(ai.id)
        expect(s.getBookmark(x2.id)?.folder_id).toBe(dev.id)
        expect(s.getFolder(ai.id)?.name).toBe('A AI')
        expect(s.getFolder(dev.id)?.name).toBe('B 开发')
        expect(s.getFolder(fe.id)).toBeUndefined()
        expect(s.getFolder(fw.id)).toBeUndefined()
    })

    it('旧 realign API 明确 410 并指向统一入口，已有书签与私密状态不变', async () => {
        env = makeEnv()
        const s = env.store
        const folder = s.createFolder('原目录', null, 'user')
        const bookmark = s.createBookmark({ folderId: folder.id, urlRaw: 'https://p.test/1', urlCanonical: 'https://p.test/1', title: '私密', isPrivate: true })
        const before = s.getBookmark(bookmark.id)
        const res = await env.app.request('/api/v1/bookmarks/realign', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ items: [{ url: bookmark.url_raw, folderPath: ['新目录'] }] }),
        })
        expect(res.status).toBe(410)
        expect(await res.json()).toMatchObject({
            error: 'realign_retired', replacement: '/api/v1/bookmarks/reimport/preflight', hint: expect.stringContaining('重新加载扩展'),
        })
        expect(s.getBookmark(bookmark.id)).toEqual(before)
        // D156 v31：folders 新增 synonym_checked_* 两列（目录同义体检幂等标记），存量目录为 null
        expect(s.listFolders()).toEqual([expect.objectContaining(folder)])
    })
})
