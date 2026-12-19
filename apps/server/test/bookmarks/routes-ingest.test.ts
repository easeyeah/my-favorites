/** F1.1/F1.3/F1.6：导入（幂等/去重/目录映射）、CRUD、导出 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

describe('POST /bookmarks/ingest（F1.1）', () => {
    it('目录树映射 + 添加时间保留', async () => {
        env = makeEnv()
        const res = await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'Idempotency-Key': 'key-0001' },
            body: JSON.stringify({
                idempotencyKey: 'key-0001',
                items: [
                    {
                        url: 'https://github.com/x',
                        title: 'GH',
                        folderPath: ['书签栏', '开发'],
                        addedAt: '2023-01-01T00:00:00.000Z',
                    },
                    { url: 'https://example.com/alone', title: '无目录', folderPath: [] },
                ],
            }),
        })
        const body = (await res.json()) as { imported: number; skipped_duplicate: number }
        expect(res.status).toBe(200)
        expect(body.imported).toBe(2)

        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{ name: string }>
        expect(folders.map(f => f.name)).toEqual(expect.arrayContaining(['开发', '未整理']))
        expect(folders.map(f => f.name)).not.toContain('书签栏')
    })

    it('去重（DEV-13 保守键 v2）：tracking 差异仍合并；scheme/www/hash 差异不再误吞', async () => {
        env = makeEnv()
        const res = await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                idempotencyKey: 'key-0002',
                items: [
                    { url: 'https://github.com/a?utm_source=rss', title: 'a', folderPath: [] },
                    { url: 'https://github.com/a/', title: 'a 末斜杠同义', folderPath: [] },
                    // DEV-13：https 与 http 指向可能不同（内网设备/策略），保守不再合并
                    { url: 'http://github.com/a', title: 'a http 变体', folderPath: [] },
                    // hash 路由是不同页面（SPA），不吞
                    { url: 'https://app.example.com/#/a', title: 'hash a', folderPath: [] },
                    { url: 'https://app.example.com/#/b', title: 'hash b', folderPath: [] },
                ],
            }),
        })
        const body = (await res.json()) as { imported: number; skipped_duplicate: number }
        expect(body.imported).toBe(4)
        expect(body.skipped_duplicate).toBe(1) // 仅 utm 变体被合并
    })

    it('幂等：同 key 重放不重复导入', async () => {
        env = makeEnv()
        const req = {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                idempotencyKey: 'same-key',
                items: [{ url: 'https://example.com/1', title: '1', folderPath: [] }],
            }),
        }
        const first = (await (await env.app.request('/api/v1/bookmarks/ingest', req)).json()) as {
            imported: number
        }
        const second = (await (await env.app.request('/api/v1/bookmarks/ingest', req)).json()) as {
            imported: number
            idempotent_replay: boolean
        }
        expect(first.imported).toBe(1)
        expect(second.idempotent_replay).toBe(true)
        // 重放返回原始结果（扩展端 SW 重试不会重复导入，也不会拿到误导性的 0）
        expect(second.imported).toBe(1)
    })

    it('导入不进收件箱（红线 5）', async () => {
        env = makeEnv()
        await env.app.request('/api/v1/inbox/setup', { method: 'POST' })
        await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                idempotencyKey: 'key-0003',
                items: [{ url: 'https://github.com/y', title: 'y', folderPath: [] }],
            }),
        })
        const bookmarks = (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{ folder_id: string }>
        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            is_system_inbox: number
        }>
        const inbox = folders.find(f => f.is_system_inbox === 1)
        expect(bookmarks.every(b => b.folder_id !== inbox?.id)).toBe(true)
    })
})

describe('Netscape HTML 导入与导出（F1.1 通道2 / F1.6）', () => {
    it('HTML 导入剥掉第一层虚拟根（D116）：收藏夹栏不建壳目录、真实目录直接落顶级、第 2 层同名「链接」保留', async () => {
        env = makeEnv()
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
            '<DL><p>',
            '<DT><H3>收藏夹栏</H3>',
            '<DL><p>',
            '<DT><H3>待阅读</H3>',
            '<DL><p>',
            '<DT><A HREF="https://read.example/1" ADD_DATE="1690000011">待读一</A>',
            '</DL><p>',
            '<DT><H3>技术</H3>',
            '<DL><p>',
            '<DT><H3>链接</H3>',
            '<DL><p>',
            '<DT><A HREF="https://tech.example/link" ADD_DATE="1690000012">二级同名链接</A>',
            '</DL><p>',
            '<DT><A HREF="https://tech.example/1" ADD_DATE="1690000013">技术一</A>',
            '</DL><p>',
            '</DL><p>',
            '</DL><p>',
        ].join('\n')
        const res = await env.app.request('/api/v1/bookmarks/ingest/html', {
            method: 'POST',
            headers: { 'content-type': 'text/html' },
            body: html,
        })
        const body = (await res.json()) as { imported: number }
        expect(body.imported).toBe(3)
        const folderRows = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            name: string
            parent_id: string | null
        }>
        expect(folderRows.find(f => f.name === '收藏夹栏')).toBeUndefined() // 第一层虚拟根不建壳目录
        const readLater = folderRows.find(f => f.name === '待阅读')
        expect(readLater?.parent_id).toBeNull() // 真实目录直接落顶级
        const tech = folderRows.find(f => f.name === '技术' && f.parent_id === null)
        expect(tech).toBeDefined()
        const links = folderRows.find(f => f.name === '链接')
        expect(links?.parent_id).toBe(tech!.id) // 第 2 层同名「链接」是用户目录，保留（D55 语义一致）
    })

    it('HTML 导入剥掉「移动收藏夹」（D233）：不建壳目录，内容落到其他根下的真实目录', async () => {
        env = makeEnv()
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
            '<DL><p>',
            '<DT><H3>移动收藏夹</H3>',
            '<DL><p>',
            '<DT><H3>手机同步</H3>',
            '<DL><p>',
            '<DT><A HREF="https://m.example/1" ADD_DATE="1690000021">移动一条</A>',
            '</DL><p>',
            '</DL><p>',
            '</DL><p>',
        ].join('\n')
        const res = await env.app.request('/api/v1/bookmarks/ingest/html', {
            method: 'POST',
            headers: { 'content-type': 'text/html' },
            body: html,
        })
        expect(((await res.json()) as { imported: number }).imported).toBe(1)
        const folderRows = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            name: string
            parent_id: string | null
            root?: string
        }>
        expect(folderRows.find(f => f.name === '移动收藏夹')).toBeUndefined()
        const mobile = folderRows.find(f => f.name === '手机同步')
        expect(mobile?.parent_id).toBeNull()
        expect(mobile?.root).toBe('other')
    })

    it('D145 导入范围：?scope=bar 只收收藏夹栏段，其他收藏夹整段不进库', async () => {
        env = makeEnv()
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
            '<DL><p>',
            '<DT><H3>收藏夹栏</H3>',
            '<DL><p>',
            '<DT><H3>开发</H3>',
            '<DL><p>',
            '<DT><A HREF="https://bar.example/1" ADD_DATE="1690000021">栏内书签</A>',
            '</DL><p>',
            '</DL><p>',
            '<DT><H3>其他收藏夹</H3>',
            '<DL><p>',
            '<DT><A HREF="https://other.example/1" ADD_DATE="1690000022">栏外书签</A>',
            '</DL><p>',
            '</DL><p>',
        ].join('\n')
        const res = await env.app.request('/api/v1/bookmarks/ingest/html?scope=bar', {
            method: 'POST',
            headers: { 'content-type': 'text/html' },
            body: html,
        })
        const body = (await res.json()) as { imported: number; total: number }
        expect(body).toMatchObject({ imported: 1, total: 1 })
        expect(env.store.findByCanonical('https://other.example/1')).toBeUndefined() // 其他收藏夹段不进库
        const rows = (await (await env.app.request('/api/v1/folders')).json()) as Array<{ name: string }>
        expect(rows.some(f => f.name === '其他收藏夹')).toBe(false)
    })

    it('HTML 导入保留目录与时间', async () => {
        env = makeEnv()
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
            '<DL><p>',
            '<DT><H3>开发</H3>',
            '<DL><p>',
            '<DT><A HREF="https://github.com/z" ADD_DATE="1690000001">GH</A>',
            '</DL><p>',
            '</DL><p>',
        ].join('\n')
        const res = await env.app.request('/api/v1/bookmarks/ingest/html', {
            method: 'POST',
            headers: { 'content-type': 'text/html' },
            body: html,
        })
        const body = (await res.json()) as { imported: number }
        expect(body.imported).toBe(1)
    })

    it('HTML 导入分拆无效与重复：skipped_invalid 不并入 skipped_duplicate', async () => {
        env = makeEnv()
        const html = [
            '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
            '<DL><p>',
            '<DT><A HREF="https://ok.example/a">好的</A>',
            '<DT><A HREF="not-a-url">坏的</A>',
            '<DT><A HREF="https://ok.example/a">重复</A>',
            '</DL><p>',
        ].join('\n')
        const res = await env.app.request('/api/v1/bookmarks/ingest/html', {
            method: 'POST',
            headers: { 'content-type': 'text/html' },
            body: html,
        })
        const body = (await res.json()) as {
            imported: number
            skipped_duplicate: number
            skipped_invalid: number
            total: number
        }
        expect(body).toMatchObject({ imported: 1, skipped_duplicate: 1, skipped_invalid: 1, total: 3 })
    })

    it('JSON/HTML 导出可迁移', async () => {
        env = makeEnv()
        await env.app.request('/api/v1/bookmarks/ingest', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                idempotencyKey: 'key-0004',
                items: [{ url: 'https://example.com/e', title: 'E', folderPath: ['测试'] }],
            }),
        })
        const js = await env.app.request('/api/v1/export/json')
        const json = (await js.json()) as { bookmarks: unknown[] }
        expect(json.bookmarks).toHaveLength(1)

        const hs = await env.app.request('/api/v1/export/html')
        const html = await hs.text()
        expect(html).toContain('https://example.com/e')
        expect(html).toContain('NETSCAPE-Bookmark-file-1')
    })
})

describe('书签 CRUD（F1.3）', () => {
    it('创建走即时归位建议；重复 URL 返回已有书签', async () => {
        env = makeEnv()
        const first = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://github.com/aa', title: 'aa' }),
            })
        ).json()) as { id: string; suggest: { category: string } }
        expect(first.suggest.category).toBe('开发')

        const dup = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://github.com/aa', title: 'aa again' }),
            })
        ).json()) as { id: string; duplicate: boolean }
        expect(dup.duplicate).toBe(true)
        expect(dup.id).toBe(first.id)
    })

    it('PATCH 更新标题与状态；DELETE 用户显式删除', async () => {
        env = makeEnv()
        const created = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://example.com/p', title: 'p' }),
            })
        ).json()) as { id: string }

        const patched = (await (
            await env.app.request(`/api/v1/bookmarks/${created.id}`, {
                method: 'PATCH',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ title: '改名', status: 'archived' }),
            })
        ).json()) as { title: string; status: string }
        expect(patched.title).toBe('改名')
        expect(patched.status).toBe('archived')

        const del = await env.app.request(`/api/v1/bookmarks/${created.id}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
    })

    it('非法 URL 拒绝', async () => {
        env = makeEnv()
        const res = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'javascript:alert(1)', title: 'x' }),
        })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error?: string; hint?: string }
        expect(body.error).toBe('invalid_url')
        expect(body.hint).toMatch(/http/)
    })

    it('返工 E1：重复收藏对隐藏私密不回传真实标题/ID；获准可见与已转资料兼容', async () => {
        env = makeEnv()
        const secretTitle = '私密银行流水-E1-SECRET'
        const created = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    url: 'https://e1-private.example/ledger',
                    title: secretTitle,
                }),
            })
        ).json()) as { id: string }
        expect(created.id).toBeTruthy()
        await env.app.request(`/api/v1/bookmarks/${created.id}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ isPrivate: true }),
        })

        const hidden = await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://e1-private.example/ledger', title: '尝试重复' }),
        })
        expect(hidden.status).toBe(200)
        const hiddenBody = (await hidden.json()) as Record<string, unknown>
        expect(hiddenBody.duplicate).toBe(true)
        expect(hiddenBody.private).toBe(true)
        expect(hiddenBody.id).toBe('')
        expect(JSON.stringify(hiddenBody)).not.toContain(secretTitle)
        expect(JSON.stringify(hiddenBody)).not.toContain(created.id)

        const visible = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'X-MF-Private': '1' },
                body: JSON.stringify({ url: 'https://e1-private.example/ledger', title: '可见重复' }),
            })
        ).json()) as { id: string; duplicate: boolean; title: string; private?: boolean }
        expect(visible.duplicate).toBe(true)
        expect(visible.id).toBe(created.id)
        expect(visible.title).toBe(secretTitle)
        expect(visible.private).toBeUndefined()

        // 未创建第二条（/bookmarks 契约为数组）
        const list = (await (
            await env.app.request('/api/v1/bookmarks?limit=100', { headers: { 'X-MF-Private': '1' } })
        ).json()) as { url_raw: string }[]
        expect(list.filter(b => b.url_raw.includes('e1-private.example/ledger')).length).toBe(1)

        // 已转资料 + 私密：隐藏态仍不回传真实标题/ID
        env.store.db
            .prepare('UPDATE bookmarks SET materialized_at = ? WHERE id = ?')
            .run(new Date().toISOString(), created.id)
        const matHidden = (await (
            await env.app.request('/api/v1/bookmarks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ url: 'https://e1-private.example/ledger', title: '资料重复' }),
            })
        ).json()) as Record<string, unknown>
        expect(matHidden.duplicate).toBe(true)
        expect(matHidden.private).toBe(true)
        expect(matHidden.materialized).toBe(true)
        expect(matHidden.id).toBe('')
        expect(JSON.stringify(matHidden)).not.toContain(secretTitle)
        expect(matHidden.title).toBe('已在资料库')
    })
})

it.each(['remove', 'keep'])('指定目录收藏媒体时响应与 D101 落库状态一致（%s）', async policy => {
    env = makeEnv()
    env.store.setPref('material_bookmark_policy', policy)
    const folder = env.store.createFolder('学习专注', null, 'user', false)
    const res = await env.app.request('/api/v1/bookmarks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            url: 'https://www.youtube.com/watch?v=study-lofi',
            title: '学习时听的 Lo-Fi 直播',
            folderId: folder.id,
            userChoice: true,
        }),
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { id: string; folder_id: string; materialized?: boolean }
    const saved = env.store.getBookmark(body.id)!
    expect(env.store.getActiveMaterialByBookmark(body.id)).toBeTruthy()
    expect(!!saved.materialized_at).toBe(policy === 'remove')
    expect(body.folder_id).toBe(saved.folder_id)
    expect(!!body.materialized).toBe(!!saved.materialized_at)
    if (policy === 'keep') expect(saved.folder_id).toBe(folder.id)
})
