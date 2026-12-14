/**
 * D170 公开范围反转回归：全部目录（默认公开、显式排除）+ 指定目录（D23 原语义不变）。
 * 锁住：全部目录模式下私密 / 归档 / 已转资料 / 收纳盒 / 「私人收藏」（含未标私密的）永不公开；
 * 不公开的目录连子树；范围是活的（新建目录自动公开）；预览与发布同一口径；
 * 两种模式来回切换范围行不残留；非法范围拒绝且不留站点壳。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { PRIVATE_FOLDER_NAME } from '@mf/shared'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

const post = (path: string, body: unknown) =>
    env!.app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

async function folder(name: string, parentId?: string): Promise<{ id: string }> {
    const res = await post('/api/v1/folders', { name, parentId })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

async function bookmark(url: string, title: string, folderId: string): Promise<{ id: string }> {
    const res = await post('/api/v1/bookmarks', { url, title, folderId })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

async function inboxWithBookmark(): Promise<void> {
    const inbox = (await (await post('/api/v1/inbox/setup', {})).json()) as { id: string }
    await bookmark('https://inbox.example/a', '盒内条目', inbox.id)
}

const markPrivate = (id: string) => env!.store.db.prepare('UPDATE bookmarks SET is_private = 1 WHERE id = ?').run(id)

interface SiteDetail {
    scope: { mode: string; folderIds: string[]; bookmarkIds: string[]; excludeFolderIds: string[] }
    itemCount: number
}

const detail = async (slug: string): Promise<SiteDetail> =>
    (await (await env!.app.request(`/api/v1/nav/sites/${slug}`)).json()) as SiteDetail

const publicPage = async (slug: string): Promise<string> => {
    const res = await env!.app.request(`/s/${slug}`)
    expect(res.status).toBe(200)
    return await res.text()
}

/** 新建发布：201 */
async function publish(body: Record<string, unknown>): Promise<{ slug: string; itemCount: number }> {
    const res = await post('/api/v1/nav/publish', body)
    expect(res.status).toBe(201)
    return (await res.json()) as { slug: string; itemCount: number }
}

async function preview(body: Record<string, unknown>): Promise<{ itemCount: number; groupCount: number; sensitiveCount: number }> {
    const res = await post('/api/v1/nav/scope/preview', body)
    expect(res.status).toBe(200)
    return (await res.json()) as { itemCount: number; groupCount: number; sensitiveCount: number }
}

const scopeRows = (slug: string) => ({
    folders: (env!.store.db.prepare('SELECT COUNT(*) AS c FROM nav_site_folder WHERE slug = ?').get(slug) as { c: number })
        .c,
    bookmarks: (
        env!.store.db.prepare('SELECT COUNT(*) AS c FROM nav_site_bookmark WHERE slug = ?').get(slug) as {
            c: number
        }
    ).c,
    excluded: (
        env!.store.db
            .prepare('SELECT COUNT(*) AS c FROM nav_site_excluded_folder WHERE slug = ?')
            .get(slug) as { c: number }
    ).c,
})

const siteCount = async (): Promise<number> =>
    ((await (await env!.app.request('/api/v1/nav/sites')).json()) as unknown[]).length

