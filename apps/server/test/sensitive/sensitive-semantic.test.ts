/**
 * D124 敏感内容语义第二道闸（集成）
 *
 * 覆盖验收：
 *  1. 出网闸：词表未命中但向量更接近敏感原型 → reason = "semantic"；接近普通原型 → 放行；
 *  2. 体检叠加：semantic=1 时该条抬到 high 并带「语义相似」信号，不启用时结果与纯词表一致；
 *  3. 原型成员不足（<5）→ 语义层不可用、判定返回 null，行为退化为词表；
 *  4. 零向量 → reason = no_vectors（未配置本地 embedding 的真实默认态）；
 *  5. 私密条目不进原型种子（隐私条目连向量都不该参与），也不被语义判定。
 *
 * 向量一律用二维合成数据（[1,0] 敏感轴 / [0,1] 普通轴），不依赖任何 embedding 服务。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import type { Store } from '../../src/db/store'
import { bookmarkGate } from '../../src/services/sensitive/sensitive'
import { SensitiveSemanticIndex } from '../../src/services/sensitive/sensitive-semantic'

let env: TestEnv | undefined
afterEach(() => env?.cleanup())

function addBookmark(store: Store, opts: { url: string; title?: string; private?: boolean }): string {
    const id = `bm-${Math.random().toString(36).slice(2, 10)}`
    const folder = store.ensurePath(['回归'])
    const ts = new Date().toISOString()
    store.db
        .prepare(
            "INSERT INTO bookmarks (id, folder_id, url_raw, url_canonical, title, status, added_at, pinned, is_private, created_at) VALUES (?,?,?,?,?,'normal',?,0,?,?)",
        )
        .run(id, folder.id, opts.url, opts.url, opts.title ?? '普通标题', ts, opts.private ? 1 : 0, ts)
    return id
}

function embed(store: Store, id: string, vec: number[]): void {
    store.setBookmarkEmbedding(id, vec, `fp-${id}`, 'test-embed')
}

/** 种子：5 条词表命中（host 带 porn）+ 5 条普通，分别落在敏感轴与普通轴 */
function seedPrototypes(store: Store): void {
    for (let i = 0; i < 5; i++) {
        const id = addBookmark(store, { url: `https://pornmix${i}.example/watch/${i}` })
        embed(store, id, [1, 0])
    }
    for (let i = 0; i < 5; i++) {
        const id = addBookmark(store, { url: `https://docs-portal${i}.example/guide/${i}` })
        embed(store, id, [0, 1])
    }
}

