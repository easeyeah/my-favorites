/**
 * 知识库导出与资料查看文档集成测试：
 *  - D158 zip 批量导出：分类目录/文件名清洗/撞名去重/index 统计；私密默认排除（X-MF-Private
 *    显式包含）、dismissed 排除、筛选收窄、空结果 400；
 *  - D167 查看访问：Cookie 凭证（view-link 签发 HttpOnly Cookie）+ 稳定文档 URL；无 Cookie /
 *    篡改 Cookie → 403 人话提示页（含回资料库入口）；私密签发随「显示私密」闸；
 *  - D165/D163 提纯输出契约 = 标准 Markdown（表格/标题/代码围栏）+ 结构化渲染（h2/表格/代码高亮）；
 *  - D166 提取层链接保留（<a href> → md 链接）与实体解码（&#NNNN; → 可读字符）；
 *  - kbexport 产品插件门控（D127 汇聚点）：prefs 关闭 → 服务端拒导出入口；GET 默认补齐缺键。
 * 路由以 /materials/export 静态段注册，先于 /materials/:id——用例能解出 zip 本身即证明未被截胡。
 * （D160 撤净：批量合并 md / 批量 HTML 随「导出知识库只留 zip」下线，不再有用例。）
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { readZipArchive } from '@mf/shared'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv

const longText = '这是一篇用于知识库导出测试的完整文章正文。'.repeat(20)

/** 建书签 + 内容缓存 + 资料行（判定入库等价物）+ 可选 AI 分类 */
async function seedMaterial(input: {
    title: string
    url: string
    isPrivate?: boolean
    text?: string
    tags?: string[]
    category?: string[]
    type?: string
}): Promise<{ id: string; materialId: string }> {
    const res = (await json(
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                title: input.title,
                url: input.url,
                folderId: env.store.ensurePath(['存量样本']).id,
            }),
        }),
    )) as { id: string }
    // POST /bookmarks 不接 isPrivate（PATCH 字段）；私密态走 updateBookmark（同 page-sql-pagination 种子法）。
    // 注意顺序：先捕获再标私密——私密书签的内容捕获会被隐私闸拒绝，真实场景是「已存全文后书签被标私密」。
    if (input.text) {
        await json(
            await env.app.request('/api/v1/content/capture', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ bookmarkId: res.id, l2Text: input.text }),
            }),
        )
        env.store.upsertCache({
            bookmarkId: res.id,
            l1Summary: `${input.title} 的摘要。`,
            l1Tags: input.tags ?? [],
            keywords: [],
            fetchedVia: 'extension_capture',
        })
    }
    if (input.isPrivate) env.store.updateBookmark(res.id, { is_private: 1 })
    const mat = env.store.upsertMaterial({
        bookmarkId: res.id,
        type: input.type ?? 'article',
        signals: [],
        meta: {},
    })
    if (input.category) env.store.setMaterialCategory(mat.id, input.category)
    return { id: res.id, materialId: mat.id }
}

async function exportArchive(query = ''): Promise<Uint8Array> {
    const res = await env.app.request(`/api/v1/materials/export${query}`)
    expect(res.status).toBe(200)
    return new Uint8Array(await res.arrayBuffer())
}

const decode = (b: Uint8Array): string => new TextDecoder().decode(b)

beforeAll(async () => {
    env = makeEnv(null, true)
    await seedMaterial({ title: 'Rust Book', url: 'https://doc.rust-lang.org/book/', text: longText, tags: ['rust'], category: ['技术开发', '算法与数据结构'] })
    await seedMaterial({ title: 'Rust Book', url: 'https://rust.example.com/second/', text: '第二本同名书目的正文内容。', category: ['技术开发', '算法与数据结构'] })
    await seedMaterial({ title: '演示视频', url: 'https://www.bilibili.com/video/BV1xx', type: 'video' })
    await seedMaterial({ title: 'HTML<转义>样本', url: 'https://esc.example.com/<a>?x=1&y=2', text: '第一段含 <b>加粗</b> 与 <script>alert(1)</script>。\n\n第二段正文。\n\n源页实体：a&nbsp;b&amp;c。', tags: ['测试'] })
    await seedMaterial({ title: '私密笔记', url: 'https://private.example.com/note', isPrivate: true, text: '私密全文不应默认出现在导出包里。' })
    const dismissed = await seedMaterial({ title: '已移出的资料', url: 'https://gone.example.com/a', text: '已移出内容。' })
    env.store.dismissMaterialEntry(dismissed.materialId)
})

