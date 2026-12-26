/**
 * D252：完整视野、两种方式都映射已有目录、过程事件、清缓存、合并空壳。
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'
import { assembleOrganizeVision } from '../../src/services/organize/agent-vision'
import { auditStructure } from '../../src/services/organize/agent-structure'

let env: TestEnv

beforeEach(() => {
    env = makeEnv()
})
afterEach(() => env.close())

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `d252-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}

describe('D252 整理 Agent', () => {
    it('完整视野列出普通目录和可外发标题，不含私人收藏', async () => {
        await ingest([
            { url: 'https://d252.example/a', title: '公开甲', folderPath: ['开发'] },
            { url: 'https://d252.example/b', title: '公开乙', folderPath: ['开发', '前端'] },
        ])
        env.store.createFolder('私人收藏', null, 'user', false, 'bar')
        const vision = assembleOrganizeVision(env.store)
        expect(vision.folderCount).toBeGreaterThan(0)
        expect(vision.listedTitles).toBeGreaterThanOrEqual(2)
        expect(vision.folders.some(f => f.path.includes('私人收藏'))).toBe(false)
        expect(vision.truncatedFolders).toBe(0)
    })

    it('按内容规划也会体检出可复用目录', async () => {
        env.store.setPref('organize_prefer_existing_dirs', false)
        await ingest([{ url: 'https://d252.example/c', title: '浏览器甲', folderPath: ['软件', '浏览器'] }])
        const plan = auditStructure(assembleOrganizeVision(env.store), false)
        expect(plan.reuse.some(r => r.path.join('/') === '软件/浏览器')).toBe(true)
    })

    it('主题标成网站入口的教程页仍进入资料分流', async () => {
        const { client } = (() => {
            const client = {
                chatJson: async (messages: Array<{ role: string; content: string }>) => {
                    const system = messages.find(m => m.role === 'system')?.content ?? ''
                    const user = messages.find(m => m.role === 'user')?.content ?? ''
                    if (system.includes('书签整理助手')) {
                        const items = JSON.parse(user) as Array<{ index: number; title: string }>
                        return {
                            results: items.map(it => ({
                                index: it.index,
                                use: 'site',
                                topic: '开发',
                                subtopic: '',
                                confidence: 0.9,
                                reason: '入口',
                                evidence: it.title.slice(0, 8),
                            })),
                        }
                    }
                    if (system.includes('合并语义相同')) return { topics: [] }
                    if (system.includes('书签目录规划助手')) {
                        const payload = JSON.parse(user) as { nodes: Array<{ key: string }> }
                        return { nodes: payload.nodes.map(n => ({ key: n.key, reuseId: null, place: 'inside' })) }
                    }
                    const payload = JSON.parse(user) as { items: Array<{ index: number }> }
                    return {
                        results: payload.items.map(it => ({
                            index: it.index,
                            material: true,
                            confidence: 0.95,
                            category: ['技术开发', '容器'],
                        })),
                    }
                },
            }
            return { client }
        })()
        env.close()
        env = makeEnv(client as never, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () =>
                    Buffer.from(`<html><body><article>${'这是一段足够长的正文内容，用于验证资料识别与分类。'.repeat(30)}</article></body></html>`),
                dispose: () => undefined,
            }),
        })
        await ingest([
            {
                url: 'https://docs.d252.example/guide/docker.html',
                title: 'Docker 从入门到实践教程',
                folderPath: ['开发'],
            },
        ])
        const root = env.store.listFolders().find(f => f.name === '开发' && !f.parent_id)!
        const created = await env.app.request('/api/v1/organize/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folderId: root.id, requestId: 'd252-content-candidate' }),
        })
        expect(created.status).toBe(202)
        const taskId = ((await created.json()) as { task: { id: string } }).task.id
        const deadline = Date.now() + 8000
        let status = 'running'
        let converted = 0
        while (Date.now() < deadline) {
            const page = await env.app.request(`/api/v1/organize/tasks/${taskId}`)
            const task = ((await page.json()) as { task: { status: string; converted: number } }).task
            status = task.status
            converted = task.converted
            if (!['queued', 'running', 'stopping'].includes(status)) break
            await new Promise(r => setTimeout(r, 20))
        }
        expect(converted).toBe(1)
    })

    it('网站首页即使模型判成资料也保留书签', async () => {
        const client = {
            chatJson: async (messages: Array<{ role: string; content: string }>) => {
                const system = messages.find(m => m.role === 'system')?.content ?? ''
                const user = messages.find(m => m.role === 'user')?.content ?? ''
                if (system.includes('书签整理助手')) {
                    const items = JSON.parse(user) as Array<{ index: number; title: string }>
                    return {
                        results: items.map(it => ({
                            index: it.index,
                            use: 'content',
                            topic: '阅读',
                            subtopic: '',
                            confidence: 0.95,
                            reason: '首页',
                            evidence: it.title.slice(0, 8),
                        })),
                    }
                }
                if (system.includes('合并语义相同')) return { topics: [] }
                if (system.includes('书签目录规划助手')) {
                    const payload = JSON.parse(user) as { nodes: Array<{ key: string }> }
                    return { nodes: payload.nodes.map(n => ({ key: n.key, reuseId: null, place: 'inside' })) }
                }
                const payload = JSON.parse(user) as { items: Array<{ index: number }> }
                return {
                    results: payload.items.map(it => ({
                        index: it.index,
                        material: true,
                        confidence: 0.99,
                        category: ['生活服务'],
                    })),
                }
            },
        }
        env.close()
        env = makeEnv(client as never, false, {
            crawlFetcher: async () => ({
                ok: true,
                status: 200,
                readBody: async () =>
                    Buffer.from(`<html><body><article>${'这是一段足够长的正文内容，用于验证资料识别与分类。'.repeat(30)}</article></body></html>`),
                dispose: () => undefined,
            }),
        })
        await ingest([
            { url: 'https://sspai.example/', title: '少数派 - 高效工作，品质生活', folderPath: ['阅读'] },
        ])
        const root = env.store.listFolders().find(f => f.name === '阅读' && !f.parent_id)!
        const created = await env.app.request('/api/v1/organize/tasks', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folderId: root.id, requestId: 'd252-homepage-keep' }),
        })
        expect(created.status).toBe(202)
        const taskId = ((await created.json()) as { task: { id: string } }).task.id
        const deadline = Date.now() + 8000
        let status = 'running'
        let converted = 0
        while (Date.now() < deadline) {
            const page = await env.app.request(`/api/v1/organize/tasks/${taskId}`)
            const task = ((await page.json()) as { task: { status: string; converted: number } }).task
            status = task.status
            converted = task.converted
            if (!['queued', 'running', 'stopping'].includes(status)) break
            await new Promise(r => setTimeout(r, 20))
        }
        expect(converted).toBe(0)
        expect(env.store.db.prepare('SELECT COUNT(*) c FROM material').get()).toMatchObject({ c: 0 })
    })

    it('清除整理缓存会删掉主题结论', () => {
        env.store.saveTopicVerdictCache([
            { fingerprint: 'fp-d252', use: 'site', topic: '开发', subtopic: '', confidence: 0.9, model: 'm' },
        ])
        expect(env.store.getTopicVerdictCache(['fp-d252'], 'm').size).toBe(1)
        expect(env.store.clearTopicVerdictCache()).toBeGreaterThan(0)
        expect(env.store.getTopicVerdictCache(['fp-d252'], 'm').size).toBe(0)
    })
})
