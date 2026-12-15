import { afterEach, describe, expect, it } from 'vitest'
import http from 'node:http'
import { createEmbedFn, EmbedProtoService, embedConfigFromEnv } from '../../src/services/embedding/embed-proto'
import { Pipeline } from '../../src/services/pipeline'
import { makeEnv, type TestEnv } from '../test-env'
import { sha256Text } from '../../src/security/hash'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

const DIM = 8
const vecA = () => {
    const v = new Array(DIM).fill(0)
    v[0] = 1
    return v
}
const vecB = () => {
    const v = new Array(DIM).fill(0)
    v[1] = 1
    return v
}
const mix = (a: number, b: number) => {
    const v = new Array(DIM).fill(0)
    v[0] = a
    v[1] = b
    return v
}
const FP = 'fp-seed'

type StoreOf = TestEnv['store']

async function seedFolder(store: StoreOf, name: string, vec: () => number[], n: number) {
    const folder = store.ensurePath([name])
    for (let i = 0; i < n; i++) {
        const bm = store.createBookmark({
            folderId: folder.id,
            urlRaw: `https://${name}-${i}.example.com/`,
            urlCanonical: `https://${name}-${i}.example.com/`,
            title: `${name} bookmark ${i}`,
            urlKeyVersion: 1,
        })
        store.setBookmarkEmbedding(bm.id, vec(), FP, 'test-model')
    }
    return folder
}

const buildSvc = (store: StoreOf, embedFn?: (inputs: string[]) => Promise<number[][]>) =>
    new EmbedProtoService(store, embedFn ?? null, 'test-model')

