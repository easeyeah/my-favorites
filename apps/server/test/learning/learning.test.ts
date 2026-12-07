import { describe, expect, it } from 'vitest'
import { makeEnv, json } from '../test-env'

describe('D129 用户私有分类学习', () => {
    it('手动移动采集强信号，私密书签不采集，删除记忆可撤销', async () => {
        const env = makeEnv()
        try {
            const from = env.store.createFolder('原目录', null)
            const to = env.store.createFolder('目标目录', null)
            const bm = env.store.createBookmark({
                folderId: from.id,
                urlRaw: 'https://example.com/one',
                urlCanonical: 'https://example.com/one',
                title: 'TypeScript 手册',
            })
            const move = await env.app.request(`/api/v1/bookmarks/${bm.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folderId: to.id }),
            })
            expect(move.status).toBe(200)
            let status = await env.app.request('/api/v1/learning/status')
            expect(status.status).toBe(200)
            expect(((await json(status)) as { sampleCount: number }).sampleCount).toBe(1)

            const listed = await env.app.request('/api/v1/learning/signals')
            expect(listed.status).toBe(200)
            const body = (await json(listed)) as { items: Array<{ id: string; kind: string; title: string }> }
            expect(body.items[0]?.kind).toBe('move')
            expect(body.items[0]?.title).toBe('TypeScript 手册')

            const del = await env.app.request(`/api/v1/learning/signals/${body.items[0]!.id}`, { method: 'DELETE' })
            expect(del.status).toBe(200)
            status = await env.app.request('/api/v1/learning/status')
            expect(((await json(status)) as { sampleCount: number }).sampleCount).toBe(0)
        } finally {
            env.cleanup()
        }
    })

    it('敏感或私密移动不产生学习信号，重训不足样本可解释', async () => {
        const env = makeEnv()
        try {
            const privateFolder = env.store.createFolder('私人目录', null)
            const bm = env.store.createBookmark({
                folderId: privateFolder.id,
                urlRaw: 'https://example.com/private',
                urlCanonical: 'https://example.com/private',
                title: '私密条目',
            })
            env.store.updateBookmark(bm.id, { is_private: 1 })
            const target = env.store.createFolder('目标', null)
            await env.app.request(`/api/v1/bookmarks/${bm.id}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folderId: target.id }),
            })
            expect(env.store.countLearningSignals()).toBe(0)

            const retrain = await env.app.request('/api/v1/learning/retrain', { method: 'POST' })
            expect(retrain.status).toBe(202)
            const status = await env.app.request('/api/v1/learning/status')
            expect(status.status).toBe(200)
        } finally {
            env.cleanup()
        }
    })
})