describe('D170：全部目录模式——默认公开、隐私固定不公开', () => {
    it('各目录非私密书签公开；私密 / 归档 / 已转资料 / 收纳盒 / 私人收藏（含未标私密的）不出现', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        const design = await folder('设计灵感')
        await bookmark('https://dev.example/a', '开发条目甲', dev.id)
        await bookmark('https://dev.example/b', '开发条目乙', dev.id)
        await bookmark('https://design.example/a', '设计条目', design.id)
        const priv = await bookmark('https://dev.example/private', '私密条目', dev.id)
        const archived = await bookmark('https://dev.example/archived', '归档条目', dev.id)
        const soft = await bookmark('https://dev.example/soft', '软归档条目', dev.id)
        const material = await bookmark('https://dev.example/material', '已转资料条目', dev.id)
        const db = env.store.db
        markPrivate(priv.id)
        db.prepare("UPDATE bookmarks SET status = 'archived' WHERE id = ?").run(archived.id)
        db.prepare('UPDATE bookmarks SET archived_into = ? WHERE id = ?').run('https://dev.example/a', soft.id)
        db.prepare('UPDATE bookmarks SET materialized_at = ? WHERE id = ?').run(new Date().toISOString(), material.id)
        await inboxWithBookmark()
        const privateFolder = await folder(PRIVATE_FOLDER_NAME)
        await bookmark('https://private-folder.example/a', '私人收藏未标私密条目', privateFolder.id)

        const { slug, itemCount } = await publish({ scopeMode: 'all' })
        expect(itemCount).toBe(3)
        const html = await publicPage(slug)
        for (const title of ['开发条目甲', '开发条目乙', '设计条目']) expect(html).toContain(title)
        for (const title of [
            '私密条目',
            '归档条目',
            '软归档条目',
            '已转资料条目',
            '盒内条目',
            '私人收藏未标私密条目',
        ]) {
            expect(html).not.toContain(title)
        }
        expect((await detail(slug)).scope).toEqual({ mode: 'all', folderIds: [], bookmarkIds: [], excludeFolderIds: [] })
    })

    it('不公开的目录连子目录一起排除；详情回显 excludeFolderIds', async () => {
        env = makeEnv()
        const parent = await folder('影音娱乐')
        const child = await folder('电影', parent.id)
        const keep = await folder('开发工具')
        await bookmark('https://p.example/a', '影音条目', parent.id)
        await bookmark('https://c.example/a', '电影条目', child.id)
        await bookmark('https://k.example/a', '开发条目', keep.id)

        const { slug, itemCount } = await publish({ scopeMode: 'all', excludeFolderIds: [parent.id] })
        expect(itemCount).toBe(1)
        const html = await publicPage(slug)
        expect(html).toContain('开发条目')
        expect(html).not.toContain('影音条目')
        expect(html).not.toContain('电影条目')
        const d = await detail(slug)
        expect(d.scope.mode).toBe('all')
        expect(d.scope.excludeFolderIds).toEqual([parent.id])
        expect(d.itemCount).toBe(1)
    })

    it('范围是活的：发布后新建目录、新增书签自动公开；之后把该目录设为不公开则消失', async () => {
        env = makeEnv()
        const first = await folder('初始目录')
        await bookmark('https://first.example/a', '初始条目', first.id)
        const { slug } = await publish({ scopeMode: 'all' })

        const created = await folder('之后新建')
        await bookmark('https://new.example/a', '发布后新增', created.id)
        expect(await publicPage(slug)).toContain('发布后新增')

        const again = await post('/api/v1/nav/publish', { slug, scopeMode: 'all', excludeFolderIds: [created.id] })
        expect(again.status).toBe(200)
        const html = await publicPage(slug)
        expect(html).not.toContain('发布后新增')
        expect(html).toContain('初始条目')
    })

    it('指定目录模式显式选「私人收藏」仍可发布（现状不变）', async () => {
        env = makeEnv()
        const privateFolder = await folder(PRIVATE_FOLDER_NAME)
        await bookmark('https://pf.example/a', '私人收藏条目', privateFolder.id)

        const { slug, itemCount } = await publish({ folderIds: [privateFolder.id] })
        expect(itemCount).toBe(1)
        expect(await publicPage(slug)).toContain('私人收藏条目')
    })
})

