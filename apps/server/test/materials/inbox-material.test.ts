/**
 * D70 收纳盒「书签/资料」自动分流集成测试：
 *  - video：URL 线索异步分流，不先归普通目录，视频不下载本体；
 *  - article：新收纳盒入口队列补抓/复用授权正文，独立判内容后才物化/转换；
 *  - 归位模型的 material 布尔不作证据，内容太薄或独立判定非内容则保留书签；
 *  - 隐私：loopback 属内置隐私域 → 收纳盒层 privacy_hold 不归位，crawlOne 层独立拒绝（双保险）。
 * 异步规范（D62）：扫描走串行涓流队列，不阻塞归位响应；失败落 cache.failReason 可观测。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv

afterEach(async () => {
    await env?.pipeline.scanIdle()
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

/** prompt 感知的 LLM 替身：整理调用返回分类+material 判定；摘要调用返回摘要形态 */
function fakeLlm(opts: {
    material: boolean
    category?: string
    confidence?: number
    /** D100：判定理由码（material=false 时透传，随 page_kind_reason 落库） */
    reason?: string
}) {
    return {
        chatJson: async (messages: Array<{ role: string; content: string }>) => {
            const sys = messages.find(m => m.role === 'system')?.content ?? ''
            if (sys.includes('摘要助手')) {
                return { summary: '测试摘要', tags: ['测试'], keywords: ['test'], category: ['其他'] }
            }
            return {
                results: [
                    {
                        index: 0,
                        category: opts.category ?? '阅读',
                        confidence: opts.confidence ?? 0.95,
                        material: opts.material,
                        ...(opts.reason ? { reason: opts.reason } : {}),
                    },
                ],
            }
        },
    } as unknown as LlmClient
}

async function folderExists(name: string): Promise<boolean> {
    const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{ name: string }>
    return folders.some(f => f.name === name)
}

async function createFolder(name: string, parentId?: string): Promise<void> {
    const res = await env.app.request('/api/v1/folders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, ...(parentId ? { parentId } : {}) }),
    })
    expect(res.status).toBeLessThan(300)
}

/** 建系统收纳盒 + 直接把书签丢进去（与既有 setupInboxAndAdd 同款） */
async function addInboxItem(url: string, title: string): Promise<string> {
    const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as { id: string }
    const bm = (await (
        await env.app.request('/api/v1/bookmarks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url, title, folderId: inbox.id }),
        })
    ).json()) as { id: string }
    return bm.id
}

async function processInbox(bmId: string): Promise<{ moved: unknown[]; left: unknown[] }> {
    const res = await env.app.request('/api/v1/inbox/process', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bookmarkIds: [bmId] }),
    })
    return (await res.json()) as { moved: unknown[]; left: unknown[] }
}

async function materialOf(bmId: string): Promise<{ type: string } | null> {
    const detail = (await (await env.app.request(`/api/v1/bookmarks/${bmId}`)).json()) as {
        materials?: Array<{ type: string }>
    }
    const row = (detail as { material?: { type: string } | null }).material ?? null
    if (row) return { type: row.type }
    const all = (await (await env.app.request('/api/v1/materials')).json()) as {
        items: Array<{ bookmark_id: string; type: string }>
    }
    const hit = all.items.find(x => x.bookmark_id === bmId)
    return hit ? { type: hit.type } : null
}