describe('D97 embedding and folder prototypes', () => {
    it('createEmbedFn: OpenAI batch + index alignment + auth header', async () => {
        const bodies: Array<Record<string, unknown>> = []
        const headers: Array<Record<string, string>> = []
        const server = http.createServer((req, res) => {
            let body = ''
            req.on('data', d => (body += d))
            req.on('end', () => {
                bodies.push(JSON.parse(body) as Record<string, unknown>)
                headers.push(req.headers as Record<string, string>)
                const payload = JSON.parse(body) as { input: string[] }
                res.writeHead(200, { 'content-type': 'application/json' })
                res.end(
                    JSON.stringify({
                        data: payload.input.map((_, i) => ({
                            index: i,
                            embedding: new Array(4).fill(i === 1 ? 0.5 : 0.1),
                        })),
                    }),
                )
            })
        })
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
        try {
            const port = (server.address() as { port: number }).port
            const fn = createEmbedFn({ baseUrl: `http://127.0.0.1:${port}/v1`, model: 'bge-m3', apiKey: 'sk-test' })
            const out = await fn(['a', 'b', 'c'])
            expect(out.length).toBe(3)
            expect(out[1]![0]).toBe(0.5)
            expect(bodies[0]).toMatchObject({ model: 'bge-m3', input: ['a', 'b', 'c'] })
            expect(headers[0]!.authorization).toBe('Bearer sk-test')
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()))
        }
    })

    it('embedPending: writes vector+fingerprint; skips unchanged; re-embeds on title change', async () => {
        env = makeEnv(null)
        let calls = 0
        const svc = buildSvc(env.store, async () => {
            calls += 1
            return [vecA()]
        })
        const folder = env.store.ensurePath(['sort'])
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://x.example.com/',
            urlCanonical: 'https://x.example.com/',
            title: 'title-one',
            urlKeyVersion: 1,
        })
        await svc.embedPending([bm.id])
        expect(calls).toBe(1)
        expect(env.store.getBookmarkEmbedding(bm.id)).toBeDefined()
        await svc.embedPending([bm.id])
        expect(calls).toBe(1)
        env.store.updateBookmark(bm.id, { title: 'title-two' })
        await svc.embedPending([bm.id])
        expect(calls).toBe(2)
    })

    it('private bookmarks never embedded (red line)', async () => {
        env = makeEnv(null)
        const svc = buildSvc(env.store, async () => [vecA()])
        const folder = env.store.ensurePath(['sort'])
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://priv.example.com/',
            urlCanonical: 'https://priv.example.com/',
            title: 'secret',
            urlKeyVersion: 1,
        })
        env.store.updateBookmark(bm.id, { is_private: 1 })
        await svc.embedPending([bm.id])
        expect(env.store.getBookmarkEmbedding(bm.id)).toBeUndefined()
    })

    it('embed failure recorded in fail_reason (observable)', async () => {
        env = makeEnv(null)
        const svc = buildSvc(env.store, async () => {
            throw new Error('embed_down')
        })
        const folder = env.store.ensurePath(['sort'])
        const bm = env.store.createBookmark({
            folderId: folder.id,
            urlRaw: 'https://f.example.com/',
            urlCanonical: 'https://f.example.com/',
            title: 'failing',
            urlKeyVersion: 1,
        })
        await svc.embedPending([bm.id])
        const row = env.store.db
            .prepare('SELECT fail_reason FROM bookmark_embedding WHERE bookmark_id = ?')
            .get(bm.id) as { fail_reason: string } | undefined
        expect(row?.fail_reason).toContain('embed_down')
    })

    it('prototype recompute + margin gate + small-folder gate + pref override', async () => {
        env = makeEnv(null)
        const svc = buildSvc(env.store, async () => [vecA()])
        const fa = await seedFolder(env.store, 'A', vecA, 6)
        const fb = await seedFolder(env.store, 'B', vecB, 6)
        const fc = await seedFolder(env.store, 'C', vecA, 3)
        env.store.markPrototypesDirty([fa.id, fb.id, fc.id])
        await svc.recomputeDirty()

        const protos = env.store.getFolderPrototypes()
        expect(protos.length).toBe(3)
        expect(protos.find(p => p.name === 'A')?.memberCount).toBe(6)

        const staging = env.store.ensurePath(['staging'])
        const near = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://near.example.com/',
            urlCanonical: 'https://near.example.com/',
            title: 'near-a',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(near.id, mix(0.98, 0.02), 'fp-near', 'test-model')
        const verdict = svc.classify(near.id)!
        expect(verdict.direct).toBe(true)
        expect(verdict.top[0]!.folderId).toBe(fa.id)
        expect(verdict.hints.length).toBeGreaterThan(1)

        env.store.setPref('proto_margin_threshold', 0.999)
        expect(svc.classify(near.id)!.direct).toBe(false)
        env.store.setPref('proto_margin_threshold', 0.05)

        const mid = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://mid.example.com/',
            urlCanonical: 'https://mid.example.com/',
            title: 'middle',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(mid.id, mix(0.52, 0.5), 'fp-mid', 'test-model')
        const midV = svc.classify(mid.id)!
        expect(midV.direct).toBe(false)
        expect(midV.hints.length).toBe(2) // 仅 A/B 两个候选目录

        const plain = env.store.createBookmark({
            folderId: fa.id,
            urlRaw: 'https://plain.example.com/',
            urlCanonical: 'https://plain.example.com/',
            title: 'no-vec',
            urlKeyVersion: 1,
        })
        expect(svc.classify(plain.id)).toBeNull()

        const nearC = env.store.createBookmark({
            folderId: fc.id,
            urlRaw: 'https://nearc.example.com/',
            urlCanonical: 'https://nearc.example.com/',
            title: 'near-c',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(nearC.id, vecA(), 'fp-nearc', 'test-model')
        const cV = svc.classify(nearC.id)!
        expect(cV.top.some(t => t.folderId === fc.id)).toBe(false)

        const member = env.store.db.prepare('SELECT id FROM bookmarks WHERE folder_id = ? LIMIT 1').get(fa.id) as {
            id: string
        }
        env.store.moveBookmark(member.id, fb.id)
        expect(env.store.getDirtyPrototypeFolders(10).length).toBeGreaterThan(0)
        await svc.recomputeDirty()
        const aAfter = env.store.getFolderPrototypes().find(p => p.name === 'A')!
        expect(aAfter.memberCount).toBe(5)
    })

    it('processInbox: margin direct placement (short tx + version) and protoCandidates hint to LLM', async () => {
        const seenMessages: Array<{ role: string; content: string }> = []
        const llm = {
            chatJson: async (messages: Array<{ role: string; content: string }>) => {
                seenMessages.push(...messages)
                return { results: [{ index: 0, category: 'B', confidence: 0.9 }] }
            },
        }
        env = makeEnv(null)
        const svc = buildSvc(env.store, async () => [vecA()])
        const fa = await seedFolder(env.store, 'A', vecA, 6)
        const fb = await seedFolder(env.store, 'B', vecB, 6)
        env.store.markPrototypesDirty([fa.id, fb.id])
        await svc.recomputeDirty()

        const inbox = env.store.inboxFolder() ?? env.store.createFolder('INBOX-TEST', null, 'user', true)
        const direct = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://d.example.com/',
            urlCanonical: 'https://d.example.com/',
            title: 'direct-item',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(direct.id, mix(0.98, 0.02), 'fp-d', 'test-model')
        const hinted = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://h.example.com/',
            urlCanonical: 'https://h.example.com/',
            title: 'hinted-item',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(hinted.id, mix(0.52, 0.5), 'fp-h', 'test-model')

        const pipeline = new Pipeline(env.store, () => llm as never, { proto: svc })
        const result = await pipeline.processInbox([direct.id, hinted.id], inbox.id, {})

        expect(result.moved.some(m => m.id === direct.id && m.source === 'proto')).toBe(true)
        expect(env.store.getBookmark(direct.id)?.folder_id).toBe(fa.id)

        const userMsg = seenMessages.find(m => m.role === 'user')
        expect(userMsg).toBeDefined()
        expect(userMsg!.content).toContain('protoCandidates')

        const version = env.store.db
            .prepare(
                "SELECT actions FROM organize_version WHERE actions LIKE '%inbox_proto%' ORDER BY created_at DESC LIMIT 1",
            )
            .get() as { actions: string } | undefined
        expect(version).toBeDefined()
        const actions = JSON.parse(version!.actions) as Array<{ type: string; meta?: string }>
        expect(actions.some(a => a.type === 'move' && a.meta === 'inbox_proto')).toBe(true)

        const st = env.store.db.prepare('SELECT state FROM inbox_state WHERE bookmark_id = ?').get(direct.id) as {
            state: string
        }
        expect(st.state).toBe('placed')
        expect(result.left.every(l => l.id !== direct.id)).toBe(true)
        expect(fb).toBeDefined()
    })

    it('processInbox: hierarchical AI category — D144 起在复用的编号父下续建子目录', async () => {
        const llm = {
            chatJson: async () => ({
                results: [{ index: 0, category: 'AI/大模型API', confidence: 0.92 }],
            }),
        }
        env = makeEnv(null)
        const existing = env.store.createFolder('A AI', null, 'user')
        const inbox = env.store.inboxFolder() ?? env.store.createFolder('INBOX-TEST', null, 'user', true)
        const bookmark = env.store.createBookmark({
            folderId: inbox.id,
            urlRaw: 'https://api.example-ai.test/',
            urlCanonical: 'https://api.example-ai.test/',
            title: '新的大模型 API 服务',
            urlKeyVersion: 1,
        })

        const pipeline = new Pipeline(env.store, () => llm as never)
        const result = await pipeline.processInbox([bookmark.id], inbox.id, {})

        // D131 旧行为 = 路径停在最深已有祖先（A AI）；D144 用户拍板按分隔符建子目录：
        // 祖先照常复用，模型声明的子级在其下补建，书签落子级
        expect(result.moved).toContainEqual(expect.objectContaining({ id: bookmark.id, to: '大模型API' }))
        const leaf = env.store.getBookmark(bookmark.id)?.folder_id
        expect(env.store.getFolder(leaf!)?.name).toBe('大模型API')
        expect(env.store.getFolder(leaf!)?.parent_id).toBe(existing.id)
        // 绝不落「AI/大模型API」带分隔符的单体目录名，也不重复建顶级「AI」
        expect(env.store.listFolders().some(folder => folder.name === 'AI/大模型API')).toBe(false)
        expect(env.store.listFolders().filter(f => f.name === 'AI' && !f.parent_id)).toHaveLength(0)
    })

    it('embedConfigFromEnv: unset returns null; configured normalizes trailing slash', () => {
        const saved = process.env.EMBED_BASE_URL
        delete process.env.EMBED_BASE_URL
        expect(embedConfigFromEnv()).toBeNull()
        process.env.EMBED_BASE_URL = 'http://x/v1/'
        const cfg = embedConfigFromEnv()
        expect(cfg?.baseUrl).toBe('http://x/v1')
        expect(cfg?.model).toBe('bge-m3')
        if (saved === undefined) delete process.env.EMBED_BASE_URL
        else process.env.EMBED_BASE_URL = saved
    })
})

