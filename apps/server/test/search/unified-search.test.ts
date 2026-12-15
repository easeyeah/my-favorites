/**
 * D175 统一检索契约：多来源命中、排序分页、字面量、隐私、快照索引、旧 /search 兼容。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { extractPlainTextFromMhtml } from '../../src/services/search/mhtml-text'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { makeEnv, type TestEnv } from '../test-env'
import { processSnapshotIndexBatch } from '../../src/services/search/snapshot-index'
import { runAsUser } from '../../src/db/tenancy'

let env: TestEnv
afterEach(() => env?.cleanup())

function mhtmlWithBody(phrase: string): string {
    const html = `<!doctype html><html><body><p>上下文 ${phrase} 结尾</p><script>window.__evil=1</script></body></html>`
    return [
        'MIME-Version: 1.0',
        'Content-Type: multipart/related; boundary="BOUNDARY"',
        '',
        '--BOUNDARY',
        'Content-Type: text/html; charset=utf-8',
        'Content-Transfer-Encoding: 7bit',
        '',
        html,
        '--BOUNDARY--',
        '',
    ].join('\r\n')
}

function addSnapshot(env: TestEnv, bookmarkId: string, id: string, phrase: string) {
    const dir = path.join(env.dataDir, 'snapshots')
    mkdirSync(dir, { recursive: true })
    const file = path.join(dir, `${id}.mhtml`)
    const body = mhtmlWithBody(phrase)
    writeFileSync(file, body)
    env.store.insertSnapshot(id, bookmarkId, file, Buffer.byteLength(body))
}

describe('GET /search/unified（D175）', () => {
    it('各字段独有短语命中正确类型与主目标；已转资料以资料为主', async () => {
        env = makeEnv()
        const folder = env.store.createFolder('独有目录词AlphaFolder', null)
        const bmTitle = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/title-only',

            urlCanonical: 'https://example.com/title-only',
            title: '独有标题词AlphaTitle',
        })
        const bmDesc = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/desc-only',

            urlCanonical: 'https://example.com/desc-only',
            title: '普通标题D',
            description: '独有备注词AlphaDesc',
        })
        const bmBody = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/body-only',

            urlCanonical: 'https://example.com/body-only',
            title: '普通标题B',
        })
        env.store.upsertCache({
            bookmarkId: bmBody.id,
            l2Text: '独有正文词AlphaBody 很长一段',
            fetchedVia: 'test',
        })
        const bmSum = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/sum-only',

            urlCanonical: 'https://example.com/sum-only',
            title: '普通标题S',
        })
        env.store.upsertCache({
            bookmarkId: bmSum.id,
            l1Summary: '独有摘要词AlphaSummary',
            fetchedVia: 'test',
        })
        const bmMat = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/mat-only',

            urlCanonical: 'https://example.com/mat-only',
            title: '从零构建资料书',
        })
        env.store.upsertCache({
            bookmarkId: bmMat.id,
            l2Text: '独有资料词AlphaMaterial 全文',
            fetchedVia: 'test',
        })
        const mat = env.store.upsertMaterial({
            bookmarkId: bmMat.id,
            type: 'article',
            signals: [],
            meta: {},
        })
        // 标记已转资料（隐藏书签面）
        env.store.db
            .prepare('UPDATE bookmarks SET materialized_at = ?, materialized_from_folder_id = ? WHERE id = ?')
            .run(new Date().toISOString(), folder.id, bmMat.id)

        const bmSnap = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://example.com/snap-only',

            urlCanonical: 'https://example.com/snap-only',
            title: '普通标题Snap',
        })
        addSnapshot(env, bmSnap.id, 'snap-alpha', '独有快照词AlphaSnap')
        await processSnapshotIndexBatch(env.store, { limit: 10 })

        const cases: Array<{ q: string; type: string; id?: string }> = [
            { q: '独有标题词AlphaTitle', type: 'bookmark', id: bmTitle.id },
            { q: '独有备注词AlphaDesc', type: 'bookmark', id: bmDesc.id },
            { q: '独有正文词AlphaBody', type: 'bookmark', id: bmBody.id },
            { q: '独有摘要词AlphaSummary', type: 'bookmark', id: bmSum.id },
            { q: '独有目录词AlphaFolder', type: 'folder', id: folder.id },
            { q: '独有资料词AlphaMaterial', type: 'material', id: mat.id },
            { q: '从零构建', type: 'material', id: mat.id },
            { q: '独有快照词AlphaSnap', type: 'snapshot', id: 'snap-alpha' },
        ]

        cases.push({ q: 'title-only', type: 'bookmark', id: bmTitle.id })
        const expectedFields = [
            'title_exact',
            'description',
            'body',
            'summary',
            'title_exact',
            'body',
            'title_prefix',
            'snapshot',
            'url',
        ]
        for (const [i, c] of cases.entries()) {
            const res = await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent(c.q)}`)
            expect(res.status, c.q).toBe(200)
            const body = (await res.json()) as {
                total: number
                results: Array<{
                    type: string
                    primary: { type: string; id: string }
                    hitField: string
                    snippet: string
                }>
            }
            expect(body.total, c.q).toBeGreaterThanOrEqual(1)
            const top = body.results[0]!
            expect(top.hitField, c.q).toBe(expectedFields[i])
            expect(top.primary.type, c.q).toBe(c.type)
            if (c.id) expect(top.primary.id, c.q).toBe(c.id)
            expect(top.snippet.toLowerCase(), c.q).toContain(c.q.toLowerCase().slice(0, 6))
        }

        // 旧 /search 仍排除已转资料
        const legacy = (await (await env.app.request(`/api/v1/search?q=${encodeURIComponent('从零构建')}`)).json()) as {
            results: Array<{ id: string }>
        }
        expect(legacy.results.some(r => r.id === bmMat.id)).toBe(false)
    })

    it('% _ 空白与反斜杠不匹配全库；空查询 total=0', async () => {
        env = makeEnv()
        const f = env.store.createFolder('开发', null)
        for (let i = 0; i < 5; i++) {
            const u = `https://example.com/p${i}`
            env.store.createBookmark({
                folderId: f.id,
                urlRaw: u,
                urlCanonical: u,
                title: `条目${i}`,
            })
        }
        // 一条真含 %
        env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://example.com/pct',

            urlCanonical: 'https://example.com/pct',
            title: '折扣 100%_off\\test',
        })

        for (const q of ['%', '_', '   ', '\\']) {
            const res = await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent(q)}`)
            const body = (await res.json()) as { total: number; results: unknown[] }
            if (!q.trim()) {
                expect(body.total).toBe(0)
                expect(body.results).toHaveLength(0)
            } else if (q === '%') {
                // 只命中字面含 % 的那条，不是全库
                expect(body.total).toBe(1)
            } else {
                expect(body.total).toBe(1)
            }
        }

        const legacyPct = (await (await env.app.request('/api/v1/search?q=%25')).json()) as {
            results: unknown[]
        }
        expect(legacyPct.results.length).toBeLessThanOrEqual(1)

        const empty = (await (await env.app.request('/api/v1/search?q=')).json()) as { results: unknown[] }
        expect(empty.results).toHaveLength(0)
    })

    it('23 个同分来源跨 3 页：总数、无重复、顺序稳定', async () => {
        env = makeEnv()
        const f = env.store.createFolder('分页测', null)
        const ids: string[] = []
        for (let i = 0; i < 23; i++) {
            const u = `https://example.com/tie-${i}`
            const bm = env.store.createBookmark({
                folderId: f.id,
                urlRaw: u,
                urlCanonical: u,
                title: `同分词TiePhrase ${String(i).padStart(2, '0')}`,
            })
            ids.push(bm.id)
        }
        env.store.db.exec("UPDATE bookmarks SET added_at='2026-12-15T00:00:00Z'")
        addSnapshot(env, ids[0]!, 'tie1', '同分词TiePhrase')
        addSnapshot(env, ids[0]!, 'tie2', '同分词TiePhrase')
        await processSnapshotIndexBatch(env.store)
        const page1 = (await (
            await env.app.request('/api/v1/search/unified?q=同分词TiePhrase&page=1&pageSize=10')
        ).json()) as { total: number; results: Array<{ id: string; primary: { id: string } }> }
        const page2 = (await (
            await env.app.request('/api/v1/search/unified?q=同分词TiePhrase&page=2&pageSize=10')
        ).json()) as { total: number; results: Array<{ id: string }> }
        const page3 = (await (
            await env.app.request('/api/v1/search/unified?q=同分词TiePhrase&page=3&pageSize=10')
        ).json()) as { total: number; results: Array<{ id: string }> }

        expect(page1.total).toBe(23)
        expect(page1.results).toHaveLength(10)
        expect(page2.results).toHaveLength(10)
        expect(page3.results).toHaveLength(3)
        const all = [...page1.results, ...page2.results, ...page3.results].map(r => r.id)
        expect(all).toEqual(ids.sort().map(id => 'bm:' + id))
    })

    it('私密默认隐藏；X-MF-Private 可见；跨账号隔离；匿名 401', async () => {
        env = makeEnv()
        const f = env.store.createFolder('隐私测', null)
        const pub = env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://example.com/pub',

            urlCanonical: 'https://example.com/pub',
            title: '公开短语PubHit',
        })
        const priv = env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://example.com/priv',

            urlCanonical: 'https://example.com/priv',
            title: '私密短语PrivHit',
        })
        env.store.db.prepare('UPDATE bookmarks SET is_private = 1 WHERE id = ?').run(priv.id)

        const open = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('短语')}`)
        ).json()) as { total: number; results: Array<{ primary: { id: string }; isPrivate: boolean }> }
        expect(open.results.some(r => r.primary.id === pub.id)).toBe(true)
        expect(open.results.some(r => r.primary.id === priv.id)).toBe(false)

        const withPriv = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('短语')}`, {
                headers: { 'x-mf-private': '1' },
            })
        ).json()) as { results: Array<{ primary: { id: string } }> }
        expect(withPriv.results.some(r => r.primary.id === priv.id)).toBe(true)

        // 第二用户库
        const other = env.registry.createUser('search-b', 'synthetic-unused-password-hash')
        await runAsUser(other.id, async () => {
            const f2 = env.store.createFolder('他库', null)
            env.store.createBookmark({
                folderId: f2.id,
                urlRaw: 'https://example.com/other',

                urlCanonical: 'https://example.com/other',
                title: '私密短语PrivHit',
            })
        })
        // 当前仍是默认 self 上下文：不应看到他库条目数量膨胀为 2 条同名（self 只有 priv 一条且默认隐藏）
        const again = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('私密短语PrivHit')}`)
        ).json()) as { total: number }
        expect(again.total).toBe(0)

        // MCP 不挂 unified
        const mcp = await env.app.request('/api/v1/mcp', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'search_unified', arguments: { q: '短语' } },
            }),
        })
        expect(mcp.status).toBe(200)
        expect(await mcp.json()).toMatchObject({ result: { isError: true } })
    })

    it('快照索引：合成 MHTML 可检索；损坏失败可查；删除后命中消失；查询不扫文件', async () => {
        env = makeEnv()
        const f = env.store.createFolder('索引测', null)
        const bm = env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://example.com/idx',

            urlCanonical: 'https://example.com/idx',
            title: '索引书签',
        })
        addSnapshot(env, bm.id, 'snap-ok', '索引短语IndexPhrase')
        // 损坏文件
        const badPath = path.join(env.dataDir, 'snapshots', 'snap-bad.mhtml')
        writeFileSync(badPath, 'not-an-mhtml')
        env.store.insertSnapshot('snap-bad', bm.id, badPath, 11)

        const r1 = await processSnapshotIndexBatch(env.store, { limit: 10 })
        expect(r1.ready).toBeGreaterThanOrEqual(1)
        const stats = env.store.snapshotIndexStats()
        expect(stats.ready).toBeGreaterThanOrEqual(1)
        expect(stats.failed + stats.skipped).toBeGreaterThanOrEqual(1)

        const hit = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('索引短语IndexPhrase')}`)
        ).json()) as { results: Array<{ primary: { id: string }; hitField: string }> }
        expect(hit.results[0]?.primary.id).toBe('snap-ok')
        expect(hit.results[0]?.hitField).toBe('snapshot')

        // 删除快照行 + 索引
        env.store.db.prepare('DELETE FROM snapshot WHERE id = ?').run('snap-ok')
        expect(
            env.store.db.prepare('SELECT 1 FROM snapshot_text_index WHERE snapshot_id=?').get('snap-ok'),
        ).toBeUndefined()
        const gone = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('索引短语IndexPhrase')}`)
        ).json()) as { total: number }
        expect(gone.total).toBe(0)
    })

    it('资料移除后旧命中消失', async () => {
        env = makeEnv()
        const f = env.store.createFolder('移出测', null)
        const bm = env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://example.com/dismiss',

            urlCanonical: 'https://example.com/dismiss',
            title: '移出短语DismissHit',
        })
        const mat = env.store.upsertMaterial({ bookmarkId: bm.id, type: 'article', signals: [], meta: {} })
        env.store.db
            .prepare('UPDATE bookmarks SET materialized_at = ? WHERE id = ?')
            .run(new Date().toISOString(), bm.id)
        const before = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('移出短语DismissHit')}`)
        ).json()) as { total: number }
        expect(before.total).toBeGreaterThanOrEqual(1)
        env.store.dismissMaterial(mat.id)
        const after = (await (
            await env.app.request(`/api/v1/search/unified?q=${encodeURIComponent('移出短语DismissHit')}`)
        ).json()) as {
            results: Array<{ primary: { type: string; id: string } }>
        }
        expect(after.results.every(r => r.primary.id !== mat.id)).toBe(true)
    })
})

describe('D176 快照权限和关联入口', () => {
    function setup() {
        env = makeEnv()
        const s = env.store
        const parent = s.createFolder('开发工具', null)
        const f = s.createFolder('前端', parent.id)
        const url = 'https://example.com/test'
        const b = s.createBookmark({ title: 'Probe', urlCanonical: url, urlRaw: url, folderId: f.id })
        addSnapshot(env, b.id, 'one', 'OnlySnapshot')
        return { s, b, f }
    }
    const search = async (q = 'OnlySnapshot') =>
        (await (
            await env.app.request('/api/v1/search/unified?q=' + encodeURIComponent(q), {
                headers: { 'X-MF-Private': '1' },
            })
        ).json()) as import('../../src/services/search/unified-search').UnifiedSearchResponse
    it('拒绝查看后，私密开关也不能放行快照片段和统计', async () => {
        const { s, b } = setup()
        await processSnapshotIndexBatch(s)
        s.addPrivacyPattern('example.com')
        expect((await env.app.request('/api/v1/snapshots/one/view')).status).toBe(403)
        expect(await search()).toMatchObject({ total: 0, index: { ready: 0, pending: 0 } })
        s.removePrivacyPattern('example.com')
        s.db.prepare('UPDATE bookmarks SET is_private=1 WHERE id=?').run(b.id)
        expect(await search()).toMatchObject({ total: 0, index: { ready: 0, pending: 0 } })
        expect((await processSnapshotIndexBatch(s)).processed).toBe(0)
    })
    it('待清理与删除不会复活，删除书签同步清除正文', async () => {
        const { s, b } = setup()
        await processSnapshotIndexBatch(s)
        s.db.exec("INSERT INTO pending_snapshot_deletions(id,path,reason,attempted_at) VALUES ('one','x','test','now')")
        expect((await processSnapshotIndexBatch(s)).processed).toBe(0)
        expect((await search()).total).toBe(0)
        addSnapshot(env, b.id, 'two', 'OnlySnapshot')
        await processSnapshotIndexBatch(s)
        expect((await env.app.request('/api/v1/bookmarks/' + b.id, { method: 'DELETE' })).status).toBe(200)
        expect(s.db.prepare('SELECT * FROM snapshot_text_index').all()).toHaveLength(0)
        expect((await processSnapshotIndexBatch(s)).processed).toBe(0)
    })
    it('完整路径、恢复书签、同一书签两版快照', async () => {
        const { s, b, f } = setup()
        addSnapshot(env, b.id, 'two', 'OnlySnapshot')
        await processSnapshotIndexBatch(s)
        expect((await search('开发工具 / 前端')).results.map(x => x.primary.id)).toEqual(
            expect.arrayContaining([f.id, b.id]),
        )
        const m = s.upsertMaterial({ bookmarkId: b.id, type: 'article', signals: [], meta: {} })
        s.anchorConvertedBookmark(b.id)
        expect((await search('Probe')).results[0]?.primary.id).toBe(m.id)
        expect((await env.app.request('/api/v1/materials/' + m.id + '/restore', { method: 'POST' })).status).toBe(200)
        expect((await search('Probe')).results[0]?.primary.id).toBe(b.id)
        expect(
            (await search()).results[0]?.targets
                .filter(t => t.type === 'snapshot')
                .map(t => t.id)
                .sort(),
        ).toEqual(['one', 'two'])
    })
    it('换源与晚到结果、主动重试、上限内大文件、查询不读文件', async () => {
        const { s, b } = setup()
        const stale = s.pendingSnapshotIndexBatch()[0]!
        s.db.exec("DELETE FROM snapshot WHERE id='one'")
        addSnapshot(env, b.id, 'one', 'NewerContent')
        expect(s.commitSnapshotIndex({ row: stale, status: 'ready', bodyText: 'stale' })).toBe(false)
        const file = path.join(env.dataDir, 'big.mhtml')
        const content = mhtmlWithBody('LargeProbe')
        const size = 20 * 1024 * 1024
        s.insertSnapshot('big', b.id, file, size)
        const pending = processSnapshotIndexBatch(s)
        s.addPrivacyPattern('example.com')
        expect((await pending).ready).toBe(0)
        s.removePrivacyPattern('example.com')
        expect((await processSnapshotIndexBatch(s)).failed).toBe(1)
        s.db.exec("UPDATE snapshot_text_index SET attempts=5 WHERE snapshot_id='big'")
        expect((await processSnapshotIndexBatch(s)).processed).toBe(0)
        writeFileSync(file, content + ' '.repeat(size - Buffer.byteLength(content)))
        const retry = await env.app.request('/api/v1/search/snapshots/retry', { method: 'POST' })
        expect(await retry.json()).toEqual({ queued: 1 })
        expect((await processSnapshotIndexBatch(s)).ready).toBe(1)
        unlinkSync(file)
        expect((await search('LargeProbe')).total).toBe(1)
        expect((await search('__evil')).total).toBe(0)
    })
    it('MIME 编码和脚本剥离', () => {
        for (const [encoding, body] of [
            ['base64', Buffer.from('<html>Test中文</html>').toString('base64')],
            ['quoted-printable', '<html>Test=E4=B8=AD=E6=96=87</html>'],
        ] as const) {
            const mhtml = mhtmlWithBody('old')
                .replace('7bit', encoding)
                .replace(/<!doctype.*<\/html>/, body)
            expect(extractPlainTextFromMhtml(mhtml)).toMatchObject({ ok: true, text: 'Test中文' })
        }
    })
    it('公开页面与其他账号不能读取快照索引', async () => {
        const { s, f } = setup()
        await processSnapshotIndexBatch(s)
        const pub = await env.app.request('/api/v1/nav/publish', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: 'PublicProbe', folderIds: [f.id] }),
        })
        expect(pub.ok).toBe(true)
        const { slug } = (await pub.json()) as { slug: string }
        const page = await env.app.request('/s/' + slug)
        expect(page.status).toBe(200)
        expect(await page.text()).not.toContain('OnlySnapshot')
        const other = env.registry.createUser('other-index', 'synthetic-unused-password-hash')
        await runAsUser(other.id, async () => {
            expect(s.snapshotIndexStats()).toEqual({ pending: 0, ready: 0, failed: 0, skipped: 0 })
            expect(s.getSnapshotWithBookmark('one')).toBeUndefined()
            expect((await processSnapshotIndexBatch(s)).processed).toBe(0)
        })
    })
    it('有密码时匿名无权搜索', async () => {
        env = makeEnv(null, false, { adminPassword: 'synthetic-password' })
        expect((await env.app.request('/api/v1/search/unified?q=test')).status).toBe(401)
        expect((await env.app.request('/api/v1/search/bookmarks/one')).status).toBe(401)
        expect((await env.app.request('/api/v1/search/snapshots/retry', { method: 'POST' })).status).toBe(401)
    })
})