afterAll(() => {
    env.cleanup()
})

describe('D158 知识库导出（zip）', () => {
    it('zip：分类分目录 + 撞名追加 id 后缀 + index.md 统计；私密与 dismissed 不出现', async () => {
        const archive = await exportArchive()
        const entries = readZipArchive(archive, d => inflateRawSync(d))
        const names = entries.map(e => e.name)
        expect(names).toContain('index.md')
        expect(names).toContain('技术开发/算法与数据结构/Rust Book.md')
        expect(names.filter(n => n.startsWith('技术开发/算法与数据结构/Rust Book'))).toHaveLength(2) // 撞名去重：第二条带 -id 后缀
        expect(names).toContain('未分类/演示视频.md')
        expect(names).toContain('未分类/HTML转义样本.md') // 文件名清洗剥 <>
        expect(names).not.toContain('未分类/私密笔记.md')
        expect(names.some(n => n.includes('已移出的资料'))).toBe(false)

        const index = entries.find(e => e.name === 'index.md')!
        const indexText = decode(index.content)
        expect(indexText).toContain('共 4 条')
        expect(indexText).toContain('技术开发 / 算法与数据结构（2）')
        expect(indexText).toContain('未分类（2）')
        expect(indexText).toContain('https://doc.rust-lang.org/book/')

        const rust = entries.filter(e => e.name.startsWith('技术开发/算法与数据结构/Rust Book'))
        expect(rust.some(e => decode(e.content).includes('title: "Rust Book"'))).toBe(true)
        expect(rust.some(e => decode(e.content).includes('category: "技术开发/算法与数据结构"'))).toBe(true)
        expect(rust.some(e => decode(e.content).includes(longText))).toBe(true)
    })

    it('X-MF-Private 显式包含私密条目；筛选收窄到子树；空结果 400 nothing_to_export', async () => {
        const withPrivate = await env.app.request('/api/v1/materials/export', {
            headers: { 'X-MF-Private': '1' },
        })
        const entries = readZipArchive(new Uint8Array(await withPrivate.arrayBuffer()), d => inflateRawSync(d))
        expect(entries.map(e => e.name)).toContain('未分类/私密笔记.md')

        const narrowed = await exportArchive('?category=技术开发')
        const names = readZipArchive(narrowed, d => inflateRawSync(d)).map(e => e.name)
        expect(names.filter(n => n.endsWith('.md') && n !== 'index.md')).toHaveLength(2)
        expect(names.every(n => n === 'index.md' || n.startsWith('技术开发/'))).toBe(true)

        const empty = await env.app.request('/api/v1/materials/export?q=不存在的关键词xyzabc')
        expect(empty.status).toBe(400)
        const body = (await json(empty)) as { error: string; hint: string }
        expect(body.error).toBe('nothing_to_export')
        expect(body.hint).toContain('没有')
    })
})

