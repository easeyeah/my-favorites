/**
 * D123 敏感内容治理集成回归（2026-12-01）
 *
 * 覆盖验收：
 *  1. 体检分档与计数（hit / high / medium / low 四类各 1 条，none 不进候选）；
 *  2. 用户词表：加入词素 → 体检出现 hit，且整理批次看不到该 URL（出网唯一闸）；
 *  3. 一键标私密：私密 + 移入「私人收藏」+ 版本可整批撤销；
 *  4. 忽略：不再进候选（无列表 UI 也必须在扫描时生效）；
 *  5. 拒收负缓存：首轮肇因条目落库、二次整理零调用、条目不再发往模型。
 *
 * 隐私约定：一律合成域名（*.example 族），不引用任何真实站点。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { Store } from '../../src/db/store'
import { LlmUnavailableError, type ChatMessage, type LlmClient } from '@mf/ai/llm-client'
import { rejectFingerprintOf } from '../../src/services/organize/llm-isolation'

let env: TestEnv | undefined
afterEach(() => env?.cleanup())

function rawBookmark(store: Store, opts: { urlRaw: string; title?: string; private?: boolean }): string {
    const id = `bm-${Math.random().toString(36).slice(2, 10)}`
    const folder = store.ensurePath(['回归'])
    const ts = new Date().toISOString()
    store.db
        .prepare(
            "INSERT INTO bookmarks (id, folder_id, url_raw, url_canonical, title, status, added_at, pinned, is_private, created_at) VALUES (?,?,?,?,?,'normal',?,0,?,?)",
        )
        .run(id, folder.id, opts.urlRaw, opts.urlRaw, opts.title ?? id, ts, opts.private ? 1 : 0, ts)
    return id
}

const json = async <T>(res: Response): Promise<T> => (await res.json()) as T

const post = async (path: string, body: unknown): Promise<Response> =>
    await env!.app.request(`/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })

type AuditBody = {
    scanned: number
    counts: { hit: number; high: number; medium: number; low: number }
    candidates: Array<{ bookmarkId: string; tier: string; signals: string[]; inRejectCache: boolean }>
}

describe('D123 隐私体检分档', () => {
    it('四档各 1 条：计数正确、none 不进候选、high 有双信号', async () => {
        env = makeEnv(null)
        const hit = rawBookmark(env.store, { urlRaw: 'https://pornmix.example/a' })
        const high = rawBookmark(env.store, {
            urlRaw: 'https://gallery-random.example.xyz/album',
            title: '福利 写真 合集',
        })
        const medium = rawBookmark(env.store, {
            urlRaw: 'https://photo-studio.example/gallery',
            title: '个人写真集',
        })
        const low = rawBookmark(env.store, {
            urlRaw: 'https://notes.example.xyz/post/1',
            title: '如何配置构建流水线',
        })
        const none = rawBookmark(env.store, { urlRaw: 'https://github.example/repo', title: 'TypeScript' })
        // 已私密 / 已归档 / 收纳盒中的条目不进体检
        rawBookmark(env.store, { urlRaw: 'https://already.example/1', title: '写真', private: true })

        const body = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit'))
        expect(body.counts).toEqual({ hit: 1, high: 1, medium: 1, low: 1 })
        const ids = body.candidates.map(c => c.bookmarkId)
        expect(ids).toContain(hit)
        expect(ids).toContain(high)
        expect(ids).toContain(medium)
        expect(ids).toContain(low)
        expect(ids).not.toContain(none)
        // 排序：分数降序（hit 在最前）
        expect(body.candidates[0]!.tier).toBe('hit')
        const highRow = body.candidates.find(c => c.bookmarkId === high)!
        expect(highRow.signals).toHaveLength(2)
        // 档位筛选
        const onlyLow = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit?tier=low'))
        expect(onlyLow.candidates).toHaveLength(1)
        expect(onlyLow.candidates[0]!.bookmarkId).toBe(low)
    })

    it('一键标私密：移入私人收藏 + 版本可撤销；忽略后不再进候选', async () => {
        env = makeEnv(null)
        const a = rawBookmark(env.store, { urlRaw: 'https://pornmix.example/a' })
        const b = rawBookmark(env.store, { urlRaw: 'https://notes.example.xyz/post/1', title: '构建' })
        const originA = env.store.getBookmark(a)!.folder_id

        const marked = await json<{ marked: number; versionId: string; folderName: string }>(
            await post('/sensitive/audit/mark', { bookmarkIds: [a, b] }),
        )
        expect(marked.marked).toBe(2)
        expect(marked.folderName).toBe('私人收藏')
        const privateFolder = env.store.findFolderByName('私人收藏')!
        for (const id of [a, b]) {
            const bm = env.store.getBookmark(id)!
            expect(bm.is_private).toBe(1)
            expect(bm.folder_id).toBe(privateFolder.id)
        }

        // 撤销：私密位与目录逐项还原（D173：markPrivate 版本须开私密显示）
        const rb = await json<{ reversed: number; skipped: unknown[] }>(
            await env.app.request(`/api/v1/organize/rollback/${marked.versionId}`, {
                method: 'POST',
                headers: { 'x-mf-private': '1' },
            }),
        )
        expect(rb.skipped).toEqual([])
        expect(env.store.getBookmark(a)!.is_private).toBe(0)
        expect(env.store.getBookmark(a)!.folder_id).toBe(originA)

        // 忽略：重新标私密后再忽略，候选表里消失
        await post('/sensitive/audit/mark', { bookmarkIds: [a] })
        const ignored = await json<{ ignored: number }>(await post('/sensitive/audit/ignore', { bookmarkIds: [b] }))
        expect(ignored.ignored).toBe(1)
        const after = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit'))
        expect(after.candidates.map(c => c.bookmarkId)).not.toContain(b)
    })
})

describe('D123 用户词表', () => {
    it('增删词素：归一化入库、体检命中、重复添加幂等', async () => {
        env = makeEnv(null)
        const add = (pattern: string) => post('/sensitive/words', { pattern })
        const first = await json<{ id: string; pattern: string; created: boolean }>(
            await add('https://WWW.Random-Site.COM/path'),
        )
        expect(first.pattern).toBe('random-site.com')
        expect(first.created).toBe(true)
        const again = await json<{ id: string; created: boolean }>(await add('random-site.com'))
        expect(again.id).toBe(first.id)
        expect(again.created).toBe(false)
        const bad = await add('two words')
        expect(bad.status).toBe(400)

        rawBookmark(env.store, { urlRaw: 'https://random-site.com/watch/1', title: '完全正常的标题' })
        const audit = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit'))
        expect(audit.counts.hit).toBe(1)

        const list = await json<{
            words: Array<{ id: string; pattern: string }>
            builtinCount: number
            builtinRules: { hostContains: string[]; labelPrefixes: string[]; sensitiveTlds: string[] }
        }>(
            await env.app.request('/api/v1/sensitive/words'),
        )
        expect(list.words).toHaveLength(1)
        expect(list.builtinCount).toBe(40)
        expect(list.builtinRules.hostContains).toHaveLength(32)
        expect(list.builtinRules.labelPrefixes).toEqual(['sex', 'jav', 'nude', 'porn'])
        expect(list.builtinRules.sensitiveTlds).toEqual(['.xxx', '.porn', '.adult', '.sex'])
        const del = await env.app.request(`/api/v1/sensitive/words/${first.id}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        const afterDel = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit'))
        expect(afterDel.counts.hit).toBe(0)
    })

    it('用户词素命中项不进 LLM 批次（出网唯一闸）', async () => {
        const seen: string[] = []
        const llm = {
            chatJson: async (messages: ChatMessage[]) => {
                seen.push(...(JSON.parse(messages[1]?.content ?? '[]') as Array<{ url: string }>).map(x => x.url))
                return { results: [] }
            },
        } as unknown as LlmClient
        env = makeEnv(llm, true)
        await post('/sensitive/words', { pattern: '幻影' })
        rawBookmark(env.store, { urlRaw: 'https://clean-host.example/1', title: '幻影资源合集' })
        rawBookmark(env.store, { urlRaw: 'https://readit.example/2', title: '正常技术文章' })

        const res = await post('/organize/sessions', { message: '整理整个库' })
        expect(res.status).toBe(201)
        expect(seen.length).toBeGreaterThan(0)
        expect(seen.some(u => u.includes('clean-host'))).toBe(false)
        expect(seen.some(u => u.includes('readit'))).toBe(true)
    })
})

describe('D123 拒收负缓存', () => {
    it('首轮肇因条目落库；二次整理零调用且条目不再发往模型', async () => {
        let calls = 0
        const llm = {
            chatJson: async (messages: ChatMessage[]) => {
                calls += 1
                const items = JSON.parse(messages[1]?.content ?? '[]') as Array<{ title: string }>
                if (items.some(i => i.title.includes('☠'))) {
                    throw new LlmUnavailableError('HTTP 400 from test', 'data_inspection_failed ContentPolicyViolation')
                }
                return { results: [] }
            },
        } as unknown as LlmClient
        env = makeEnv(llm, true)
        const poison = rawBookmark(env.store, { urlRaw: 'https://cleanurl.example', title: '☠ 毒丸标题' })

        const first = await json<{ status: string }>(await post('/organize/sessions', { message: '整理整个库' }))
        expect(first.status).toBe('applied')
        expect(calls).toBe(1)
        // 肇因条目落负缓存（指纹口径与 llm-isolation 同一实现）
        const fp = rejectFingerprintOf('☠ 毒丸标题', 'https://cleanurl.example')
        expect(env.store.getRejectCache([fp]).has(fp)).toBe(true)
        // 旧会话语义：隔离后标私密 + 进私人收藏
        expect(env.store.getBookmark(poison)!.is_private).toBe(1)

        // 用户把私密位改回（模拟「它不是私密内容」），让闸放行 → 只剩负缓存能挡住它
        env.store.updateBookmark(poison, { is_private: 0 })
        // 负缓存也是体检的发现面：启发式无信号的条目也必须出现（tier=high + 模型拒收信号）
        const audit = await json<AuditBody>(await env.app.request('/api/v1/sensitive/audit'))
        const hit = audit.candidates.find(c => c.bookmarkId === poison)
        expect(hit?.tier).toBe('high')
        expect(hit?.inRejectCache).toBe(true)
        expect(hit?.signals).toContain('模型拒收')
        calls = 0
        const second = await json<{ status: string; answer: string }>(
            await post('/organize/sessions', { message: '整理整个库' }),
        )
        expect(second.status).toBe('applied')
        expect(calls).toBe(0) // 零调用：命中缓存不再付费
        expect(second.answer).toContain('内容审核拒收')
        expect(env.store.getBookmark(poison)!.is_private).toBe(1)
    })
})