describe('D70 收纳盒书签/资料自动分流', () => {
    it('video：URL 规则即判 → 归位后直接物化（不抓取）', async () => {
        env = makeEnv(fakeLlm({ material: false }))
        const bmId = await addInboxItem('https://www.bilibili.com/video/BV1xx411c7mD', '测试视频')
        const r = await processInbox(bmId)
        expect((r as { moved: unknown[] }).moved.length).toBe(0) // 尚未成功，不预报归位
        expect((r as unknown as { queued: string[] }).queued).toContain(bmId)
        await env.pipeline.scanIdle()
        expect(await materialOf(bmId)).toMatchObject({ type: 'video' })
    })

    it('D81 回归：无 LLM（规则引擎模式）视频归位仍入资料库——早退不得跳过 D70 分流', async () => {
        env = makeEnv(null) // 无 LLM：规则归位 + no_llm 早退路径
        const bmId = await addInboxItem('https://www.bilibili.com/video/BV1xx411c7mE', '无LLM视频')
        const r = await processInbox(bmId)
        expect((r as { moved: unknown[] }).moved.length).toBe(0) // D91：直接异步分流，不先建「视频」目录
        expect((r as unknown as { queued: string[] }).queued).toContain(bmId)
        await env.pipeline.scanIdle()
        expect(await materialOf(bmId)).toMatchObject({ type: 'video' })
    })

    it('article + LLM 判定 material=true：归位后队列补抓正文 → 入资料（注入 fetcher，隐私判定前置不放宽）', async () => {
        let fetchCalled = 0
        const articleHtml = Buffer.from(
            `<html><body><article>${'这是一篇值得收藏的测试文章正文内容，用于验证资料自动分流链路。'.repeat(12)}</article></body></html>`,
        )
        env = makeEnv(fakeLlm({ material: true }), false, {
            crawlFetcher: async () => {
                fetchCalled++
                return {
                    ok: true,
                    status: 200,
                    readBody: async () => Promise.resolve(articleHtml),
                    dispose: () => undefined,
                }
            },
        })
        const bmId = await addInboxItem('https://notable-blog.example.com/post/1', '一篇好文章')
        const r = await processInbox(bmId)
        expect((r as { moved: unknown[] }).moved.length).toBe(1)
        await env.pipeline.scanIdle()
        expect(fetchCalled).toBe(1) // 补抓恰好一次
        expect(await materialOf(bmId)).toMatchObject({ type: 'article' })
    })

    it('article + LLM 判定 material=false（工具首页等内容壳）：只做书签归位，不抓取不入资料', async () => {
        let fetchCalled = 0
        env = makeEnv(fakeLlm({ material: false }), false, {
            crawlFetcher: async () => {
                fetchCalled++
                return {
                    ok: true,
                    status: 200,
                    readBody: async () => Promise.resolve(Buffer.from('x')),
                    dispose: () => undefined,
                }
            },
        })
        const bmId = await addInboxItem('https://some-tool.example.com/', '某工具首页')
        const r = await processInbox(bmId)
        expect((r as { moved: unknown[] }).moved.length).toBe(1)
        await env.pipeline.scanIdle()
        expect(fetchCalled).toBe(0) // 网站首页是入口，不必抓取或送模型
        expect(await materialOf(bmId)).toBeNull()
        expect(env.store.getMaterialCandidate(bmId)).toMatchObject({ state: 'done', fail_reason: 'home_entry' })
    })

    it('隐私双保险：loopback 收纳盒层 privacy_hold；crawlOne 层独立拒绝且不触发抓取', async () => {
        let fetchCalled = 0
        env = makeEnv(fakeLlm({ material: true }), false, {
            crawlFetcher: async () => {
                fetchCalled++
                return {
                    ok: true,
                    status: 200,
                    readBody: async () => Promise.resolve(Buffer.from('x')),
                    dispose: () => undefined,
                }
            },
        })
        const bmId = await addInboxItem('http://127.0.0.1:9999/secret', '内网页面')
        const r = await processInbox(bmId)
        expect((r as { left: Array<{ reason: string }> }).left[0]?.reason).toBe('privacy_domain')
        await env.pipeline.scanIdle()
        // crawlOne 层独立判定（直调验证红线不依赖归位路径）
        const crawl = await env.pipeline.crawlOne(bmId)
        expect(crawl).toMatchObject({ ok: false, reason: 'privacy' })
        expect(fetchCalled).toBe(0) // 隐私拒绝 → fetcher 未被触发
    })
})

