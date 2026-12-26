import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import { assembleOrganizeVision, structureScope } from '../../src/services/organize/agent-vision'
import { emptyCandidates, confirmEmptyFolders } from '../../src/services/organize/agent-structure'

let env: TestEnv
const prompts: string[] = []
type Page = { nodes: { key: string }[]; folders: { id: string; path: string; samples: string[] }[] }
let onMap: ((page: Page) => void) | undefined
let uncertain = false
const client = {
    chatJson: async (messages: { role: string; content: string }[]) => {
        const [system, user] = messages.map(m => m.content)
        prompts.push(JSON.stringify(messages))
        if (system!.includes('书签整理助手')) {
            const items = JSON.parse(user!) as { index: number; title: string }[]
            return {
                results: items.map(i => ({
                    index: i.index,
                    use: uncertain ? 'unsure' : 'site',
                    topic: '样本',
                    confidence: 0.95,
                    evidence: i.title,
                })),
            }
        }
        if (system!.includes('书签目录规划助手')) {
            const page = JSON.parse(user!) as Page
            onMap?.(page)
            return { nodes: page.nodes.map(n => ({ key: n.key, reuseId: null, place: 'inside' })) }
        }
        return {}
    },
} as unknown as LlmClient

beforeEach(() => {
    prompts.length = 0
    uncertain = false
    onMap = undefined
    env = makeEnv(client)
})
afterEach(() => {
    env.close()
    env.cleanup()
})

async function ingest(items: { url: string; title: string; folderPath: string[] }[]) {
    const res = await env.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: crypto.randomUUID(), items }),
    })
    expect(res.status).toBe(200)
}

async function organize(folderId: string) {
    const { task } = env.organizeTasks.create({ folderId }, crypto.randomUUID())
    await env.organizeTasks.idle()
    return env.organizeTasks.get(task.id)
}

const folder = (name: string) => env.store.listFolders().find(f => f.name === name)!