describe('D167 查看访问：Cookie 凭证 + 稳定文档 URL', () => {
    it('view-link 签发 HttpOnly Cookie + 稳定 URL → 同浏览器长期有效；无 Cookie 403 提示页含回资料库入口', async () => {
        const esc = (await json(await env.app.request('/api/v1/materials?q=HTML<转义>样本'))) as {
            items: Array<{ id: string }>
        }
        const materialId = esc.items[0]!.id

        const linkRes = await env.app.request(`/api/v1/materials/${materialId}/view-link`)
        expect(linkRes.status).toBe(200)
        const setCookie = linkRes.headers.get('set-cookie') ?? ''
        expect(setCookie).toContain('mf_view=')
        expect(setCookie).toContain('HttpOnly')
        expect(setCookie).toContain('SameSite=Lax')
        expect(setCookie).toContain('Path=/materials')
        const link = (await json(linkRes)) as { url: string; expiresAt: number }
        expect(link.url).toBe(`/materials/${materialId}/view`) // 稳定 URL：无查询参数、可收藏
        expect(link.expiresAt).toBeGreaterThan(Date.now())

        // 带 Cookie 打开查看文档：自包含 HTML + 工具栏 + 提纯内容 + 实体解码
        const view = await env.app.request(link.url, { headers: { cookie: setCookie.split(';')[0]! } })
        expect(view.status).toBe(200)
        const html = decode(new Uint8Array(await view.arrayBuffer()))
        expect(html).toContain('<title>HTML&lt;转义&gt;样本</title>')
        expect(html).toContain('资料库 · 查看文档')
        expect(html).toContain('href="/materials/' + materialId + '/file"') // 工具栏下载 .md（Cookie 凭证）
        expect(html).toContain('<p>源页实体：a b&amp;c。</p>')
        expect(html).toContain('&lt;b&gt;加粗&lt;/b&gt;')
        expect(html).not.toContain('<b>加粗')
        // D164 补：CSP meta 引号必须闭合（引号丢失会吞掉 <style> → 样式全丢，用户实测回归锁）
        expect(html).toContain("img-src 'self' https: data:\">")

        // 无 Cookie / 篡改 Cookie → 403 人话提示页（含回资料库入口）
        const noCookie = await env.app.request(link.url)
        expect(noCookie.status).toBe(403)
        expect(decode(new Uint8Array(await noCookie.arrayBuffer()))).toContain('查看访问凭证已过期')
        const bad = await env.app.request(link.url, { headers: { cookie: 'mf_view=deadbeef|1' } })
        expect(bad.status).toBe(403)

        // /file 同凭证下载 .md 附件
        const file = await env.app.request(`/materials/${materialId}/file`, { headers: { cookie: setCookie.split(';')[0]! } })
        expect(file.status).toBe(200)
        expect(file.headers.get('content-disposition')).toContain('attachment')
        expect(decode(new Uint8Array(await file.arrayBuffer()))).toContain('第二段正文。')

        // 私密：默认签发 404；X-MF-Private 下签发成功 → Cookie 查看私密文档
        const priv = (await json(await env.app.request('/api/v1/materials?q=私密笔记', {
            headers: { 'X-MF-Private': '1' },
        }))) as { items: Array<{ id: string }> }
        expect((await env.app.request(`/api/v1/materials/${priv.items[0]!.id}/view-link`)).status).toBe(404)
        const privLink = (await json(
            await env.app.request(`/api/v1/materials/${priv.items[0]!.id}/view-link`, {
                headers: { 'X-MF-Private': '1' },
            }),
        )) as { url: string }
        const privView = await env.app.request(privLink.url, { headers: { cookie: setCookie.split(';')[0]! } })
        expect(privView.status).toBe(200)
        expect(decode(new Uint8Array(await privView.arrayBuffer()))).toContain('私密全文不应默认出现在导出包里')
    })
})