describe('D71 新目录创建门槛', () => {
    it('建议新目录但置信度 <0.8 → 歧义滞留，目录不创建', async () => {
        env = makeEnv(fakeLlm({ material: false, category: '播客', confidence: 0.7 }))
        const bmId = await addInboxItem('https://podcast.example.com/ep1', '一期播客')
        const r = await processInbox(bmId)
        expect((r as { left: Array<{ reason: string }> }).left[0]?.reason).toBe('new_folder_low_confidence')
        expect(await folderExists('播客')).toBe(false)
    })

    it('建议新目录且置信度 ≥0.8 → 创建目录并归位', async () => {
        env = makeEnv(fakeLlm({ material: false, category: '播客', confidence: 0.9 }))
        const bmId = await addInboxItem('https://podcast.example.com/ep1', '一期播客')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('播客')
        expect(await folderExists('播客')).toBe(true)
    })

    it('现有目录置信度 0.65（<0.8）→ 照常归位（门槛只约束新目录）', async () => {
        env = makeEnv(fakeLlm({ material: false, category: '阅读', confidence: 0.65 }))
        const res = await env.app.request('/api/v1/folders', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: '阅读' }),
        })
        expect(res.status).toBeLessThan(300)
        const bmId = await addInboxItem('https://reading.example.com/post', '一篇文章')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('阅读')
    })
})

describe('D98 规则/LLM 归位复用编号前缀目录', () => {
    it('规则类目「开发」复用带编号前缀的「B 开发」，不再静默新建「开发」', async () => {
        env = makeEnv(null) // 无 LLM：纯规则路径（域映射 0.85 即归位）
        await createFolder('B 开发')
        const bmId = await addInboxItem('https://github.com/d98/repo', 'D98 仓库')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('B 开发')
        expect(await folderExists('开发')).toBe(false)
    })

    it('只有子目录「C04 开发板」不算命中（剥前缀后不相等）→ 兜底建「开发」', async () => {
        env = makeEnv(null)
        const parent = (await (
            await env.app.request('/api/v1/folders', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ name: 'C 硬件' }),
            })
        ).json()) as { id: string }
        await createFolder('C04 开发板', parent.id)
        const bmId = await addInboxItem('https://github.com/d98/repo2', 'D98 仓库二')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('开发')
    })

    it('「B 开发」「D 开发」两个候选 → 唯一性不满足不猜，兜底建「开发」', async () => {
        env = makeEnv(null)
        await createFolder('B 开发')
        await createFolder('D 开发')
        const bmId = await addInboxItem('https://github.com/d98/repo3', 'D98 仓库三')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('开发')
    })

    it('LLM 答「开发」置信 0.65（<0.8）：归一化命中「B 开发」照常归位，不误判新目录', async () => {
        env = makeEnv(fakeLlm({ material: false, category: '开发', confidence: 0.65 }))
        await createFolder('B 开发')
        const bmId = await addInboxItem('https://unknown-site.example.com/x', '普通页面')
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('B 开发')
        expect(await folderExists('开发')).toBe(false)
    })
})

