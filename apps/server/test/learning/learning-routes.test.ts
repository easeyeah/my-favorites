/**
 * D135 回归：learning 路由面（此前 12 端点只有 2 用例，predict/discover/candidates/feedback/rollback/reset 裸奔）
 * + predictor/candidates 批量向量化后的行为等价。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, json, type TestEnv } from '../test-env'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

const post = (path: string, body?: unknown) =>
    env!.app.request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })

function seedBookmark(folderId: string, n: string, vec?: number[]) {
    const bm = env!.store.createBookmark({
        folderId,
        urlRaw: `https://example.com/${n}`,
        urlCanonical: `https://example.com/${n}`,
        title: n,
    })
    if (vec) env!.store.setBookmarkEmbedding(bm.id, vec, `fp-${n}`, 'test-model')
    return bm
}

/** 通过真实 PATCH 移动产生学习信号（与用户动作同链路） */
async function moveSignal(bmId: string, toFolderId: string) {
    const res = await env!.app.request(`/api/v1/bookmarks/${bmId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: toFolderId }),
    })
    expect(res.status).toBe(200)
}

describe('D135：/learning/predict（近邻记忆预测）', () => {
    it('相似向量 + 移动信号 → 命中目标目录；无向量 → found:false；缺参 → 400', async () => {
        env = makeEnv()
        const target = env.store.createFolder('开发', null)
        const other = env.store.createFolder('视频', null)
        // 3 条信号书签：向量 [1,0,0]，移动到「开发」
        for (let i = 0; i < 3; i++) {
            const bm = seedBookmark(other.id, `sig-${i}`, [1, 0, 0])
            await moveSignal(bm.id, target.id)
        }
        const probe = seedBookmark(other.id, 'probe', [1, 0, 0])
        const hit = await post('/api/v1/learning/predict', { bookmarkId: probe.id })
        const body = (await json(hit)) as { found: boolean; topFolderId: string; confidence: number }
        expect(body.found).toBe(true)
        expect(body.topFolderId).toBe(target.id)
        expect(body.confidence).toBeGreaterThan(0.72)

        const noVec = seedBookmark(other.id, 'no-vec')
        const miss = await post('/api/v1/learning/predict', { bookmarkId: noVec.id })
        expect(((await json(miss)) as { found: boolean }).found).toBe(false)

        const bad = await post('/api/v1/learning/predict', {})
        expect(bad.status).toBe(400)
    })
})

describe('D135：/learning/discover + candidates（聚类候选全链路）', () => {
    it('8 条同向量无信号书签 → 候选；accept 建目录并整批移动（可撤销版本）；dismiss 关闭', async () => {
        env = makeEnv()
        const src = env.store.createFolder('待聚类', null)
        for (let i = 0; i < 8; i++) seedBookmark(src.id, `cluster-${i}`, [1, 0, 0])
        // 不足门槛的散点不建候选
        seedBookmark(src.id, 'lonely', [0, 1, 0])

        const discover = await post('/api/v1/learning/discover')
        expect(((await json(discover)) as { created: number }).created).toBe(1)

        const list = await env.app.request('/api/v1/learning/candidates')
        const items = ((await json(list)) as { items: Array<{ id: string; sample_ids: string }> }).items
        expect(items.length).toBe(1)
        const cand = items[0]!
        expect((JSON.parse(cand.sample_ids) as string[]).length).toBe(8)

        const accept = await post(`/api/v1/learning/candidates/${cand.id}/accept`, { label: '聚类新目录' })
        expect(accept.status).toBe(201)
        const acc = (await json(accept)) as { folder: { id: string }; moved: number; versionId: string | null }
        expect(acc.moved).toBe(8)
        expect(acc.versionId).toBeTruthy()
        expect(env.store.getFolder(acc.folder.id)?.name).toBe('聚类新目录')

        // 再 discover：已接受候选与信号书签不再重复建
        const again = await post('/api/v1/learning/discover')
        expect(((await json(again)) as { created: number }).created).toBe(0)

        const unknown = await post('/api/v1/learning/candidates/nope/dismiss')
        expect(unknown.status).toBe(404)
    })

    it('dismiss 关闭候选；accept 带不存在父目录 → 400', async () => {
        env = makeEnv()
        const src = env.store.createFolder('待聚类2', null)
        for (let i = 0; i < 8; i++) seedBookmark(src.id, `c2-${i}`, [0, 0, 1])
        await post('/api/v1/learning/discover')
        const list = await env.app.request('/api/v1/learning/candidates')
        const cand = ((await json(list)) as { items: Array<{ id: string }> }).items[0]!
        const badParent = await post(`/api/v1/learning/candidates/${cand.id}/accept`, { parentFolderId: 'nope' })
        expect(badParent.status).toBe(400)
        const dismiss = await post(`/api/v1/learning/candidates/${cand.id}/dismiss`)
        expect(dismiss.status).toBe(200)
        const after = await env.app.request('/api/v1/learning/candidates')
        expect(((await json(after)) as { total: number }).total).toBe(0)
    })
})

describe('D135：/learning/feedback / rollback / reset', () => {
    it('feedback 记录显式信号；私密书签拒绝；缺参 400', async () => {
        env = makeEnv()
        const from = env.store.createFolder('甲', null)
        const to = env.store.createFolder('乙', null)
        const bm = seedBookmark(from.id, 'fb')
        const ok = await post('/api/v1/learning/feedback', { bookmarkId: bm.id, toFolderId: to.id, kind: 'explicit' })
        expect(ok.status).toBe(200)
        expect(env.store.countLearningSignals()).toBe(1)

        env.store.updateBookmark(bm.id, { is_private: 1 })
        const denied = await post('/api/v1/learning/feedback', { bookmarkId: bm.id, toFolderId: to.id, kind: 'reject' })
        expect(denied.status).toBe(400)
        expect(((await json(denied)) as { error: string }).error).toBe('signal_not_recordable')

        const bad = await post('/api/v1/learning/feedback', { bookmarkId: bm.id })
        expect(bad.status).toBe(400)
    })

    it('rollback 无历史模型 → 400 可解释；reset 清空信号与模型', async () => {
        env = makeEnv()
        const rb = await post('/api/v1/learning/rollback')
        expect(rb.status).toBe(400)
        expect(((await json(rb)) as { error: string }).error).toBe('no_previous_model')

        const from = env.store.createFolder('丙', null)
        const to = env.store.createFolder('丁', null)
        const bm = seedBookmark(from.id, 'reset-me')
        await moveSignal(bm.id, to.id)
        expect(env.store.countLearningSignals()).toBe(1)
        const reset = await post('/api/v1/learning/reset')
        expect(reset.status).toBe(200)
        expect(env.store.countLearningSignals()).toBe(0)
    })
})