describe('D162 正文提纯（AI 清洗，查看时触发、视觉可见）', () => {
    /** 正文提纯桩：chat 依 system 分流；可注入失败 */
    const makeCleanLlm = (fail = false): LlmClient =>
        ({
            chat: async (messages: Array<{ role: string; content: string }>) => {
                const sys = messages.find(m => m.role === 'system')?.content ?? ''
                if (sys.includes('正文提纯助手')) {
                    if (fail) throw new Error('mock model down')
                    // D165：提纯输出契约升级为标准 Markdown（标题/表格/围栏/列表/粗体/链接）
                    return [
                        '## 接口说明',
                        '',
                        '**发起商家转账接口。**商户可以通过该接口同时向多个用户微信零钱进行转账操作。',
                        '',
                        '**注意：**',
                        '',
                        '- 批次受理成功后，无需出资确认的明细单预计在1小时内处理完成。',
                        '- 需出资确认（即超过免密金额）的明细单，需先由商户员工同意出资才会执行转账。',
                        '',
                        '| 参数 | 类型 | 说明 |',
                        '| --- | --- | --- |',
                        '| appid | string(32) | 商户appid |',
                        '| total_amount | integer | 转账总金额（单位为分） |',
                        '',
                        '示例命令：',
                        '',
                        '```bash',
                        'curl -X POST https://api.example.com/v1/transfer -H "Accept: application/json"',
                        '# 批量转账注释说明',
                        '```',
                        '',
                        '请求示例：',
                        '',
                        '```json',
                        '{"appid": "wxf636efh567hg4356", "total_amount": 4000000, "ok": true, "memo": null}',
                        '```',
                        '',
                        '参考文档：[开发指南](https://docs.example.com/guide) 与 https://docs.example.com/faq',
                    ].join('\n')
                }
                if (sys.includes('摘要助手')) return { summary: '测试摘要', tags: [], keywords: [], category: ['其他'] }
                return ''
            },
            chatJson: async () => ({}),
        }) as unknown as LlmClient

    const waitCleaned = async (url: string, cookie?: string, tries = 20): Promise<string> => {
        for (let i = 0; i < tries; i++) {
            const res = await env.app.request(url, { headers: cookie ? { cookie } : {} })
            const html = decode(new Uint8Array(await res.arrayBuffer()))
            if (!html.includes('AI 正在提纯正文')) return html
            await new Promise(r => setTimeout(r, 50))
        }
        return decode(new Uint8Array(await (await env.app.request(url)).arrayBuffer()))
    }

    it('按存量原文重排，模型只能选原图，重试失败可继续读旧版', async () => {
        let fail = false
        let calls = 0
        const llm = makeCleanLlm()
        const chat = llm.chat.bind(llm)
        llm.chat = async (messages, opts) => {
            if (!messages[0]?.content.includes('正文提纯助手')) return chat(messages, opts)
            calls++
            if (fail) throw Error('测试模型离线')
            const source = JSON.parse(messages.at(-1)!.content)
            expect(source.article).toContain('〔配图1〕')
            expect(source.article).not.toContain('images.example.org')
            expect(messages[0]?.content).toContain('为各部分选择适合的结构')
            return '## 安装步骤\n\n### 准备\n\n1. 核对配置\n\n〔配图1〕\n\n2. 保存配置\n\n### 校验\n\n' +
                longText + '\n\n〔配图2〕'
        }
        const previous = env
        env = makeEnv(llm, true)
        try {
            const chart = '![步骤截图](https://images.example.org/setup.png)'
            const raw = longText + '\n' + chart + '\n推广区域\n![banner](https://images.example.org/banner.png)'
            const item = await seedMaterial({ title: '虚构安装教程', url: 'https://example.org/setup', text: raw })
            env.store.setContentCleanText(item.id, '已有的阅读版')
            const link = await env.app.request(`/api/v1/materials/${item.materialId}/view-link`)
            const cookie = link.headers.get('set-cookie')!.split(';')[0]!
            const { url } = await link.json() as { url: string }
            const post = () => env.app.request(`/api/v1/materials/${item.materialId}/reformat`, { method: 'POST' })
            expect((await post()).status).toBe(202)
            const html = await waitCleaned(url, cookie)
            expect(html).toContain('<summary>文章目录</summary>')
            expect(html).toContain('<a href="#kb-section-2">准备</a>')
            expect(html).toContain('<h3 id="kb-section-2">准备</h3>')
            expect(html).toContain('<ol start="2"><li>保存配置</li>')
            expect(html).toContain('<figure>')
            expect(html).toContain('其他原文图片（1）')
            expect(html).not.toContain('<img src="https://images.example.org/banner')
            const saved = env.store.getCache(item.id)
            expect(saved?.l2_text).toBe(raw)
            expect(saved?.l2_clean_text).toContain(chart)
            fail = true
            await post()
            expect(await waitCleaned(url, cookie)).toContain('以下保留上次阅读版')
            expect(env.store.getCache(item.id)?.l2_clean_text).toBe(saved?.l2_clean_text)
            expect(calls).toBe(2)
        } finally {
            env.cleanup()
            env = previous
        }
    })

    it('查看触发提纯：首开等待页（视觉可见）→ 提纯完成后同链接变为干净版；导出优先提纯版', async () => {
        env = makeEnv(makeCleanLlm(), true)
        const seeded = await seedMaterial({ title: '噪声文档', url: 'https://noise.example.com/a', text: '导航 首页 菜单 登录 正文核心内容第一段 侧栏 广告 页脚 版权声明 正文核心内容第二段。' })
        const linkRes = await env.app.request(`/api/v1/materials/${seeded.materialId}/view-link`)
        const link = (await json(linkRes)) as { url: string; expiresAt: number }
        // 稳定文档 URL：无查询参数、可收藏
        expect(link.url).toBe(`/materials/${seeded.materialId}/view`)
        expect(link.expiresAt).toBeGreaterThan(Date.now())

        // Cookie 凭证：view-link 响应 Set-Cookie 签发（HttpOnly），后续请求带 Cookie
        const setCookie = linkRes.headers.get('set-cookie') ?? ''
        const cookie = setCookie.split(';')[0]!
        const html = await waitCleaned(link.url, cookie)
        expect(html).toContain('<h2 id="kb-section-1">接口说明</h2>')
        expect(html).toContain('<strong>发起商家转账接口。</strong>')
        expect(html).toContain('<table>')
        expect(html).toContain('<ul><li>批次受理成功后，无需出资确认的明细单预计在1小时内处理完成。</li>')
        expect(html).toContain('<pre data-lang="bash"><code>')
        expect(html).toContain('<span class="tok-key">&quot;appid&quot;</span>')
        expect(html).toContain('<span class="tok-num">4000000</span>')
        expect(html).toContain('<span class="tok-com"># 批量转账注释说明</span>')
        expect(html).toContain('tok-method')
        expect(html).toContain('<a href="https://docs.example.com/guide"')
        expect(html).toContain('<a href="https://docs.example.com/faq"')
        // 幂等：已提纯再次查看不再触发模型（原文不再出现）
        expect(html).not.toContain('导航 首页 菜单')

        // 导出优先提纯版：/file（Cookie 凭证）与默认导出同源
        const file = await env.app.request(`/materials/${seeded.materialId}/file`, { headers: { cookie } })
        expect(file.status).toBe(200)
        const fileMd = decode(new Uint8Array(await file.arrayBuffer()))
        expect(fileMd).toContain('## 接口说明')
        const exported = await env.app.request(`/api/v1/materials/${seeded.materialId}/export`)
        expect(decode(new Uint8Array(await exported.arrayBuffer()))).toContain('## 接口说明')
    })
})