describe('D98 真实案例回归：GeZi-downloader（用户实机报告的原始 URL/标题）', () => {
    /** 2026-11-29 实机收藏原文（规则归位按域名命中，标题原样带入以便回归保真） */
    const GEZI_URL = 'https://github.com/easeyeah/GeZi-downloader'
    const GEZI_TITLE =
        'easeyeah/GeZi-downloader: 鸽子下载 —— Windows 上的四网盘下载器，支持夸克、UC、阿里云盘、迅雷云盘，可分享链接解析、免转存直链、多连接并发、边下边播与断点续传。'

    it('库里有「B 开发」且无精确「开发」→ 归位 B 开发，不再新建通用目录（规则路径、不依赖 LLM）', async () => {
        env = makeEnv(null) // 事故路径 = 阶段一规则命中即短路，LLM 从未参与
        await createFolder('B 开发')
        const bmId = await addInboxItem(GEZI_URL, GEZI_TITLE)
        const r = await processInbox(bmId)
        const moved = (r as { moved: Array<{ to: string; source: string }> }).moved
        expect(moved).toHaveLength(1)
        expect(moved[0]).toMatchObject({ to: 'B 开发', source: 'rule' })

        // 落点真实落库 + 状态机/版本可撤销痕迹齐全
        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            name: string
        }>
        const bDev = folders.find(f => f.name === 'B 开发')!
        expect(env.store.getBookmark(bmId)?.folder_id).toBe(bDev.id)
        expect(env.store.getInboxState(bmId)).toMatchObject({ state: 'placed', reason: 'B 开发' })
        const versions = env.store.db
            .prepare('SELECT actions FROM organize_version ORDER BY created_at DESC LIMIT 1')
            .all() as Array<{ actions: string }>
        expect(versions[0]?.actions).toContain('"meta":"inbox_rule"')
        expect(await folderExists('开发')).toBe(false) // 不再悄悄长出通用目录
    })

    it('现状提醒：库里还留着事故产物的空「开发」目录时，精确匹配优先会吃住 github 条目（删除该目录后才轮到归一化复用）', async () => {
        env = makeEnv(null)
        await createFolder('B 开发')
        await createFolder('开发') // 事故残留
        const bmId = await addInboxItem(GEZI_URL, GEZI_TITLE)
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string }> }).moved[0]?.to).toBe('开发')
        const folders = (await (await env.app.request('/api/v1/folders')).json()) as Array<{
            id: string
            name: string
        }>
        expect(env.store.getBookmark(bmId)?.folder_id).toBe(folders.find(f => f.name === '开发')!.id)
    })

    it('Easydict（同为 github.com 域）：域名级规则一视同仁，同落 B 开发', async () => {
        // 规则引擎按 registrableDomain 命中（github.com → 开发），标题是仓库描述仅作保真——
        // 域名级分类不读内容：再多的 github 链接行为都与 GeZi-downloader 完全一致
        env = makeEnv(null)
        await createFolder('B 开发')
        const bmId = await addInboxItem(
            'https://github.com/tisfeng/Easydict',
            'tisfeng/Easydict: 一个简洁优雅的词典和翻译应用',
        )
        const r = await processInbox(bmId)
        expect((r as { moved: Array<{ to: string; source: string }> }).moved[0]).toMatchObject({
            to: 'B 开发',
            source: 'rule',
        })
        expect(await folderExists('开发')).toBe(false)
    })
})

const README_TEXT =
    '<html><body><article>' +
    'Easydict 是一款简洁优雅的词典和翻译应用，支持苹果系统内置词典、OpenAI、DeepL、Gemini 翻译，'.repeat(8) +
    '还支持划词翻译、OCR 截图翻译，面向 macOS 平台的开源工具，安装即用，配置简单，社区活跃，欢迎参与共建。</article></body></html>'