import { OrganizeTaskService } from '../../src/services/organize/organize-task'

describe('D97 二阶段：偏好记忆与 rule_only 原型直出', () => {
    it('偏好记忆：撤销过的自动移动 → 相似条目降级不直出并给 warning', async () => {
        env = makeEnv(null)
        const fa = await seedFolder(env.store, 'A', vecA, 6)
        const fb = await seedFolder(env.store, 'B', vecB, 6)
        env.store.markPrototypesDirty([fa.id, fb.id])
        const svc = buildSvc(env.store, async () => [vecA()])
        await svc.recomputeDirty()

        const staging = env.store.ensurePath(['staging'])
        const near = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://near2.example.com/',
            urlCanonical: 'https://near2.example.com/',
            title: 'near-a-two',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(near.id, mix(0.98, 0.02), 'fp-n2', 'test-model')
        expect(svc.classify(near.id)!.direct).toBe(true)

        // 造一条被撤销的自动移动：相似书签曾自动移入 A，用户撤销（reverted=1）
        const victim = env.store.createBookmark({
            folderId: fb.id,
            urlRaw: 'https://victim.example.com/',
            urlCanonical: 'https://victim.example.com/',
            title: 'victim',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(victim.id, mix(0.9, 0.1), 'fp-v', 'test-model')
        env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: victim.id,
                fromFolderId: fb.id,
                toFolderId: fa.id,
                meta: 'inbox_rule',
            },
        ])
        env.store.db.prepare('UPDATE organize_version SET reverted = 1').run()

        const svc2 = buildSvc(env.store) // 新实例绕过 60s 负例缓存
        const v2 = svc2.classify(near.id)!
        expect(v2.direct).toBe(false)
        expect(v2.warning).toContain('A')
        // 只降不升：负例不把低 margin 条目提成直出
        const mid = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://mid2.example.com/',
            urlCanonical: 'https://mid2.example.com/',
            title: 'mid-two',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(mid.id, mix(0.52, 0.5), 'fp-m2', 'test-model')
        expect(svc2.classify(mid.id)!.direct).toBe(false)
    })

    it('收纳盒归位：负例降级条目把 protoWarning 注入 LLM prompt', async () => {
        const seenMessages: Array<{ role: string; content: string }> = []
        const llm = {
            chatJson: async (messages: Array<{ role: string; content: string }>) => {
                seenMessages.push(...messages)
                return { results: [{ index: 0, category: 'B', confidence: 0.9 }] }
            },
        }
        env = makeEnv(null)
        const fa = await seedFolder(env.store, 'A', vecA, 6)
        const fb = await seedFolder(env.store, 'B', vecB, 6)
        env.store.markPrototypesDirty([fa.id, fb.id])
        const svc = buildSvc(env.store, async () => [vecA()])
        await svc.recomputeDirty()

        const staging = env.store.ensurePath(['staging'])
        const victim = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://victim2.example.com/',
            urlCanonical: 'https://victim2.example.com/',
            title: 'victim-two',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(victim.id, mix(0.9, 0.1), 'fp-v2', 'test-model')
        env.store.saveVersion(null, [
            {
                type: 'move',
                bookmarkId: victim.id,
                fromFolderId: staging.id,
                toFolderId: fa.id,
                meta: 'inbox_rule',
            },
        ])
        env.store.db.prepare('UPDATE organize_version SET reverted = 1').run()

        const item = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://near3.example.com/',
            urlCanonical: 'https://near3.example.com/',
            title: 'near-a-three',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(item.id, mix(0.98, 0.02), 'fp-n3', 'test-model')

        const pipeline = new Pipeline(env.store, () => llm as never, { proto: svc })
        console.log('DBG verdict:', JSON.stringify(svc.classify(item.id)))
        await pipeline.processInbox([item.id], staging.id, {})
        const userMsg = seenMessages.find(m => m.role === 'user')!
        expect(userMsg).toBeDefined()
        expect(userMsg.content).toContain('protoWarning')
        expect(userMsg.content).toContain('A')
    })

    it('rule_only 升级：无模型整理接入原型 margin 直出', async () => {
        env = makeEnv(null)
        const svc = buildSvc(env.store, async () => [vecA()])
        const fa = await seedFolder(env.store, 'A', vecA, 6)
        const fb = await seedFolder(env.store, 'B', vecB, 6)
        env.store.markPrototypesDirty([fa.id, fb.id])
        await svc.recomputeDirty()
        const staging = env.store.ensurePath(['staging'])
        const near = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://r-near.example.com/',
            urlCanonical: 'https://r-near.example.com/',
            title: 'rule-near-a',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(near.id, mix(0.98, 0.02), 'fp-rn', 'test-model')
        const mid = env.store.createBookmark({
            folderId: staging.id,
            urlRaw: 'https://r-mid.example.com/',
            urlCanonical: 'https://r-mid.example.com/',
            title: 'rule-middle',
            urlKeyVersion: 1,
        })
        env.store.setBookmarkEmbedding(mid.id, mix(0.52, 0.5), 'fp-rm', 'test-model')

        const pipeline = new Pipeline(env.store, () => null, { proto: svc })
        const tasks = new OrganizeTaskService(
            env.store,
            () => null,
            pipeline,
            env.organize,
            () => ['self'],
        )
        const { task } = await tasks.create({ folderId: staging.id }, `d97-p2-${Date.now()}`)
        await tasks.idle()
        const row = env.store.db.prepare('SELECT status, moved FROM organize_task WHERE id = ?').get(task.id) as {
            status: string
            moved: number
        }
        expect(row.status).toBe('completed_with_issues') // rule_only 恒带需说明
        expect(row.moved).toBe(1)
        expect(row.moved).toBeLessThan(2)
        expect(env.store.getBookmark(near.id)?.folder_id).toBe(fa.id)
        expect(env.store.getBookmark(mid.id)?.folder_id).toBe(staging.id)
    })

    it('sweep 防饿死：嵌入缺失/失败/最老优先（created_at 降序窗口曾饿死全部积压）', async () => {
        env = makeEnv(null)
        let calls = 0
        const svc = new EmbedProtoService(
            env.store,
            async inputs => {
                calls += 1
                return inputs.map(() => vecA()) // 每个输入一个向量（批量契约）
            },
            'test-model',
        )
        const folder = env.store.ensurePath(['starve'])
        const ids: string[] = []
        for (let i = 0; i < 6; i++) {
            const bm = env.store.createBookmark({
                folderId: folder.id,
                urlRaw: `https://st${i}.example.com/`,
                urlCanonical: `https://st${i}.example.com/`,
                title: `st-${i}`,
                urlKeyVersion: 1,
            })
            ids.push(bm.id)
        }
        await svc.embedPending(ids)
        expect(calls).toBe(1) // 6 条合并一批（BATCH=16）
        // 错开嵌入行时间戳（raw SQL，确定性）：ids[0] 最老，其余次之
        env.store.db
            .prepare('UPDATE bookmark_embedding SET updated_at = ? WHERE bookmark_id = ?')
            .run('2020-01-01T00:00:00.000Z', ids[0]!)
        for (const id of ids.slice(1)) {
            env.store.db
                .prepare('UPDATE bookmark_embedding SET updated_at = ? WHERE bookmark_id = ?')
                .run('2021-01-01T00:00:00.000Z', id)
        }
        // 最老条目输入变更（指纹失配）——旧排序（created_at DESC 窗口）看不见它 → 饿死
        env.store.updateBookmark(ids[0]!, { title: 'changed-title' })
        const r = await svc.sweepOnce(1) // 窗口 = limit*4 = 4
        expect(r.embedded).toBe(1)
        const emb = env.store.getBookmarkEmbedding(ids[0]!)
        expect(emb?.fingerprint).toBe(sha256Text('changed-title'))
    })
})