describe('kbexport 产品插件门控（D127 汇聚点）', () => {
    it('prefs 关闭 kbexport → 服务端拒导出入口；GET 默认补齐缺键', async () => {
        const env2 = makeEnv(null, true)
        try {
            const patch = (body: object) =>
                env2.app.request('/api/v1/settings/prefs', {
                    method: 'PATCH',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                })
            const patched = await patch({ modules: { navsite: true, ai: true, kbexport: false } })
            expect(patched.status).toBe(200)
            const read = (await json(await env2.app.request('/api/v1/settings/prefs'))) as {
                modules: Record<string, boolean>
            }
            expect(read.modules.kbexport).toBe(false)
            const res = await env2.app.request('/api/v1/materials/export')
            expect(res.status).toBe(404)
            expect(((await json(res)) as { module?: string }).module).toBe('kbexport')
            expect((await env2.app.request('/api/v1/materials')).status).toBe(200) // 其余资料路由不受影响
            // 旧客户端只带两键：kbexport 不被误存成关闭（GET 侧默认补齐）
            expect((await patch({ modules: { navsite: true, ai: true } })).status).toBe(200)
            const read2 = (await json(await env2.app.request('/api/v1/settings/prefs'))) as {
                modules: Record<string, boolean>
            }
            expect(read2.modules.kbexport).toBe(true)
        } finally {
            env2.cleanup()
        }
    })
})
