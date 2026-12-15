/** D151：已在途的装饰性封面遇写入闸/旧代际时安全结束，不制造未处理拒绝或孤儿文件。 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => {
    vi.restoreAllMocks()
    env?.cleanup()
})

type Cover = { buf: Buffer; mime: string } | null

async function slowCover() {
    let resolve: (value: Cover) => void = () => {}
    const pending = new Promise<Cover>(done => { resolve = done })
    const fetcher = vi.fn(() => pending)
    env = makeEnv(null, false, { coverFetcher: fetcher })
    env.store.setPref('material_bookmark_policy', 'keep')
    const folder = env.store.createFolder('图片', null, 'user')
    const bookmark = env.store.createBookmark({
        folderId: folder.id, urlRaw: 'https://images.example.org/photo.png',
        urlCanonical: 'https://images.example.org/photo.png', title: '图片',
    })
    const call = vi.spyOn(env.pipeline, 'fetchCover')
    await env.pipeline.materialize(bookmark.id)
    expect(fetcher).toHaveBeenCalledOnce()
    const coverPromise = call.mock.results[0]!.value as Promise<void>
    return { bookmark, resolve, coverPromise }
}

function createTask() {
    const inventory = env.store.browserReimportInventory()
    return env.store.createBrowserReimport({
        deviceId: 'cover-device-001', scope: 'all', total: 1,
        clientKey: `cover-reimport-${Date.now()}`, revision: inventory.revision,
    })
}

const image = (): Cover => ({ buf: Buffer.from('controlled image bytes'), mime: 'image/png' })

describe('D151 在途封面与重新导入', () => {
    it('暂存期间下载返回，fire-and-forget 接住写入拒绝，正式资料与文件不变', async () => {
        const { bookmark, resolve } = await slowCover()
        const before = env.store.getMaterialByBookmark(bookmark.id)
        const info = vi.spyOn(console, 'info').mockImplementation(() => {})
        createTask()
        resolve(image())
        await vi.waitFor(() => expect(info).toHaveBeenCalledWith('[cover] deferred: library reimported or busy'))
        expect(env.store.getMaterialByBookmark(bookmark.id)).toEqual(before)
        expect(env.store.getBookmark(bookmark.id)).toBeTruthy()
        expect(existsSync(path.join(env.dataDir, 'materials'))).toBe(false)
    })

    it('替换完成后旧下载返回，代际栅栏不让它落盘或污染新书签库', async () => {
        const { bookmark, resolve } = await slowCover()
        const info = vi.spyOn(console, 'info').mockImplementation(() => {})
        const task = createTask()
        env.store.stageBrowserReimport(task.id, 0, [{
            url: 'https://new.example.org/entry', title: '新入口', folderPath: ['新目录'],
        }])
        env.store.prepareBrowserReimportCommit(task.id)
        // 本例只推进数据代际；真实备份前置由 browser-reimport HTTP 集成测试覆盖。
        env.store.finishBrowserReimport(task.id, `pre-reimport-${task.id}.json`)
        resolve(image())
        await vi.waitFor(() => expect(info).toHaveBeenCalledWith('[cover] deferred: library reimported or busy'))
        expect(env.store.getBookmark(bookmark.id)).toBeUndefined()
        expect(env.store.findByCanonical('https://new.example.org/entry')).toBeTruthy()
        expect(env.store.listMaterials({ includePrivate: true })).toHaveLength(0)
        expect(existsSync(path.join(env.dataDir, 'materials'))).toBe(false)
    })

    it('非门控下载异常也可观测，不拖垮已成功的物化核心路径', async () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
        env = makeEnv(null, false, { coverFetcher: async () => { throw new Error('injected_cover_offline') } })
        env.store.setPref('material_bookmark_policy', 'keep')
        const folder = env.store.createFolder('图片', null, 'user')
        const bookmark = env.store.createBookmark({
            folderId: folder.id, urlRaw: 'https://images.example.org/second.png',
            urlCanonical: 'https://images.example.org/second.png', title: '图片',
        })
        await expect(env.pipeline.materialize(bookmark.id)).resolves.toBeUndefined()
        await vi.waitFor(() => expect(warn).toHaveBeenCalledWith('[cover] fetch/write failed:', expect.stringContaining('injected_cover_offline')))
        expect(env.store.getActiveMaterialByBookmark(bookmark.id)).toBeTruthy()
        expect(existsSync(path.join(env.dataDir, 'materials'))).toBe(false)
    })

    it('下载期间标为私密，返回后不再持久化封面', async () => {
        const { bookmark, resolve, coverPromise } = await slowCover()
        env.store.updateBookmark(bookmark.id, { is_private: 1 })
        resolve(image())
        await expect(coverPromise).resolves.toBeUndefined()
        expect(existsSync(path.join(env.dataDir, 'materials'))).toBe(false)
    })
})
