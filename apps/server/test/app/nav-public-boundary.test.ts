/**
 * D134 回归：公开导航站边界（红线④服务端强制）+ 导入 scheme 闸 + 公开页 CSP。
 * 此前：收纳盒永不公开只靠 web 过滤（API 直调可公开）；customCards 任意 URL 原样渲染
 * （javascript: href 存储型 XSS 向量）；/s/ 无 CSP；/import/json 不校验 scheme。
 */
import { afterEach, describe, expect, it } from 'vitest'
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

async function seedInboxBookmark(): Promise<{ inboxId: string; bmId: string }> {
    const inbox = (await (await post('/api/v1/inbox/setup', {})).json()) as { id: string }
    const bm = (await (
        await post('/api/v1/bookmarks', { url: 'https://inbox-item.example/a', title: '盒内条目', folderId: inbox.id })
    ).json()) as { id: string }
    return { inboxId: inbox.id, bmId: bm.id }
}

async function seedPublicSite(): Promise<{ slug: string; folderId: string }> {
    const folder = (await (await post('/api/v1/folders', { name: '公开目录' })).json()) as { id: string }
    await post('/api/v1/bookmarks', { url: 'https://public.example/a', title: '公开条目', folderId: folder.id })
    const pub = (await (
        await post('/api/v1/nav/publish', { title: '测试站', folderIds: [folder.id] })
    ).json()) as { slug: string }
    return { slug: pub.slug, folderId: folder.id }
}

describe('D134：收纳盒永不公开（服务端强制）', () => {
    it('发布收纳盒目录 → 400 inbox_not_publishable', async () => {
        env = makeEnv()
        const { inboxId } = await seedInboxBookmark()
        const res = await post('/api/v1/nav/publish', { folderIds: [inboxId] })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('inbox_not_publishable')
    })

    it('按书签 ID 发布盒内条目 → 同样拒绝', async () => {
        env = makeEnv()
        const { bmId } = await seedInboxBookmark()
        const res = await post('/api/v1/nav/publish', { bookmarkIds: [bmId] })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('inbox_not_publishable')
    })

    it('存量发布集合含盒内条目：展开与公开渲染都排除（纵深防御）', async () => {
        env = makeEnv()
        const { slug } = await seedPublicSite()
        const { bmId } = await seedInboxBookmark()
        // 模拟存量/绕过：直接写发布集合关联表
        env.store.db.prepare('INSERT INTO nav_site_bookmark (slug, bookmark_id) VALUES (?,?)').run(slug, bmId)
        const items = env.store.navSiteItems(slug)
        expect(items.some(i => i.id === bmId)).toBe(false)
        const page = await env.app.request(`/s/${slug}`)
        const html = await page.text()
        expect(html).not.toContain('inbox-item.example')
        expect(html).toContain('public.example')
    })
})

describe('D134：customCards scheme 白名单 + 公开页 CSP', () => {
    it('PATCH config 带 javascript: 卡 → 400 invalid_nav_config（D164 统一校验收口）', async () => {
        env = makeEnv()
        const { slug } = await seedPublicSite()
        const res = await env.app.request(`/api/v1/nav/sites/${slug}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ config: { customCards: [{ title: 'x', url: 'javascript:alert(1)' }] } }),
        })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: string }).error).toBe('invalid_nav_config')
    })

    it('合法 http 卡通过；渲染侧对存量坏 config 仍过滤（纵深防御）', async () => {
        env = makeEnv()
        const { slug } = await seedPublicSite()
        const ok = await env.app.request(`/api/v1/nav/sites/${slug}`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ config: { customCards: [{ title: '合法', url: 'https://ok.example/' }] } }),
        })
        expect(ok.status).toBe(200)
        // 绕过路由直写存量坏 config：渲染必须过滤
        env.store.setNavSiteConfig(slug, {
            customCards: [
                { title: '坏卡', url: 'javascript:alert(1)' },
                { title: '好卡', url: 'https://ok.example/' },
            ],
        })
        const html = await (await env.app.request(`/s/${slug}`)).text()
        expect(html).not.toContain('javascript:')
        expect(html).toContain('https://ok.example/')
    })

    it('公开页带 CSP（外部脚本/插件/base 劫持被禁）', async () => {
        env = makeEnv()
        const { slug } = await seedPublicSite()
        const res = await env.app.request(`/s/${slug}`)
        const csp = res.headers.get('content-security-policy') ?? ''
        expect(csp).toContain("object-src 'none'")
        expect(csp).toContain("base-uri 'none'")
        expect(csp).toContain("script-src 'self' 'unsafe-inline'")
    })
})

describe('D134：/import/json scheme 闸', () => {
    it('javascript:/data: URL 拒绝入库并计数，http 正常回灌', async () => {
        env = makeEnv()
        const folder = (await (await post('/api/v1/folders', { name: '回灌目录' })).json()) as { id: string }
        const mk = (id: string, url: string) => ({
            id,
            folder_id: folder.id,
            url_raw: url,
            url_canonical: url,
            title: id,
            added_at: new Date().toISOString(),
        })
        const res = await post('/api/v1/import/json', {
            folders: [{ id: folder.id, parent_id: null, name: '回灌目录' }],
            bookmarks: [
                mk('bm-ok', 'https://ok.example/a'),
                mk('bm-js', 'javascript:alert(1)'),
                mk('bm-data', 'data:text/html,<script>1</script>'),
            ],
        })
        const body = (await res.json()) as { restored: number; skipped: number; invalid_urls: number }
        expect(body.restored).toBe(1)
        expect(body.invalid_urls).toBe(2)
        expect(env.store.getBookmark('bm-js')).toBeUndefined()
    })
})

describe('D134：反代终止 TLS 时导航凭证 cookie 带 Secure', () => {
    it('MF_TRUST_PROXY=1 + X-Forwarded-Proto https → Secure', async () => {
        const saved = process.env.MF_TRUST_PROXY
        process.env.MF_TRUST_PROXY = '1'
        try {
            env = makeEnv()
            const folder = (await (await post('/api/v1/folders', { name: '密码站目录' })).json()) as { id: string }
            await post('/api/v1/bookmarks', { url: 'https://pw.example/a', title: 'a', folderId: folder.id })
            const pub = (await (
                await post('/api/v1/nav/publish', { folderIds: [folder.id], password: 'site-password-1' })
            ).json()) as { slug: string }
            const res = await env.app.request(`/s/${pub.slug}/auth`, {
                method: 'POST',
                headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' },
                body: 'password=site-password-1',
            })
            expect(res.status).toBe(303)
            expect(res.headers.get('set-cookie') ?? '').toContain('Secure')
        } finally {
            if (saved === undefined) delete process.env.MF_TRUST_PROXY
            else process.env.MF_TRUST_PROXY = saved
        }
    })
})
