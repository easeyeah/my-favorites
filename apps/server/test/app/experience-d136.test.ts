/**
 * D136 回归：体验批服务端面——
 * ① 公开导航 home「常用」接真实点击（零点击诚实标「最近添加」，D132 原则延伸到公开投影）；
 * ② dismissed 资料可恢复（此前不可逆且文案谎称可恢复）；
 * ③ JSON 回灌补全（生命周期列不丢、双收纳盒拒收、caches/materials/inbox 回灌、跳过类别如实报告）；
 * ④ HTML 导出完整层级（此前单层 + 时间序打散）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

const post = (path: string, body?: unknown) =>
    env!.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })

async function seedFolderWithBookmark(name: string, url: string) {
    const folder = env!.store.createFolder(name, null)
    const bm = env!.store.createBookmark({
        folderId: folder.id,
        urlRaw: url,
        urlCanonical: url,
        title: name,
    })
    return { folder, bm }
}

describe('D136：公开导航 home 常用接真实点击', () => {
    it('零点击 → 诚实标「最近添加」；有点击 → 「常用」按点击降序', async () => {
        env = makeEnv()
        const a = await seedFolderWithBookmark('甲站', 'https://a.example/')
        const b = await seedFolderWithBookmark('乙站', 'https://b.example/')
        const pub = (await (
            await post('/api/v1/nav/publish', { template: 'home', bookmarkIds: [a.bm.id, b.bm.id] })
        ).json()) as { slug: string }

        const cold = await (await env.app.request(`/s/${pub.slug}`)).text()
        expect(cold).toContain('最近添加')
        expect(cold).not.toContain('<h2>常用</h2>')

        // 乙站点击 3 次、甲站 1 次 → 常用区乙站在前
        for (let i = 0; i < 3; i++) env.store.recordBookmarkClick(b.bm.id)
        env.store.recordBookmarkClick(a.bm.id)
        const warm = await (await env.app.request(`/s/${pub.slug}`)).text()
        expect(warm).toContain('<h2>常用</h2>')
        expect(warm.indexOf('乙站')).toBeLessThan(warm.indexOf('甲站'))
    })
})

describe('D136：dismissed 资料恢复', () => {
    it('移出 → 已移出清单可见 → 恢复回 active；remove 策略书签重新隐藏；重复恢复 404', async () => {
        env = makeEnv()
        const { bm } = await seedFolderWithBookmark('视频站', 'https://www.bilibili.com/video/BV1d136x411c7mD')
        // 显式转资料（视频 URL 形态直接物化）
        const conv = await post('/api/v1/materials/convert', { bookmarkId: bm.id })
        expect(conv.status).toBeLessThan(300)
        const list = (await (await env.app.request('/api/v1/materials')).json()) as {
            items: Array<{ id: string; bookmark_id: string }>
        }
        const mat = list.items.find(m => m.bookmark_id === bm.id)!
        expect(mat).toBeTruthy()

        // 移出（D100 一步：资料软删 + 书签回原目录）
        const del = await env.app.request(`/api/v1/materials/${mat.id}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        expect(env.store.getBookmark(bm.id)?.materialized_at).toBeFalsy()

        // 已移出清单
        const dismissed = (await (await env.app.request('/api/v1/materials/dismissed')).json()) as {
            items: Array<{ id: string; title: string }>
        }
        expect(dismissed.items.some(d => d.id === mat.id)).toBe(true)

        // 恢复：remove 默认策略 → 书签重新隐藏
        const rein = await post(`/api/v1/materials/${mat.id}/reinstate`)
        expect(rein.status).toBe(200)
        expect(env.store.getMaterial(mat.id)?.status).toBe('active')
        expect(env.store.getBookmark(bm.id)?.materialized_at).toBeTruthy()

        // 重复恢复 → 404（不是 dismissed 态）
        const again = await post(`/api/v1/materials/${mat.id}/reinstate`)
        expect(again.status).toBe(404)
    })
})

describe('D136：JSON 回灌补全与导出层级', () => {
    it('导出→回灌：软归档/已转资料不复活、缓存与资料随回、双收纳盒拒收、跳过类别如实报告', async () => {
        env = makeEnv()
        const folder = env.store.createFolder('回灌源', null)
        const normal = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://normal.example/',
            urlCanonical: 'https://normal.example/',
            title: '正常',
        })
        const archived = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://archived.example/',
            urlCanonical: 'https://archived.example/',
            title: '软归档',
        })
        env.store.updateBookmark(archived.id, { archived_into: normal.id })
        const materialized = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://mat.example/',
            urlCanonical: 'https://mat.example/',
            title: '已转资料',
        })
        // 生命周期列由转换内核保护（updateBookmark 拒写）——测试播种直写
        env.store.db
            .prepare('UPDATE bookmarks SET materialized_at = ? WHERE id = ?')
            .run(new Date().toISOString(), materialized.id)
        env.store.upsertCache({ bookmarkId: normal.id, l1Summary: '摘要随回灌', fetchedVia: 'test' })
        // 系统收纳盒（回灌时不得再造第二个）
        await post('/api/v1/inbox/setup', {})

        const exported = (await (await env.app.request('/api/v1/export/user')).json()) as Record<string, unknown>

        // 回灌到全新环境（先建本库收纳盒 → 源库的系统收纳盒应被拒收）
        const env2 = makeEnv()
        try {
            await env2.app.request('/api/v1/inbox/setup', { method: 'POST' })
            const res = await env2.app.request('/api/v1/import/json', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(exported),
            })
            expect(res.status).toBe(200)
            const body = (await json(res)) as {
                restored: number
                skipped: number
                invalid_urls: number
                inbox_conflicts?: number
                caches_restored: number
                materials_restored: number
                skipped_categories?: string[]
            }
            expect(body.invalid_urls).toBe(0)
            expect(body.inbox_conflicts).toBe(1) // 源库的系统收纳盒被拒收
            expect(body.caches_restored).toBeGreaterThanOrEqual(1)
            expect(body.skipped_categories ?? []).toContain('preferences')
            // 生命周期不丢：软归档与已转资料书签不复活（listBookmarks 恒排软归档，直查 DB 验证行存在）
            const all = env2.store.db
                .prepare('SELECT * FROM bookmarks')
                .all() as Array<{ url_canonical: string; archived_into: string | null; materialized_at: string | null; id: string }>
            const byUrl = new Map(all.map(b => [b.url_canonical, b]))
            expect(byUrl.get('https://archived.example/')?.archived_into).toBeTruthy()
            expect(byUrl.get('https://mat.example/')?.materialized_at).toBeTruthy()
            expect(env2.store.getCache(byUrl.get('https://normal.example/')!.id)?.l1_summary).toBe('摘要随回灌')
            // 常规列表口径：软归档/已转资料不出现（不复活）
            const visible = env2.store.listBookmarks({ limit: 'all', includePrivate: true })
            expect(visible.some(b => b.url_canonical === 'https://archived.example/')).toBe(false)
            expect(visible.some(b => b.url_canonical === 'https://mat.example/')).toBe(false)
            // 系统收纳盒恰一个
            const inboxes = env2.store.listFolders().filter(f => f.is_system_inbox === 1)
            expect(inboxes.length).toBe(1)
        } finally {
            env2.cleanup()
        }
    })

    it('HTML 导出：完整目录层级 + 同目录聚组（不再单层打散）', async () => {
        env = makeEnv()
        const parent = env.store.createFolder('父目录', null)
        const child = env.store.createFolder('子目录', parent.id)
        env.store.createBookmark({
            folderId: child.id,
            urlRaw: 'https://deep.example/',
            urlCanonical: 'https://deep.example/',
            title: '深层书签',
        })
        env.store.createBookmark({
            folderId: parent.id,
            urlRaw: 'https://shallow.example/',
            urlCanonical: 'https://shallow.example/',
            title: '浅层书签',
        })
        const html = await (await env.app.request('/api/v1/export/html')).text()
        expect(html).toContain('<DT><H3>父目录</H3>')
        expect(html).toContain('<DT><H3>子目录</H3>')
        // 子目录嵌套在父目录的 DL 内（父 H3 在子 H3 之前，且子 H3 之后才是深层书签）
        expect(html.indexOf('父目录')).toBeLessThan(html.indexOf('子目录'))
        expect(html.indexOf('子目录')).toBeLessThan(html.indexOf('深层书签'))
        // 每个目录名只出现一次 H3（不再按时间序打散成多段同名）
        expect(html.match(/<DT><H3>父目录<\/H3>/g)?.length).toBe(1)
    })
})