describe('D170：范围写入、回显与拒绝', () => {
    it('存量语义不变：不带 scopeMode 仍是显式集合，空集合照旧拒绝', async () => {
        env = makeEnv()
        const a = await folder('甲目录')
        const b = await folder('乙目录')
        await bookmark('https://a.example/1', '甲条目', a.id)
        await bookmark('https://b.example/1', '乙条目', b.id)

        const empty = await post('/api/v1/nav/publish', {})
        expect(empty.status).toBe(400)
        const err = (await empty.json()) as { error: string; hint: string }
        expect(err.error).toBe('empty_publication_scope')
        expect(err.hint).toBe('发布前必须显式选择书签或目录')

        const { slug } = await publish({ folderIds: [a.id] })
        expect((await detail(slug)).scope.mode).toBe('custom')
        const html = await publicPage(slug)
        expect(html).toContain('甲条目')
        expect(html).not.toContain('乙条目')
    })

    it('全部被排除或无可公开书签 → 400 empty_publication_scope，hint 如实，不留站点壳', async () => {
        env = makeEnv()
        const only = await folder('唯一目录')
        await bookmark('https://only.example/a', '唯一条目', only.id)

        const res = await post('/api/v1/nav/publish', { scopeMode: 'all', excludeFolderIds: [only.id] })
        expect(res.status).toBe(400)
        const err = (await res.json()) as { error: string; hint: string }
        expect(err.error).toBe('empty_publication_scope')
        expect(err.hint).toContain('没有可公开的书签')
        expect(await siteCount()).toBe(0)
    })

    it('scopeMode 非法 / 数组字段非字符串数组 → 400 invalid_scope，不留站点壳', async () => {
        env = makeEnv()
        const f = await folder('目录')
        await bookmark('https://f.example/a', '条目', f.id)

        for (const body of [
            { scopeMode: 'everything' },
            { scopeMode: 'all', excludeFolderIds: 'x' },
            { scopeMode: 'all', excludeFolderIds: [1] },
            { folderIds: 'x' },
        ]) {
            const res = await post('/api/v1/nav/publish', body)
            expect(res.status).toBe(400)
            expect(((await res.json()) as { error: string }).error).toBe('invalid_scope')
        }
        expect(await siteCount()).toBe(0)
    })

    it('两种模式来回切换范围行不残留；PATCH 改不了范围；DELETE 连排除行清掉', async () => {
        env = makeEnv()
        const hidden = await folder('不公开目录')
        const shown = await folder('公开目录')
        await bookmark('https://h.example/a', '不公开条目', hidden.id)
        await bookmark('https://s.example/a', '公开条目', shown.id)

        const { slug } = await publish({ scopeMode: 'all', excludeFolderIds: [hidden.id] })
        expect(scopeRows(slug)).toEqual({ folders: 0, bookmarks: 0, excluded: 1 })

        // PATCH 只管标题 / 模板 / 密码 / config：带了范围字段也不生效
        const patched = await env.app.request(`/api/v1/nav/sites/${slug}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ title: '改名', scopeMode: 'custom', folderIds: [hidden.id] }),
        })
        expect(patched.status).toBe(200)
        expect((await detail(slug)).scope.mode).toBe('all')
        expect(await publicPage(slug)).not.toContain('不公开条目')

        // 切到指定目录：排除行清空、集合行写入
        const toCustom = await post('/api/v1/nav/publish', { slug, scopeMode: 'custom', folderIds: [shown.id] })
        expect(toCustom.status).toBe(200)
        expect(scopeRows(slug)).toEqual({ folders: 1, bookmarks: 0, excluded: 0 })
        expect((await detail(slug)).scope.mode).toBe('custom')

        // 切回全部目录：集合行清空；请求里夹带的 folderIds 被忽略
        const toAll = await post('/api/v1/nav/publish', {
            slug,
            scopeMode: 'all',
            folderIds: [shown.id],
            excludeFolderIds: [hidden.id],
        })
        expect(toAll.status).toBe(200)
        expect(scopeRows(slug)).toEqual({ folders: 0, bookmarks: 0, excluded: 1 })

        const deleted = await env.app.request(`/api/v1/nav/sites/${slug}`, { method: 'DELETE' })
        expect(deleted.status).toBe(200)
        expect(scopeRows(slug)).toEqual({ folders: 0, bookmarks: 0, excluded: 0 })
    })
})

describe('D170：范围预览与发布同一口径', () => {
    it('两种模式的预览条数 = 实际发布条数；敏感词计数只算范围内未标私密的条目（内置 + 用户词表）', async () => {
        env = makeEnv()
        const a = await folder('甲目录')
        const b = await folder('乙目录')
        await bookmark('https://a.example/1', '甲一', a.id)
        await bookmark('https://a.example/2', '甲二', a.id)
        const priv = await bookmark('https://a.example/p', '甲私密', a.id)
        markPrivate(priv.id)
        await bookmark('https://porn.example/x', '甲敏感', a.id)
        const privSensitive = await bookmark('https://porn.example/y', '甲敏感且私密', a.id)
        markPrivate(privSensitive.id)
        await bookmark('https://custom.example/x', '乙用户词', b.id)

        expect(await preview({ scopeMode: 'all' })).toEqual({ itemCount: 4, groupCount: 2, sensitiveCount: 1 })
        expect((await publish({ scopeMode: 'all' })).itemCount).toBe(4)

        // 悬空 id 不计（与发布的「引用存在」过滤同结果）
        expect((await preview({ folderIds: [b.id, 'missing'] })).itemCount).toBe(1)
        // 排除甲目录后敏感条目随之离开范围
        expect(await preview({ scopeMode: 'all', excludeFolderIds: [a.id] })).toEqual({
            itemCount: 1,
            groupCount: 1,
            sensitiveCount: 0,
        })

        // 用户词表即时生效（与出网闸同一份快照）
        const added = await post('/api/v1/sensitive/words', { pattern: 'custom.example' })
        expect(added.status).toBe(200)
        expect((await preview({ folderIds: [b.id] })).sensitiveCount).toBe(1)
    })

    it('非法范围 → 400 invalid_scope（与发布同一道闸）', async () => {
        env = makeEnv()
        const res = await post('/api/v1/nav/scope/preview', { scopeMode: 'nope' })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('invalid_scope')
    })
})

describe('D170：迁移 v35', () => {
    it('scope_mode 默认 custom、排除表就位——存量形态的站点行读出来仍是显式集合', () => {
        env = makeEnv()
        const cols = env.store.db.prepare('PRAGMA table_info(nav_site)').all() as Array<{
            name: string
            dflt_value: string | null
        }>
        expect(cols.find(c => c.name === 'scope_mode')?.dflt_value).toBe("'custom'")
        const table = env.store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'nav_site_excluded_folder'")
            .get()
        expect(table).toBeTruthy()

        // 存量形态的 INSERT（不带 scope_mode，即 v34 及之前写下的行）
        env.store.saveNavSite('legacyscope1', '存量站点')
        expect(env.store.navSiteScope('legacyscope1')).toEqual({
            mode: 'custom',
            folderIds: [],
            bookmarkIds: [],
            excludeFolderIds: [],
        })
    })
})
