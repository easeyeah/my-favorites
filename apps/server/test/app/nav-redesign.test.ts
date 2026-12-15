/**
 * D164 导航站改版回归：版式基本件（常用行/锚点条/排序/开关全模板/递归发布/📸 真值）+
 * 搜索升级（即时过滤脚本/外搜引擎/语义融合 opt-in 与降级）+ 点击闭环（匿名上报/越界/限速）+
 * 个性主题（明暗三态/themeColor 白名单）+ 删除站点 + config 写侧校验。
 * 设计依据 docs/功能设计文档/导航站改版设计.md；回退验证先红后绿。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { resetRateLimits } from '../../src/security/security'

let env: TestEnv | undefined
beforeEach(() => resetRateLimits())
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

const patchSite = async (slug: string, body: unknown) =>
    env!.app.request(`/api/v1/nav/sites/${slug}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

async function createFolder(name: string, parentId?: string): Promise<{ id: string }> {
    const res = await post('/api/v1/folders', { name, parentId })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

async function createBookmark(url: string, title: string, folderId: string): Promise<{ id: string }> {
    const res = await post('/api/v1/bookmarks', { url, title, folderId })
    expect(res.status).toBe(201)
    return (await res.json()) as { id: string }
}

async function publishSite(body: Record<string, unknown>): Promise<{ slug: string; itemCount: number }> {
    const res = await post('/api/v1/nav/publish', body)
    expect(res.status).toBe(201)
    return (await res.json()) as { slug: string; itemCount: number }
}

const publicPage = async (slug: string): Promise<string> => {
    const res = await env!.app.request(`/s/${slug}`)
    expect(res.status).toBe(200)
    return await res.text()
}

async function setEmbedding(bookmarkId: string, vector: number[]): Promise<void> {
    env!.store.upsertCache({ bookmarkId, fetchedVia: 'semantic_index' })
    env!.store.db.prepare('UPDATE content_cache SET embedding = ? WHERE bookmark_id = ?').run(JSON.stringify(vector), bookmarkId)
}

// ---------- 切片 A：排序 / 递归 / 常用行 / 锚点条 / 📸 真值 / 开关联动 ----------

describe('D164 A3：组序与组内序配置化', () => {
    it('natural：B2 在 B10 前（D111 数值序）；alpha：B10 在 B2 前；click：有点击组在前', async () => {
        env = makeEnv()
        const f1 = await createFolder('B2 后端')
        const f2 = await createFolder('B10 前端')
        await createBookmark('https://b2.example/a', '后端条目', f1.id)
        await createBookmark('https://b10.example/a', '前端条目', f2.id)
        const { slug } = await publishSite({ folderIds: [f1.id, f2.id] })

        // 缺省 natural（D111 collator：数值 2 < 10）
        expect(await publicPage(slug)).toMatch(/B2 后端[\s\S]*B10 前端/)

        await patchSite(slug, { config: { groupSort: 'alpha' } })
        expect(await publicPage(slug)).toMatch(/B10 前端[\s\S]*B2 后端/)

        // click：给 B10 组的书签记点击 → B10 组提前（组内序缺省 alpha 不变）
        await patchSite(slug, { config: { groupSort: 'click' } })
        env!.store.recordBookmarkClick((await env!.store.listBookmarks({ folderId: f2.id }))[0]!.id)
        expect(await publicPage(slug)).toMatch(/B10 前端[\s\S]*B2 后端/)
    })

    it('itemSort=click：组内被点击条目前置；📌 常用（customCards）组恒排第一', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const a = await createBookmark('https://x.example/apple', '苹果', f.id)
        await createBookmark('https://x.example/banana', '香蕉', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        await patchSite(slug, {
            config: { itemSort: 'click', customCards: [{ title: 'GitHub', url: 'https://github.com' }] },
        })
        env!.store.recordBookmarkClick(a.id)
        const html = await publicPage(slug)
        expect(html).toMatch(/常用[\s\S]*开发[\s\S]*苹果[\s\S]*香蕉/)
    })
})

describe('D164 A5：发布范围递归子目录', () => {
    it('只选父目录：子目录书签进入公开集合，计数如实；发布后子目录新增即时可见', async () => {
        env = makeEnv()
        const parent = await createFolder('父目录')
        const child = await createFolder('子目录', parent.id)
        await createBookmark('https://parent.example/a', '直属条目', parent.id)
        await createBookmark('https://child.example/a', '子目录条目', child.id)
        const { slug, itemCount } = await publishSite({ folderIds: [parent.id] })
        expect(itemCount).toBe(2)
        let html = await publicPage(slug)
        expect(html).toContain('子目录条目')

        // 实时成员语义：发布后子目录新增书签无需重新发布
        await createBookmark('https://child.example/b', '发布后新增', child.id)
        html = await publicPage(slug)
        expect(html).toContain('发布后新增')
    })
})

describe('D164 A1/A2：常用行与锚点条', () => {
    it('showTopCards 缺省渲染常用行（零点击诚实标「最近添加」）；关闭则不渲染', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://top.example/a', '条目甲', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        expect(await publicPage(slug)).toContain('最近添加')
        await patchSite(slug, { config: { showTopCards: false } })
        const html = await publicPage(slug)
        expect(html).not.toContain('最近添加')
        expect(html).not.toContain('>常用</h2>')
    })

    it('有真实点击后常用行标「常用」；区块数不足 6 不渲染锚点条', async () => {
        env = makeEnv()
        const folderIds: string[] = []
        for (const name of ['一', '二', '三', '四']) {
            const f = await createFolder(`目录${name}`)
            await createBookmark(`https://p${name}.example/a`, `条目${name}`, f.id)
            folderIds.push(f.id)
        }
        const { slug } = await publishSite({ folderIds })
        // 4 组 + 常用行 = 5 个区块 < NAV_ANCHOR_MIN_GROUPS=6 → 无锚点条
        const html0 = await publicPage(slug)
        expect(html0).not.toContain('class="anchors"')
        expect(html0).toContain('最近添加') // 全零点击 → 诚实播种标签
        // 任一条目获得点击后，常用行标签切为「常用」
        env!.store.recordBookmarkClick((await env!.store.listBookmarks({ folderId: folderIds[0]! }))[0]!.id)
        expect(await publicPage(slug)).toContain('>常用</h2>')
    })

    it('6 个分组渲染锚点条且 chips 与 section id 对应（常用行占 g0，chips 从 g1 起）', async () => {
        env = makeEnv()
        const folderIds: string[] = []
        for (let i = 1; i <= 6; i++) {
            const f = await createFolder(`分组${i}`)
            await createBookmark(`https://g${i}.example/a`, `条目${i}`, f.id)
            folderIds.push(f.id)
        }
        const { slug } = await publishSite({ folderIds })
        const html = await publicPage(slug)
        expect(html).toContain('class="anchors"')
        expect(html).toContain('href="#g1"')
        expect(html).toContain('id="g6"')
    })
})

describe('D164 A4/A6：📸 真值与 dead 视觉全模板', () => {
    it('dead 且有快照 → 📸 徽章；dead 无快照 → 只有虚线卡无徽章（修假徽章）', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const withSnap = await createBookmark('https://snap.example/a', '有快照死链', f.id)
        const noSnap = await createBookmark('https://nosnap.example/a', '无快照死链', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        env!.store.db.prepare("UPDATE bookmarks SET status = 'dead' WHERE id IN (?, ?)").run(withSnap.id, noSnap.id)
        env!.store.insertSnapshot('snap-1', withSnap.id, '/tmp/x.mhtml', 100)
        const html = await publicPage(slug)
        expect(html).toContain('</svg> 有快照')
        expect(html).toContain('data-dead="1" title="原页已失效"')
        // 无快照死链不出现徽章。常用行 + 分组网格各渲染一份卡片 → 每条死链出现 2 次；
        // 若徽章仍是「dead 即显」的假徽章，坏数据下会是 4
        const deadCards = html.split('data-dead="1"').length - 1
        const badges = html.split('</svg> 有快照').length - 1
        expect(deadCards).toBe(4)
        expect(badges).toBe(2)
    })

    it('书签速查把摘要移入悬停说明，关掉后仅提示域名', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const bm = await createBookmark('https://sum.example/article', '有摘要条目', f.id)
        env!.store.upsertCache({ bookmarkId: bm.id, l1Summary: '这是 L1 摘要内容', fetchedVia: 'test' })
        const { slug } = await publishSite({ folderIds: [f.id], template: 'cards' })
        expect(await publicPage(slug)).toContain('title="有摘要条目 · 这是 L1 摘要内容"')
        await patchSite(slug, { config: { showSummary: false } })
        const html = await publicPage(slug)
        expect(html).not.toContain('这是 L1 摘要内容')
        expect(html).toContain('title="有摘要条目 · sum.example"')
    })
})

// ---------- 切片 D：主题三态 / themeColor 白名单 ----------

describe('D164 D1：主题三态与 themeColor 收口', () => {
    it('themeMode 三态注入 data-theme；缺省 system；非法 themeColor 回落默认色', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://theme.example/a', '主题条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        expect(await publicPage(slug)).toContain('data-theme="system"')

        await patchSite(slug, { config: { themeMode: 'dark', themeColor: '#059669' } })
        let html = await publicPage(slug)
        expect(html).toContain('data-theme="dark"')
        expect(html).toContain('--accent: #059669')

        // 非法 themeColor：写侧 400（config 整体替换语义下保持原值），渲染回落用存量坏数据验证
        const rejected = await patchSite(slug, { config: { themeMode: 'light', themeColor: 'not-a-color' } })
        expect(rejected.status).toBe(400)
        html = await publicPage(slug)
        expect(html).toContain('data-theme="dark"')
        // 存量坏 config（模拟直写库）：渲染侧白名单回落默认色（纵深防御）
        env!.store.setNavSiteConfig(slug, { themeMode: 'light', themeColor: 'not-a-color' })
        html = await publicPage(slug)
        expect(html).toContain('data-theme="light"')
        expect(html).not.toContain('not-a-color')
        expect(html).toContain('--accent: #4f6ef7')
    })
})

// ---------- 切片 B：外搜引擎 / 即时过滤 / 语义融合 ----------

describe('D164 B：搜索升级', () => {
    it('搜索框渲染引擎 select（缺省必应）与 form GET 降级；config 可换默认引擎', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://search.example/a', '搜索条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        let html = await publicPage(slug)
        expect(html).toContain('method="get"')
        expect(html).toContain('value="bing" selected')
        expect(html).toContain('data-bid=')
        await patchSite(slug, { config: { searchEngine: 'duckduckgo' } })
        html = await publicPage(slug)
        expect(html).toContain('value="duckduckgo" selected')
    })

    it('语义关闭：纯关键词模式，语义独有条目不出现', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://kw.example/repo', 'github 仓库', f.id)
        const sem = await createBookmark('https://sem.example/platform', '代码托管平台', f.id)
        await setEmbedding(sem.id, [0.99, 0.1])
        const { slug } = await publishSite({ folderIds: [f.id] })
        const res = await env!.app.request(`/s/${slug}/search?q=${encodeURIComponent('仓库')}`)
        const html = await res.text()
        expect(html).toContain('github 仓库')
        expect(html).not.toContain('代码托管平台')
        expect(html).toContain('关键词匹配')
        expect(html).not.toContain('关键词 + 语义')
    })

    it('语义开启 + embedding 可用：关键词命中的第一梯队保序，语义独有条目进第二梯队，模式如实标注', async () => {
        env = makeEnv(null, false, {
            embedClient: {
                embeddings: async (text: string) => (text.includes('仓库') ? [1, 0] : [0, 1]),
            } as unknown as import('@mf/ai/llm-client').LlmClient,
        })
        const f = await createFolder('开发')
        await createBookmark('https://kw.example/repo', 'github 仓库', f.id)
        const sem = await createBookmark('https://sem.example/platform', '代码托管平台', f.id)
        await setEmbedding(sem.id, [0.99, 0.1])
        const { slug } = await publishSite({ folderIds: [f.id] })
        await patchSite(slug, { config: { semanticSearch: true } })
        const res = await env!.app.request(`/s/${slug}/search?q=${encodeURIComponent('仓库')}`)
        const html = await res.text()
        expect(html).toContain('github 仓库')
        expect(html).toContain('代码托管平台')
        expect(html.indexOf('github 仓库')).toBeLessThan(html.indexOf('代码托管平台'))
        expect(html).toContain('关键词 + 语义排序')
    })

    it('语义开启但未配 embedding：如实降级关键词', async () => {
        env = makeEnv(null) // 无 embedClient
        const f = await createFolder('开发')
        await createBookmark('https://kw.example/repo', 'github 仓库', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        await patchSite(slug, { config: { semanticSearch: true } })
        const html = await (await env!.app.request(`/s/${slug}/search?q=仓库`)).text()
        expect(html).toContain('关键词匹配')
        expect(html).toContain('github 仓库')
    })

    it('搜索页渲染外搜兜底链接（引擎随 config）', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://kw.example/repo', 'github 仓库', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        const html = await (await env!.app.request(`/s/${slug}/search?q=${encodeURIComponent('仓库')}`)).text()
        expect(html).toContain('https://www.bing.com/search?q=')
        await patchSite(slug, { config: { searchEngine: 'baidu' } })
        const html2 = await (await env!.app.request(`/s/${slug}/search?q=${encodeURIComponent('仓库')}`)).text()
        expect(html2).toContain('https://www.baidu.com/s?wd=')
    })
})

// ---------- 切片 C：点击闭环 ----------

describe('D164 C：公开点击上报', () => {
    it('集合内点击入账（+1 且回显热度）；集合外 id 404 不泄露存在性', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const bm = await createBookmark('https://click.example/a', '点击条目', f.id)
        const outsider = await createBookmark('https://outside.example/a', '集合外条目', await createFolder('未发布').then(r => r.id))
        const { slug } = await publishSite({ folderIds: [f.id] })

        const ok = await post(`/s/${slug}/click`, { bookmarkId: bm.id })
        expect(ok.status).toBe(200)
        expect(((await ok.json()) as { ok: boolean }).ok).toBe(true)
        expect(env!.store.bookmarkClickCounts([bm.id]).get(bm.id)).toBe(1)

        const detail = (await (await env!.app.request(`/api/v1/nav/sites/${slug}`)).json()) as { clicks: number }
        expect(detail.clicks).toBe(1)

        const outside = await post(`/s/${slug}/click`, { bookmarkId: outsider.id })
        expect(outside.status).toBe(404)
        expect(((await outside.json()) as { error: string }).error).toBe('not_in_scope')
    })

    it('密码站未授权点击 → 401', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const bm = await createBookmark('https://pw.example/a', '密码站条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id], password: 'secret123' })
        const res = await post(`/s/${slug}/click`, { bookmarkId: bm.id })
        expect(res.status).toBe(401)
    })

    it('限速：NAV_CLICK_RATE=120/60s，第 121 次 429', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        const bm = await createBookmark('https://rate.example/a', '限速条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        let last = 200
        for (let i = 0; i < 121; i++) {
            last = (await post(`/s/${slug}/click`, { bookmarkId: bm.id })).status
        }
        expect(last).toBe(429)
        // 限速兜底：被拒的多余计数不计入
        expect(env!.store.bookmarkClickCounts([bm.id]).get(bm.id)).toBe(120)
    })

    it('语义搜索限速：NAV_SEMANTIC_RATE=10/60s，超限降级关键词不报错', async () => {
        env = makeEnv(null, false, {
            embedClient: {
                embeddings: async () => [1, 0],
            } as unknown as import('@mf/ai/llm-client').LlmClient,
        })
        const f = await createFolder('开发')
        await createBookmark('https://semrate.example/a', 'github 仓库', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        await patchSite(slug, { config: { semanticSearch: true } })
        let lastHtml = ''
        for (let i = 0; i < 12; i++) {
            lastHtml = await (await env!.app.request(`/s/${slug}/search?q=${encodeURIComponent('仓库')}`)).text()
        }
        expect(lastHtml).toContain('关键词匹配') // 限速后不再走语义（降级如实，非假报语义）
        expect(lastHtml).toContain('github 仓库')
    })
})

// ---------- 切片 A6：删除站点 + config 写侧校验 ----------

describe('D164 A6：删除站点', () => {
    it('DELETE 清站点行与发布集合，slug 索引删除 → 公开页 404；审计 nav.deleted', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://del.example/a', '待删条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        const del = await env!.app.request(`/api/v1/nav/sites/${slug}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        // 公开页立即失效（默认上下文查不到站点）
        expect((await env!.app.request(`/s/${slug}`)).status).toBe(404)
        // 管理面详情同样 404；集合行已清（重建同 slug 不可能——slug 随机，这里直接查表）
        expect((await env!.app.request(`/api/v1/nav/sites/${slug}`)).status).toBe(404)
        expect(env!.store.db.prepare('SELECT COUNT(*) AS n FROM nav_site_folder WHERE slug = ?').get(slug)).toEqual({ n: 0 })
        const auditRes = await env!.app.request('/api/v1/audit?limit=100')
        const events = ((await auditRes.json()) as { events: Array<{ kind: string }> }).events
        expect(events.some(e => e.kind === 'nav.deleted')).toBe(true)
    })

    it('不存在的 slug DELETE → 404', async () => {
        env = makeEnv()
        const res = await env!.app.request('/api/v1/nav/sites/nope123456', { method: 'DELETE' })
        expect(res.status).toBe(404)
    })
})

describe('D164：config 写侧校验（失败可解释）', () => {
    it.each([
        [{ themeColor: 'javascript:alert(1)' }, 'themeColor'],
        [{ groupSort: 'random' }, 'groupSort'],
        [{ itemSort: 3 }, 'itemSort'],
        [{ searchEngine: 'yandex' }, 'searchEngine'],
        [{ themeMode: 'blue' }, 'themeMode'],
        [{ semanticSearch: 'yes' }, 'semanticSearch'],
    ])('非法 config %o → 400 invalid_nav_config 且 hint 指名键', async (config, key) => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://cfg.example/a', '配置条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        const res = await patchSite(slug, { config })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string; hint: string }
        expect(body.error).toBe('invalid_nav_config')
        expect(body.hint).toContain(String(key))
    })

    it('未知键忽略（向前兼容 F4.9）；合法新键通过', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://cfg2.example/a', '配置条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        const res = await patchSite(slug, { config: { futureDslKey: { any: 'thing' }, themeMode: 'dark' } })
        expect(res.status).toBe(200)
        const body = (await res.json()) as { config: Record<string, unknown> }
        expect(body.config.themeMode).toBe('dark')
        expect(body.config.futureDslKey).toEqual({ any: 'thing' })
    })
})

// ---------- D2：home 时钟 ----------

describe('D164 D2：home 日期时钟', () => {
    it('home 模板缺省渲染时钟行；showClock=false 只留问候', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://clock.example/a', '时钟条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id], template: 'home' })
        expect(await publicPage(slug)).toContain('navclock')
        await patchSite(slug, { config: { showClock: false } })
        expect(await publicPage(slug)).not.toContain('navclock')
    })
})

// ---------- D169：发布带 config（管理台单一保存：范围与外观一次落库） ----------

describe('D169：POST /nav/publish 接受 config', () => {
    it('发布带 config → 落库且公开页生效', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://pubcfg.example/a', '配置条目', f.id)
        const res = await post('/api/v1/nav/publish', {
            title: '一次保存站',
            folderIds: [f.id],
            config: { themeMode: 'dark', themeColor: '#059669', itemSort: 'click' },
        })
        expect(res.status).toBe(201)
        const { slug } = (await res.json()) as { slug: string }
        const html = await publicPage(slug)
        expect(html).toContain('data-theme="dark"')
        expect(html).toContain('--accent: #059669')
        const detail = (await (await env!.app.request(`/api/v1/nav/sites/${slug}`)).json()) as {
            config: Record<string, unknown>
        }
        expect(detail.config.itemSort).toBe('click')
    })

    it('发布带非法 config → 400 invalid_nav_config，不留站点壳', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://badcfg.example/a', '坏配置条目', f.id)
        const res = await post('/api/v1/nav/publish', { folderIds: [f.id], config: { groupSort: 'random' } })
        expect(res.status).toBe(400)
        const body = (await res.json()) as { error: string; hint: string }
        expect(body.error).toBe('invalid_nav_config')
        expect(body.hint).toContain('groupSort')
        expect(env!.store.navSites()).toHaveLength(0)
    })

    it('config 非对象（发布与 PATCH 两条写入口同闸）→ 400，原配置不变', async () => {
        env = makeEnv()
        const f = await createFolder('开发')
        await createBookmark('https://objcfg.example/a', '对象配置条目', f.id)
        const { slug } = await publishSite({ folderIds: [f.id] })
        const republish = await post('/api/v1/nav/publish', { slug, folderIds: [f.id], config: 'not-an-object' })
        expect(republish.status).toBe(400)
        const patched = await patchSite(slug, { config: ['not', 'an', 'object'] })
        expect(patched.status).toBe(400)
        expect(env!.store.getNavSiteConfig(slug)).toEqual({})
    })
})

describe('D188 公开目录树', () => {
    it('同名不合并，中间节点计入分类，范围不泄露父级、空目录、单独书签目录和被排除路径', async () => {
        env = makeEnv()
        const parent = await createFolder('未选上级')
        const a = await createFolder('专题甲', parent.id)
        const b = await createFolder('专题乙')
        const left = await createFolder('同名资源', a.id)
        const right = await createFolder('同名资源', b.id)
        const extra = await createFolder('不公开目录名')
        await createFolder('空目录名', b.id)
        await createBookmark('https://left.example', '左站', left.id)
        const hot = await createBookmark('https://right.example', '右站', right.id)
        const single = await createBookmark('https://single.example', '独立条目', extra.id)
        env.store.recordBookmarkClick(hot.id)
        const scope = { folderIds: [a.id, b.id, left.id], bookmarkIds: [single.id], config: { groupSort: 'click' } }
        const stats = await post('/api/v1/nav/scope/preview', scope)
        expect(await stats.json()).toMatchObject({ itemCount: 3, groupCount: 5 })
        const site = await publishSite(scope)
        for (const html of [await publicPage(site.slug), await (await post('/api/v1/nav/preview', scope)).text()]) {
            expect(html).toContain('专题甲 / 同名资源')
            expect(html).toContain('专题乙 / 同名资源')
            expect(html).toContain('单独发布')
            expect(html.indexOf('专题乙')).toBeLessThan(html.indexOf('专题甲'))
            expect(html).not.toMatch(/未选上级|空目录名|不公开目录名/)
            expect(html).not.toContain(parent.id)
            expect(html).not.toContain(extra.id)
        }
        const filtered = await publishSite({ scopeMode: 'all', excludeFolderIds: [a.id, extra.id] })
        expect(await publicPage(filtered.slug)).not.toMatch(/未选上级|专题甲|左站|不公开目录名|独立条目/)
    })
})