describe('D124 语义第二道闸', () => {
    it('出网闸：语义判定为第二层，词表未命中时按 margin 拦截', () => {
        env = makeEnv(null)
        seedPrototypes(env.store)
        const risky = addBookmark(env.store, { url: 'https://weekend-relax.example/a', title: '周末放松一下' })
        embed(env.store, risky, [0.98, 0.2])
        const benign = addBookmark(env.store, { url: 'https://plain-blog.example/b', title: '部署手册' })
        embed(env.store, benign, [0.2, 0.98])

        const wordsOnly = bookmarkGate(env.store)
        const riskyRow = env.store.getBookmark(risky)!
        const benignRow = env.store.getBookmark(benign)!
        expect(wordsOnly(riskyRow)).toBeNull()
        expect(wordsOnly(benignRow)).toBeNull()

        const index = new SensitiveSemanticIndex(env.store)
        const withSemantic = bookmarkGate(env.store, { semantic: index })
        expect(withSemantic(riskyRow)).toBe('semantic')
        expect(withSemantic(benignRow)).toBeNull()
        expect(index.info()).toMatchObject({ available: true, reason: 'ready', sensitiveCount: 5 })
        expect(index.info().normalCount).toBeGreaterThanOrEqual(5)
    })

    it('体检叠加：semantic=1 抬到 high 并带语义信号；不启用时与纯词表一致', async () => {
        env = makeEnv(null)
        seedPrototypes(env.store)
        const risky = addBookmark(env.store, { url: 'https://weekend-relax.example/a', title: '周末放松一下' })
        embed(env.store, risky, [0.98, 0.2])

        const plain = (await (await env.app.request('/api/v1/sensitive/audit')).json()) as {
            candidates: Array<{ bookmarkId: string }>
            semantic?: unknown
        }
        expect(plain.candidates.map(c => c.bookmarkId)).not.toContain(risky)
        expect(plain.semantic).toBeUndefined()

        const withSem = (await (await env.app.request('/api/v1/sensitive/audit?semantic=1')).json()) as {
            candidates: Array<{ bookmarkId: string; tier: string; signals: string[] }>
            semantic: { layer: { available: boolean; reason: string }; judged: number; flagged: number }
        }
        const hit = withSem.candidates.find(c => c.bookmarkId === risky)
        expect(hit?.tier).toBe('high')
        expect(hit?.signals.some(s => s.startsWith('语义相似'))).toBe(true)
        expect(withSem.semantic.layer).toMatchObject({ available: true, reason: 'ready' })
        expect(withSem.semantic.flagged).toBeGreaterThanOrEqual(1)
        expect(withSem.semantic.judged).toBeGreaterThanOrEqual(1)
    })

    it('原型成员不足：语义层不可用，判定退化为词表', async () => {
        env = makeEnv(null)
        // 3 条命中（<5）→ 敏感原型不成立
        for (let i = 0; i < 3; i++) {
            const id = addBookmark(env.store, { url: `https://pornmix${i}.example/x` })
            embed(env.store, id, [1, 0])
        }
        for (let i = 0; i < 5; i++) {
            const id = addBookmark(env.store, { url: `https://docs-portal${i}.example/g` })
            embed(env.store, id, [0, 1])
        }
        const risky = addBookmark(env.store, { url: 'https://weekend-relax.example/a', title: '周末放松一下' })
        embed(env.store, risky, [0.98, 0.2])

        const index = new SensitiveSemanticIndex(env.store)
        expect(index.info()).toMatchObject({ available: false, reason: 'insufficient_seeds', sensitiveCount: 3 })
        expect(index.judge(risky)).toBeNull()
        expect(bookmarkGate(env.store, { semantic: index })(env.store.getBookmark(risky)!)).toBeNull()

        const res = (await (await env.app.request('/api/v1/sensitive/audit?semantic=1')).json()) as {
            candidates: Array<{ bookmarkId: string }>
            semantic: { layer: { available: boolean; reason: string } }
        }
        expect(res.semantic.layer).toMatchObject({ available: false, reason: 'insufficient_seeds' })
        expect(res.candidates.map(c => c.bookmarkId)).not.toContain(risky)
    })

    it('零向量（未配置本地 embedding 的默认态）：layer 报 no_vectors，闸不拦', async () => {
        env = makeEnv(null)
        const target = addBookmark(env.store, { url: 'https://weekend-relax.example/a', title: '周末放松一下' })
        const index = new SensitiveSemanticIndex(env.store)
        expect(index.info()).toMatchObject({ available: false, reason: 'no_vectors', embedded: 0 })
        expect(index.judge(target)).toBeNull()
        expect(bookmarkGate(env.store, { semantic: index })(env.store.getBookmark(target)!)).toBeNull()

        const res = (await (await env.app.request('/api/v1/sensitive/audit?semantic=1')).json()) as {
            semantic: { layer: { reason: string; available: boolean } }
        }
        expect(res.semantic.layer).toMatchObject({ available: false, reason: 'no_vectors' })
    })

    it('私密条目不进原型种子，也不会被语义判定放行/拦截', () => {
        env = makeEnv(null)
        seedPrototypes(env.store)
        // 私密 + 敏感向量：按 5 条命中门槛，若它被算作种子会得到 6 条 → 断言 sensitiveCount 仍为 5
        const priv = addBookmark(env.store, { url: 'https://pornmix-priv.example/x', private: true })
        embed(env.store, priv, [1, 0])

        const index = new SensitiveSemanticIndex(env.store)
        expect(index.info().sensitiveCount).toBe(5)
        // 私密条目在闸里走 private 分支，语义层不参与
        expect(bookmarkGate(env.store, { semantic: index })(env.store.getBookmark(priv)!)).toBe('private')
    })
})
