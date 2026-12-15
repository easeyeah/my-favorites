/**
 * D135 回归：主列表 SQL 分页（此前 limit:'all' 全表取回 JS 过滤切片，O(N)/请求；
 * 私密过滤在 LIMIT 之后导致含私密库的页实际条数缩水）+ /bookmarks/top 非数字 limit 防御。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

let seedSeq = 0
function seed(n: number, opts?: { private?: boolean; dead?: boolean }) {
    const folder = env!.store.createFolder(`分页目录-${seedSeq}`, null)
    for (let i = 0; i < n; i++) {
        const key = `p${seedSeq++}`
        const bm = env!.store.createBookmark({
            folderId: folder.id,
            urlRaw: `https://example.com/${key}`,
            urlCanonical: `https://example.com/${key}`,
            title: key,
        })
        if (opts?.private) env!.store.updateBookmark(bm.id, { is_private: 1 })
        if (opts?.dead) env!.store.updateBookmark(bm.id, { status: 'dead' })
    }
    return folder
}

const page = (query: string, headers?: Record<string, string>) =>
    env!.app.request(`/api/v1/bookmarks/page?${query}`, { headers })

describe('D135：/bookmarks/page SQL 分页', () => {
    it('total 与 items 同口径；offset 翻页稳定；私密默认排除、X-MF-Private 显式包含', async () => {
        env = makeEnv()
        seed(25)
        seed(2, { private: true })

        const p1 = (await json(await page('limit=10&offset=0'))) as { items: unknown[]; total: number }
        expect(p1.items.length).toBe(10)
        expect(p1.total).toBe(25) // 私密不计入默认口径

        const p3 = (await json(await page('limit=10&offset=20'))) as { items: unknown[]; total: number }
        expect(p3.items.length).toBe(5)
        expect(p3.total).toBe(25)

        const withPrivate = (await json(await page('limit=10&offset=0', { 'x-mf-private': '1' }))) as {
            items: unknown[]
            total: number
        }
        expect(withPrivate.total).toBe(27)
        expect(withPrivate.items.length).toBe(10) // 不再因 LIMIT 后过滤缩水
    })

    it('状态筛选与计数同口径（dead）；非法 limit/offset 兜底不产生 NaN', async () => {
        env = makeEnv()
        const folder = seed(5)
        seed(3, { dead: true })
        const dead = (await json(await page(`folderId=${folder.id}&status=dead&limit=10`))) as {
            items: unknown[]
            total: number
        }
        // seed(3,{dead}) 建的是另一个目录；本目录 dead=0
        expect(dead.total).toBe(0)

        const bad = await page('limit=abc&offset=-5')
        expect(bad.status).toBe(200)
        const body = (await json(bad)) as { items: unknown[]; total: number }
        expect(body.items.length).toBe(8) // 默认 limit 10，库内 8 条
        expect(Number.isFinite(body.total)).toBe(true)
    })

    it('/bookmarks 数组契约：私密在 LIMIT 前排除（旧实现取 10 滤 2 只剩 8）', async () => {
        env = makeEnv()
        seed(25)
        seed(2, { private: true }) // 最新创建 → 排序在最前
        const res = await env!.app.request('/api/v1/bookmarks?limit=10')
        const rows = (await json(res)) as Array<{ is_private: number }>
        expect(rows.length).toBe(10) // 旧实现：取 10 条含 2 私密 → JS 过滤后只剩 8
        expect(rows.every(r => r.is_private === 0)).toBe(true)
    })

    it('/bookmarks/top 非数字 limit → 200 默认条数（此前 NaN 直进 SQL）', async () => {
        env = makeEnv()
        seed(3)
        const res = await env!.app.request('/api/v1/bookmarks/top?limit=abc')
        expect(res.status).toBe(200)
        const body = (await json(res)) as { basis: string; items: unknown[] }
        expect(Array.isArray(body.items)).toBe(true)
        expect(body.items.length).toBe(3)
    })
})

it('D190 收藏夹顺序先于分页，隐藏项不占位，未绑定项排后，过期和重复快照不覆盖', async () => {
    env = makeEnv()
    const { store, app } = env
    const a = seed(14, { dead: true })
    const z = store.createFolder('Z', null)
    const ids = store.listBookmarks({ folderId: a.id }).map(b => b.id).reverse()
    const fallback = ids.shift()!
    store.updateBookmark(ids[1]!, { is_private: 1 })
    store.updateBookmark(fallback, { pinned: 1 })
    const send = (bookmarks: string[], generation = store.syncGeneration()) =>
        app.request('/api/v1/sync/order', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ deviceId: 'd', generation, folders: [z.id, a.id], bookmarks }),
        })
    expect(await json(await send(ids))).toEqual({ changed: true })
    expect(await json(await send(ids))).toEqual({ changed: false })
    expect((await send([], 'stale')).status).toBe(409)
    expect((await send([...ids, ids[0]!])).status).toBe(400)
    expect(store.folderTree(true).slice(0, 2).map(f => f.id)).toEqual([z.id, a.id])
    for (const suffix of ['', '&status=invalid']) {
        const result = await json(await page('limit=10&offset=10&folderId=' + a.id + suffix)) as {
            total: number; items: { id: string }[]
        }
        expect(result.total).toBe(13)
        expect(result.items.map(b => b.id)).toEqual([...ids.slice(11), fallback])
    }
    const all = await json(await page('limit=20', { 'x-mf-private': '1' })) as { items: { id: string }[] }
    expect(all.items.map(b => b.id)).toEqual([...ids, fallback])
    store.setPref('sync_paused', true)
    expect((await send([])).status).toBe(409)
})
