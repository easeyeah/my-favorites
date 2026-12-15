/**
 * D171 发布前预览回归：POST /nav/preview 与公开页同一渲染器、同一范围求值。
 * 锁「预览 = 发布后的样子」：卡片集合与主题色两处一致；排除目录 / 私密 / 收纳盒 /
 * 「私人收藏」（含未标私密）一致地缺席；预览纯渲染不落库（站点状态 / revision / 范围行不变）；
 * 无站点也可预览且带发布页同形的搜索框；非法范围 / 非法 config 与发布同契约 400。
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

async function folder(name: string): Promise<{ id: string }> {
    const res = await post('/api/v1/folders', { name })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

async function bookmark(url: string, title: string, folderId: string): Promise<{ id: string }> {
    const res = await post('/api/v1/bookmarks', { url, title, folderId })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

/** 预览出完整 HTML（内容断言失败时至少先把状态码问题暴露出来） */
async function previewHtml(body: Record<string, unknown>): Promise<string> {
    const res = await post('/api/v1/nav/preview', body)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    return await res.text()
}

const hrefs = (html: string): string[] => [...html.matchAll(/href="(https?:\/\/[^"]+)"/g)].map(m => m[1]!)

async function publish(body: Record<string, unknown>): Promise<string> {
    const res = await post('/api/v1/nav/publish', body)
    expect(res.status).toBe(201)
    return ((await res.json()) as { slug: string }).slug
}

async function publicPage(slug: string): Promise<string> {
    const res = await env!.app.request(`/s/${slug}`)
    expect(res.status).toBe(200)
    return await res.text()
}

describe('D171：POST /nav/preview（发布前预览）', () => {
    it('与发布后的公开页同一渲染：卡片集合与主题色一致', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        await bookmark('https://dev.example/a', '开发条目甲', dev.id)
        await bookmark('https://dev.example/b', '开发条目乙', dev.id)
        const cfg = { themeColor: '#2563eb' }
        const html = await previewHtml({ scopeMode: 'all', config: cfg })
        const slug = await publish({ scopeMode: 'all', config: cfg })
        const page = await publicPage(slug)
        expect(hrefs(html).sort()).toEqual(hrefs(page).sort())
        expect(html).toContain('--accent: #2563eb')
        expect(page).toContain('--accent: #2563eb')
    })

    it('排除目录 / 私密 / 收纳盒 / 「私人收藏」（含未标私密）在预览与发布页一致地缺席', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        const design = await folder('设计')
        await bookmark('https://dev.example/a', '开发条目', dev.id)
        await bookmark('https://design.example/a', '设计条目', design.id)
        const priv = await bookmark('https://dev.example/private', '私密条目', dev.id)
        env.store.db.prepare('UPDATE bookmarks SET is_private = 1 WHERE id = ?').run(priv.id)
        const inbox = (await (await post('/api/v1/inbox/setup', {})).json()) as { id: string }
        await bookmark('https://inbox.example/a', '盒内条目', inbox.id)
        const privateFolder = await folder(PRIVATE_FOLDER_NAME)
        await bookmark('https://pf.example/a', '私人收藏未标私密条目', privateFolder.id)

        const html = await previewHtml({ scopeMode: 'all' })
        expect(html).toContain('开发条目')
        // 全部目录模式：普通目录都公开；私密 / 收纳盒 / 「私人收藏」固定缺席
        for (const t of ['私密条目', '盒内条目', '私人收藏未标私密条目']) expect(html).not.toContain(t)
        const slug = await publish({ scopeMode: 'all' })
        const page = await publicPage(slug)
        for (const t of ['私密条目', '盒内条目', '私人收藏未标私密条目']) expect(page).not.toContain(t)

        // 排除目录连子树：预览与发布同一口径
        const htmlEx = await previewHtml({ scopeMode: 'all', excludeFolderIds: [design.id] })
        expect(htmlEx).toContain('开发条目')
        expect(htmlEx).not.toContain('设计条目')
        const slugEx = await publish({ scopeMode: 'all', excludeFolderIds: [design.id] })
        expect(await publicPage(slugEx)).not.toContain('设计条目')
    })

    it('预览纯渲染不落库：站点状态 / revision / 范围行不变；无站点也可预览且带发布页同形搜索框', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        await bookmark('https://dev.example/a', '开发条目', dev.id)
        // 还没有站点：照常预览，搜索框等与发布页同形（占位 slug 只作渲染上下文）
        const early = await previewHtml({ scopeMode: 'all' })
        expect(early).toContain('id="navsearch"')
        expect(early).toContain('开发条目')

        const slug = await publish({ scopeMode: 'all' })
        const detailOf = async (): Promise<unknown> =>
            JSON.parse(await (await env!.app.request(`/api/v1/nav/sites/${slug}`)).text())
        const before = await detailOf()
        const sitesBefore = ((await (await env!.app.request('/api/v1/nav/sites')).json()) as unknown[]).length
        const scopeRows = () =>
            env!.store.db
                .prepare(
                    'SELECT (SELECT COUNT(*) FROM nav_site_folder) + (SELECT COUNT(*) FROM nav_site_excluded_folder) AS c',
                )
                .get() as { c: number }
        const rowsBefore = scopeRows()

        await previewHtml({
            scopeMode: 'all',
            slug,
            title: '预览不该改的标题',
            template: 'cards',
            config: { themeColor: '#e5484d' },
        })

        expect(await detailOf()).toEqual(before)
        expect(((await (await env!.app.request('/api/v1/nav/sites')).json()) as unknown[]).length).toBe(sitesBefore)
        expect(scopeRows().c).toBe(rowsBefore.c)
    })

    it('非法范围 / 非法 config 与发布同契约：400 不渲染', async () => {
        env = makeEnv()
        const badScope = await post('/api/v1/nav/preview', { scopeMode: 'bogus' })
        expect(badScope.status).toBe(400)
        expect(((await badScope.json()) as { error: string }).error).toBe('invalid_scope')
        const badList = await post('/api/v1/nav/preview', { scopeMode: 'all', excludeFolderIds: 'x' })
        expect(badList.status).toBe(400)
        const badConfig = await post('/api/v1/nav/preview', { scopeMode: 'all', config: 'x' })
        expect(badConfig.status).toBe(400)
        expect(((await badConfig.json()) as { error: string }).error).toBe('invalid_nav_config')
    })

    it('config 生效：明暗与自定义卡片进入预览页；指定目录显式选「私人收藏」仍可预览（与发布一致）', async () => {
        env = makeEnv()
        const dev = await folder('开发')
        await bookmark('https://dev.example/a', '开发条目', dev.id)
        const html = await previewHtml({
            scopeMode: 'all',
            config: { themeMode: 'dark', customCards: [{ title: '置顶卡', url: 'https://pin.example' }] },
        })
        expect(html).toContain('data-theme="dark"')
        expect(html).toContain('置顶卡')
        expect(html).toContain('https://pin.example')

        const pf = await folder(PRIVATE_FOLDER_NAME)
        await bookmark('https://pf.example/a', '私人收藏条目', pf.id)
        const htmlPf = await previewHtml({ scopeMode: 'custom', folderIds: [pf.id] })
        expect(htmlPf).toContain('私人收藏条目')
        const slugPf = await publish({ scopeMode: 'custom', folderIds: [pf.id] })
        expect(await publicPage(slugPf)).toContain('私人收藏条目')
    })
})
