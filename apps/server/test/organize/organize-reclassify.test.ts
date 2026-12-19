/**
 * D230 重新归类独立界面：所选预览给出逐条建议；可改去向或保持原位；应用前零变更。
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import type { ChatMessage } from '../../src/services/organize/organize-task-plan'

let env: TestEnv
afterEach(() => {
    env?.cleanup()
    env = undefined as unknown as TestEnv
})

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `d230-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}

async function post(path: string, body?: unknown): Promise<Response> {
    return env.app.request(`/api/v1${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
    })
}

async function bookmarks(): Promise<Array<{ id: string; title: string; folder_id: string }>> {
    return (await (await env.app.request('/api/v1/bookmarks')).json()) as Array<{
        id: string
        title: string
        folder_id: string
    }>
}

function topicLlm(topic: string): LlmClient {
    return {
        chatJson: async (messages: ChatMessage[]) => {
            const system = messages.find(m => m.role === 'system')?.content ?? ''
            const user = messages.find(m => m.role === 'user')?.content ?? ''
            if (system.includes('书签整理助手')) {
                const items = JSON.parse(user) as Array<{ index: number }>
                return {
                    results: items.map(it => ({
                        index: it.index,
                        use: 'site',
                        topic,
                        subtopic: '',
                        confidence: 0.9,
                    })),
                }
            }
            if (system.includes('合并语义相同')) {
                const topics = JSON.parse(user) as Array<{ name: string }>
                return { topics: topics.map(t => ({ name: t.name, canonical: t.name, subtopics: [] })) }
            }
            if (system.includes('书签分类体系设计助手')) return { categories: [] }
            if (system.includes('书签目录规划助手')) {
                const { nodes } = JSON.parse(user) as { nodes: Array<{ key: string }> }
                return { nodes: nodes.map(n => ({ key: n.key, reuseId: null, place: 'top' })) }
            }
            return { results: [] }
        },
    } as unknown as LlmClient
}

describe('D230 重新归类建议与改道', () => {
    it('所选预览给出逐条建议，应用前不移动书签', async () => {
        env = makeEnv(null)
        env.store.createFolder('开发', null, 'user', false, 'bar')
        await ingest([{ url: 'https://github.com/d230/repo', title: '示例仓库', folderPath: ['放错的目录'] }])
        const picked = (await bookmarks()).find(b => b.title === '示例仓库')!
        const before = picked.folder_id

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'd230-preview',
        })
        expect(created.status).toBe(202)
        const { task } = (await created.json()) as { task: { id: string } }
        await env.organizeTasks.idle()

        const view = (await (await env.app.request(`/api/v1/organize/tasks/${task.id}`)).json()) as {
            task: { status: string }
        }
        expect(view.task.status).toBe('review')
        expect(env.store.getBookmark(picked.id)?.folder_id).toBe(before)

        const page = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as {
            items: Array<{ itemId: string; action: string; toPath: string | null; fromPath: string | null }>
            total: number
            applicable: number
        }
        expect(page.total).toBe(1)
        expect(page.items[0]?.fromPath).toContain('放错的目录')
        expect(page.applicable).toBeGreaterThan(0)
        expect(page.items[0]?.action).toBe('move')
        expect(page.items[0]?.toPath).toContain('开发')
    })

    it('可改放到其他目录，应用后生效；保持原位则零变更', async () => {
        env = makeEnv(null)
        env.store.createFolder('开发', null, 'user', false, 'bar')
        const other = env.store.createFolder('阅读清单', null, 'user', false, 'bar')
        await ingest([{ url: 'https://github.com/d230/move', title: '待改道', folderPath: ['放错的目录'] }])
        const picked = (await bookmarks()).find(b => b.title === '待改道')!

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'd230-retarget',
        })
        const { task } = (await created.json()) as { task: { id: string } }
        await env.organizeTasks.idle()
        const page = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ itemId: string }> }

        const keep = await env.app.request(`/api/v1/organize/tasks/${task.id}/items/${page.items[0]!.itemId}/target`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folderId: null }),
        })
        expect(keep.status).toBe(200)
        const afterKeep = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ action: string; reason: string | null }>; applicable: number }
        expect(afterKeep.items[0]?.action).toBe('keep')
        expect(afterKeep.items[0]?.reason).toBe('user_keep')
        expect(afterKeep.applicable).toBe(0)

        const moved = await env.app.request(`/api/v1/organize/tasks/${task.id}/items/${page.items[0]!.itemId}/target`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ folderId: other.id }),
        })
        expect(moved.status).toBe(200)
        const afterMove = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ action: string; toPath: string | null }>; applicable: number }
        expect(afterMove.items[0]?.action).toBe('move')
        expect(afterMove.items[0]?.toPath).toContain('阅读清单')
        expect(afterMove.applicable).toBe(1)

        const applied = await post(`/organize/tasks/${task.id}/apply`)
        expect(applied.status).toBe(202)
        await env.organizeTasks.idle()
        expect(env.store.getBookmark(picked.id)?.folder_id).toBe(other.id)
    })

    it('单条同类不足时归入唯一同名现有目录；目录整理任务不能走建议清单', async () => {
        env = makeEnv(topicLlm('前端'))
        env.store.setPref('organize_prefer_existing_dirs', false)
        const dest = env.store.createFolder('前端', null, 'user', false, 'bar')
        await ingest([{ url: 'https://d230.example.com/one', title: '一条前端资料', folderPath: ['杂项'] }])
        const picked = (await bookmarks()).find(b => b.title === '一条前端资料')!

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'd230-fallback',
        })
        const { task } = (await created.json()) as { task: { id: string } }
        await env.organizeTasks.idle()
        const view = (await (await env.app.request(`/api/v1/organize/tasks/${task.id}`)).json()) as {
            task: { status: string }
        }
        expect(view.task.status).toBe('review')
        const page = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ action: string; toPath: string | null }> }
        expect(page.items[0]?.action).toBe('move')
        expect(page.items[0]?.toPath).toContain('前端')

        await post(`/organize/tasks/${task.id}/discard`)
        const folder = env.store.listFolders().find(f => f.name === '杂项')!
        const folderPreview = await post('/organize/tasks', {
            folderId: folder.id,
            preview: true,
            requestId: 'd230-folder',
        })
        const folderTask = (await folderPreview.json()) as { task: { id: string } }
        await env.organizeTasks.idle()
        const denied = await env.app.request(`/api/v1/organize/tasks/${folderTask.task.id}/reclassify`)
        expect(denied.status).toBe(400)
        expect(await denied.json()).toMatchObject({ error: 'reclassify_scope_required' })
        expect(dest.id).toBeTruthy()
    })

    it('D232：默认全新分类开关下，所选重新归类也不建议未归类', async () => {
        env = makeEnv(topicLlm('未归类'))
        env.store.setPref('organize_prefer_existing_dirs', false)
        const current = env.store.createFolder('OCR', null, 'user', false, 'bar')
        await ingest([{ url: 'https://d232.example.com/tess', title: 'jTessBoxEditor', folderPath: ['OCR'] }])
        const picked = (await bookmarks()).find(b => b.title === 'jTessBoxEditor')!
        expect(picked.folder_id).toBe(current.id)

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'd232-uncat',
        })
        const { task } = (await created.json()) as { task: { id: string } }
        await env.organizeTasks.idle()
        const view = (await (await env.app.request(`/api/v1/organize/tasks/${task.id}`)).json()) as {
            task: { status: string }
        }
        expect(view.task.status).toBe('review')
        const page = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ action: string; toPath: string | null; fromPath: string | null }>; applicable: number }
        expect(page.items[0]?.fromPath).toContain('OCR')
        expect(page.items[0]?.toPath ?? '').not.toContain('未归类')
        expect(page.items[0]?.action).toBe('keep')
        expect(page.applicable).toBe(0)
        expect(env.store.getBookmark(picked.id)?.folder_id).toBe(current.id)
        expect(env.store.listFolders().some(f => f.name === '未归类')).toBe(false)
    })

    it('D232：所选重新归类对照已有目录，给出具体去向', async () => {
        env = makeEnv({
            chatJson: async (messages: ChatMessage[]) => {
                const system = messages.find(m => m.role === 'system')?.content ?? ''
                const user = messages.find(m => m.role === 'user')?.content ?? ''
                if (system.includes('书签整理助手')) {
                    const items = JSON.parse(user) as Array<{ index: number }>
                    return {
                        results: items.map(it => ({
                            index: it.index,
                            use: 'site',
                            topic: 'OCR',
                            subtopic: '',
                            confidence: 0.9,
                            reason: 'OCR 框编辑训练工具',
                        })),
                    }
                }
                if (system.includes('合并语义相同')) {
                    const topics = JSON.parse(user) as Array<{ name: string }>
                    return { topics: topics.map(t => ({ name: t.name, canonical: t.name, subtopics: [] })) }
                }
                if (system.includes('书签目录规划助手')) {
                    const payload = JSON.parse(user) as {
                        nodes: Array<{ key: string }>
                        folders?: Array<{ id: string; path: string }>
                    }
                    const dest = payload.folders?.find(f => f.path === 'OCR' || f.path.endsWith(' / OCR'))
                    return {
                        nodes: payload.nodes.map(n => ({
                            key: n.key,
                            reuseId: dest?.id ?? null,
                            place: dest ? undefined : 'top',
                        })),
                    }
                }
                return { results: [] }
            },
        } as unknown as LlmClient)
        env.store.setPref('organize_prefer_existing_dirs', false)
        env.store.createFolder('OCR', null, 'user', false, 'bar')
        await ingest([{ url: 'https://d232.example.com/box', title: 'Tesseract box editor', folderPath: ['杂项'] }])
        const picked = (await bookmarks()).find(b => b.title === 'Tesseract box editor')!

        const created = await post('/organize/tasks', {
            scope: 'selection',
            bookmarkIds: [picked.id],
            preview: true,
            requestId: 'd232-existing',
        })
        const { task } = (await created.json()) as { task: { id: string } }
        await env.organizeTasks.idle()
        const page = (await (
            await env.app.request(`/api/v1/organize/tasks/${task.id}/reclassify?limit=10`)
        ).json()) as { items: Array<{ action: string; toPath: string | null }> }
        expect(page.items[0]?.action).toBe('move')
        expect(page.items[0]?.toPath).toContain('OCR')
        expect(page.items[0]?.toPath ?? '').not.toContain('未归类')
    })
})