describe('整理任务的范围、恢复与完整视野', () => {
    it('目录范围外保持原树；范围内提升后只产生一次变化，整次撤销恢复目录身份和原父目录', async () => {
        env.store.setPref('organize_prefer_existing_dirs', false)
        const root = env.store.createFolder('软件', null, 'user')
        const wrapper = env.store.createFolder('原自动分组', root.id, 'ai_created')
        const leaf = env.store.createFolder('细类', wrapper.id, 'user')
        await ingest([
            { url: 'https://alpha.example/', title: '样例甲', folderPath: ['软件', '原自动分组', '细类'] },
            { url: 'https://beta.example/', title: '样例乙', folderPath: ['家庭', '旅行', '日本'] },
        ])
        const external = folder('日本').id
        const before = env.store.folderPath(external)
        const task = await organize(root.id)
        expect(env.store.getFolder(leaf.id)?.parent_id).toBe(root.id)
        expect(env.store.folderPath(external)).toEqual(before)
        expect(env.store.taskVersions(task.id)).toHaveLength(1)
        const repeat = await organize(root.id)
        expect(env.store.taskVersions(repeat.id)).toHaveLength(0)
        expect(confirmEmptyFolders(env.store, task.id, [wrapper.id])).toBe(1)
        env.organizeTasks.requestUndo(task.id)
        await env.organizeTasks.idle()
        expect(env.store.getFolder(leaf.id)?.parent_id).toBe(wrapper.id)
        expect(env.store.folderPath(leaf.id)).toEqual(['软件', '原自动分组', '细类'])
    })

    it('无模型整理不会提升范围外的自动目录；规划期间改名的来源目录保留原位', async () => {
        const setup = async () => {
            env.store.setPref('organize_prefer_existing_dirs', false)
            const root = env.store.createFolder('软件', null, 'user')
            const wrapper = env.store.createFolder('自动分组', root.id, 'ai_created')
            const child = env.store.createFolder('样例子类', wrapper.id)
            await ingest([
                { url: 'https://alpha.example/', title: '普通样例甲', folderPath: ['软件', '自动分组', '样例子类'] },
                { url: 'https://beta.example/', title: '普通样例乙', folderPath: ['生活'] },
            ])
            return { root, wrapper, child }
        }
        env.close()
        env.cleanup()
        env = makeEnv()
        const local = await setup()
        const first = await organize(folder('生活').id)
        expect(first.mode).toBe('rule_only')
        expect(env.store.getFolder(local.child.id)?.parent_id).toBe(local.wrapper.id)
        expect(env.store.taskVersions(first.id)).toHaveLength(0)
        env.close()
        env.cleanup()
        env = makeEnv(client)
        const ai = await setup()
        onMap = () => env.store.renameFolder(ai.wrapper.id, '用户新名称')
        const second = await organize(ai.root.id)
        expect(second.status).toMatch(/^completed/)
        expect(env.store.folderPath(ai.child.id)).toEqual(['软件', '用户新名称', '样例子类'])
    })

    it('嵌套同义目录合并后，整次撤销恢复全部原 ID 并收回合并中新建的目录', async () => {
        env.store.setPref('organize_prefer_existing_dirs', false)
        uncertain = true
        await ingest([
            { url: 'https://a.example/', title: '甲', folderPath: ['设备', '资料集'] },
            { url: 'https://b.example/', title: '乙', folderPath: ['设备', '资料集'] },
            { url: 'https://c.example/', title: '丙', folderPath: ['设备', '资 料集', '原子目录'] },
        ])
        const tree = () =>
            env.store
                .listFolders()
                .map(f => [f.id, f.parent_id, f.name])
                .sort()
        const original = tree()
        const positions = () =>
            env.store
                .listBookmarks()
                .map(b => [b.id, b.folder_id])
                .sort()
        const originalPositions = positions()
        const task = await organize(folder('设备').id)
        expect(env.store.listFolders().some(f => f.name === '资 料集')).toBe(false)
        env.organizeTasks.requestUndo(task.id)
        await env.organizeTasks.idle()
        expect(tree()).toEqual(original)
        expect(positions()).toEqual(originalPositions)
    })

    it('正常确认只清理任务中仍然为空的候选，含软归档的目录保留', async () => {
        await ingest([
            { url: 'https://alpha.example/', title: '主记录', folderPath: ['软件'] },
            { url: 'https://beta.example/', title: '历史版本', folderPath: ['软件', '历史'] },
        ])
        const root = folder('软件')
        const history = folder('历史')
        const rows = env.store.listBookmarks()
        const main = rows.find(b => b.title === '主记录')!
        const old = rows.find(b => b.title === '历史版本')!
        env.store.db.prepare('UPDATE bookmarks SET archived_into = ? WHERE id = ?').run(main.id, old.id)
        const empty = env.store.createFolder('空夹', root.id, 'user')
        const task = await organize(root.id)
        const candidates = emptyCandidates(assembleOrganizeVision(env.store), structureScope(env.store, task), root.id)
        expect(candidates.map(f => f.folderId)).toEqual([empty.id])
        env.store.createFolder('用户新增', empty.id, 'user')
        expect(confirmEmptyFolders(env.store, task.id, [empty.id])).toBeNull()
        expect(env.store.getBookmark(old.id)).toBeDefined()
    })

    it('部分目录映射失败，重开数据库后只重新调用未完成的批次；所有可见标题参与，受保护标题不进入消息', async () => {
        const items = Array.from({ length: 200 }, (_, i) => ({
            url: `https://sample.example/item${i}`,
            title: `公开标题${i} ${'中文样本'.repeat(18)}`,
            folderPath: ['样本库'],
        }))
        await ingest(items)
        env.store.addSensitiveWord('仅供内部')
        await ingest([
            { url: 'https://protected.example/', title: '仅供内部样本', folderPath: ['样本库'] },
            { url: 'https://private.example/', title: '仅供内部旁证', folderPath: ['其它目录'] },
            { url: 'https://ordinary.example/', title: '样例', folderPath: ['待整理'] },
        ])
        const seen = new Set<string>()
        let first = ''
        let samePageCalls = 0
        let offline = true
        onMap = page => {
            const key = JSON.stringify(page)
            if (!first) first = key
            if (key === first) samePageCalls++
            if (offline && key !== first) throw Error('模拟中断')
            for (const f of page.folders) for (const title of f.samples) seen.add(title)
        }
        const task = await organize(folder('待整理').id)
        expect(task.status).toBe('failed')
        const dataDir = env.dataDir
        const cleanup = env.cleanup
        env.close()
        env = makeEnv(client, false, { dataDir })
        env.cleanup = cleanup
        offline = false
        env.organizeTasks.continueTask(task.id, 'remaining')
        await env.organizeTasks.idle()
        expect(env.organizeTasks.get(task.id).status).toMatch(/^completed/)
        expect(samePageCalls).toBe(1)
        expect(items.every(it => seen.has(it.title.slice(0, 80)))).toBe(true)
        expect(prompts.join('')).not.toContain('仅供内部')
    })

    it('模型拿不准时用独立的高置信规则纠偏，第二次整理已在目标的书签不移动', async () => {
        uncertain = true
        await ingest([{ url: 'https://github.com/', title: '项目入口', folderPath: ['临时分类'] }])
        const target = env.store.createFolder('开发', null, 'user')
        const task = await organize(folder('临时分类').id)
        expect(task.moved).toBe(1)
        expect(env.store.listBookmarks()[0]?.folder_id).toBe(target.id)
        const repeat = await organize(target.id)
        expect(repeat.moved).toBe(0)
        expect(env.store.taskVersions(repeat.id)).toHaveLength(0)
    })
})