describe('D100 显式即入库（POST /materials/convert）', () => {
    async function convert(bmId: string): Promise<{ status: string; type?: string; reason?: string; http: number }> {
        const res = await env.app.request('/api/v1/materials/convert', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkId: bmId }),
        })
        const body = (await res.json()) as { status: string; type?: string; reason?: string }
        return { ...body, http: res.status }
    }

    it('article：无正文时补抓后直接入库并标 user_forced；再转幂等 already（模型判什么都不影响）', async () => {
        env = makeEnv(fakeLlm({ material: false, confidence: 0.9, reason: 'repo_entry' }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        const bmId = await addInboxItem(
            'https://github.com/tisfeng/Easydict',
            'tisfeng/Easydict: 一个简洁优雅的词典和翻译应用',
        )
        const r = await convert(bmId)
        expect(r).toMatchObject({ status: 'created', type: 'article', http: 201 })
        const mat = env.store.db.prepare('SELECT meta, type FROM material WHERE bookmark_id = ?').get(bmId) as {
            meta: string
            type: string
        }
        expect(mat.type).toBe('article')
        expect(JSON.parse(mat.meta)).toMatchObject({ user_forced: true })
        // D101 默认 remove：转资料后书签软移出（隐藏 + 浏览器侧变更记录）
        expect(env.store.getBookmark(bmId)?.materialized_at).toBeTruthy()
        const pulled = env.store.pullChanges(0, 'd101-verify').items
        expect(pulled.some(ch => ch.entity === 'bookmark' && ch.entity_id === bmId && ch.op === 'materialize')).toBe(
            true,
        )
        const again = await convert(bmId)
        expect(again).toMatchObject({ status: 'already', http: 200 })
    })

    it('网站首页即使显式转资料也拒绝入库', async () => {
        env = makeEnv(null, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        const bmId = await addInboxItem('https://sspai.example/', '少数派 - 高效工作，品质生活')
        const r = await convert(bmId)
        expect(r).toMatchObject({ status: 'failed', reason: 'home_entry', http: 400 })
        expect(env.store.db.prepare('SELECT COUNT(*) c FROM material').get()).toMatchObject({ c: 0 })
        expect(env.store.getBookmark(bmId)?.materialized_at).toBeFalsy()
    })

    it('正文不足且补抓失败 → failed 如实返回，不入库', async () => {
        let fetchCalled = 0
        env = makeEnv(null, false, {
            crawlFetcher: async () => {
                fetchCalled++
                return { ok: false, status: 503, readBody: async () => Buffer.from(''), dispose: () => undefined }
            },
        })
        const bmId = await addInboxItem('https://thin.example.com/post', '薄页')
        const r = await convert(bmId)
        expect(r.status).toBe('failed')
        expect(r.http).toBe(400)
        expect(typeof r.reason).toBe('string')
        expect(env.store.db.prepare('SELECT COUNT(*) c FROM material').get()).toMatchObject({ c: 0 })
        expect(fetchCalled).toBe(1)
    })

    it('隐私域拒绝（loopback 永不抓取）', async () => {
        let fetchCalled = 0
        env = makeEnv(null, false, {
            crawlFetcher: async () => {
                fetchCalled++
                return {
                    ok: true,
                    status: 200,
                    readBody: async () => Buffer.from('<p>x</p>'),
                    dispose: () => undefined,
                }
            },
        })
        const bmId = await addInboxItem('http://127.0.0.1:9999/secret', '内网页面')
        const r = await convert(bmId)
        expect(r).toMatchObject({ status: 'failed', reason: 'privacy_domain', http: 400 })
        expect(fetchCalled).toBe(0)
    })

    it('video URL 直通物化（形态级无条件入库）', async () => {
        env = makeEnv(fakeLlm({ material: false }))
        const bmId = await addInboxItem('https://www.bilibili.com/video/BV1d100convert', '视频页')
        const r = await convert(bmId)
        expect(r).toMatchObject({ status: 'created', type: 'video' })
    })

    it('被移出过的资料不复活 → failed material_dismissed（去资料页恢复）', async () => {
        env = makeEnv(fakeLlm({ material: false }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        const bmId = await addInboxItem('https://dismissed.example.com/a', '曾转资料')
        await convert(bmId)
        const matId = (
            env.store.db.prepare('SELECT id FROM material WHERE bookmark_id = ?').get(bmId) as { id: string }
        ).id
        const del = await env.app.request(`/api/v1/materials/${matId}`, { method: 'DELETE' })
        expect(del.status).toBeLessThan(300)
        const again = await convert(bmId)
        expect(again).toMatchObject({ status: 'failed', reason: 'material_dismissed' })
    })

    it('自动管线不变：仓库页判 entry（理由码 repo_entry 落 page_kind_reason，书签保留）', async () => {
        env = makeEnv(fakeLlm({ material: false, confidence: 0.9, reason: 'repo_entry' }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        const bmId = await addInboxItem('https://github.com/easeyeah/GeZi-downloader', 'GeZi-downloader 仓库页')
        await processInbox(bmId)
        await env.pipeline.scanIdle()
        expect(env.store.db.prepare('SELECT COUNT(*) c FROM material').get()).toMatchObject({ c: 0 })
        const cand = env.store.db
            .prepare('SELECT state FROM material_conversion_candidate WHERE bookmark_id = ?')
            .get(bmId) as { state: string }
        expect(cand.state).toBe('done')
        const cc = env.store.db
            .prepare('SELECT page_kind, page_kind_reason FROM content_cache WHERE bookmark_id = ?')
            .get(bmId) as { page_kind: string; page_kind_reason: string }
        expect(cc.page_kind).toBe('entry')
        expect(cc.page_kind_reason).toBe('repo_entry')
    })

    it('materialized 条目一步移出：资料软删 + 书签同事务回书签体系（不再要求先恢复）', async () => {
        env = makeEnv(fakeLlm({ material: false }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        const bmId = await addInboxItem('https://onestep.example.com/a', '一步移出回归')
        const r = await convert(bmId)
        expect(r.status).toBe('created')
        // D101 默认 remove：显式转资料即软移出（无需再模拟隐藏态）
        expect(env.store.getBookmark(bmId)?.materialized_at).toBeTruthy()

        const matId = (
            env.store.db.prepare('SELECT id FROM material WHERE bookmark_id = ?').get(bmId) as { id: string }
        ).id
        const del = await env.app.request(`/api/v1/materials/${matId}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        expect(((await del.json()) as { restoredBookmark: boolean }).restoredBookmark).toBe(true)

        const after = env.store.getBookmark(bmId)!
        expect(after.materialized_at).toBeNull() // 回书签体系
        const mat = env.store.db.prepare('SELECT status FROM material WHERE id = ?').get(matId) as { status: string }
        expect(mat.status).toBe('dismissed') // 资料软删防复活
    })
})

describe('D101 转资料后书签处理策略', () => {
    async function convert(bmId: string): Promise<{ status: string; type?: string; reason?: string }> {
        const res = await env.app.request('/api/v1/materials/convert', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bookmarkId: bmId }),
        })
        return (await res.json()) as { status: string; type?: string; reason?: string }
    }

    it('keep：显式转资料后书签保留在原目录（双份并存）；资料移出后书签原位不动', async () => {
        env = makeEnv(fakeLlm({ material: false }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        env.store.setPref('material_bookmark_policy', 'keep')
        const bmId = await addInboxItem('https://github.com/tisfeng/Easydict', 'keep 策略 Easydict')
        const r = await convert(bmId)
        expect(r).toMatchObject({ status: 'created', type: 'article' })
        const bm = env.store.getBookmark(bmId)!
        expect(bm.materialized_at).toBeNull() // 书签不隐藏
        const inbox = (await (await env.app.request('/api/v1/inbox/setup', { method: 'POST' })).json()) as {
            id: string
        }
        expect(bm.folder_id).toBe(inbox.id) // 原地不动

        // 资料页移出：软删资料，书签原位保留（非隐藏态的既有语义）
        const matId = (
            env.store.db.prepare('SELECT id FROM material WHERE bookmark_id = ?').get(bmId) as { id: string }
        ).id
        const del = await env.app.request(`/api/v1/materials/${matId}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        expect(((await del.json()) as { restoredBookmark: boolean }).restoredBookmark).toBe(false)
        expect(env.store.getBookmark(bmId)).toBeTruthy()
        expect(env.store.getBookmark(bmId)!.materialized_at).toBeNull()
    })

    it('keep：候选路径（收纳盒视频）转资料后书签保留，候选照常完成', async () => {
        env = makeEnv(fakeLlm({ material: false }))
        env.store.setPref('material_bookmark_policy', 'keep')
        const bmId = await addInboxItem('https://www.bilibili.com/video/BV1d101keep', 'keep 策略视频')
        await processInbox(bmId)
        await env.pipeline.scanIdle()
        expect(await materialOf(bmId)).toMatchObject({ type: 'video' })
        const bm = env.store.getBookmark(bmId)!
        expect(bm.materialized_at).toBeNull() // 不隐藏
        const cand = env.store.db
            .prepare('SELECT state FROM material_conversion_candidate WHERE bookmark_id = ?')
            .get(bmId) as { state: string }
        expect(cand.state).toBe('done') // 候选照常完成
    })

    it('切回 remove：后续转资料恢复软移出', async () => {
        env = makeEnv(fakeLlm({ material: false }), false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () => Buffer.from(README_TEXT),
                dispose: () => undefined,
            }),
        })
        env.store.setPref('material_bookmark_policy', 'keep')
        const bmId = await addInboxItem('https://github.com/d101/toggle', '策略切换回归')
        await convert(bmId)
        expect(env.store.getBookmark(bmId)!.materialized_at).toBeNull()
        env.store.setPref('material_bookmark_policy', 'remove')
        const bm2 = await addInboxItem('https://github.com/d101/toggle2', '策略切换回归二')
        await convert(bm2)
        expect(env.store.getBookmark(bm2)!.materialized_at).toBeTruthy()
    })
})
