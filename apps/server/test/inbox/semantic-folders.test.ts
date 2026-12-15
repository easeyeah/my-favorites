import { afterEach, expect, it, vi } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv
afterEach(() => env?.cleanup())

const title = '初中必背1600词'
const url = 'https://words1600.pages.dev/'
const purpose = { label: '背单词', action: '背', object: '单词', evidence: '初中必背1600词', confidence: 0.91 }
type Option = { path: string[]; index: number; examples: string[] }
function setup(match: (options: Option[]) => unknown, confidence = 0.91) {
    const chatJson = vi.fn(async (messages: { content: string }[], opts: { timeoutMs: number }) => {
        expect(opts.timeoutMs).toBeGreaterThan(0)
        if (!messages[0]!.content.includes('映射到用户现有目录')) return { purpose: { ...purpose, confidence } }
        const input = JSON.parse(messages[1]!.content)
        return { matches: match(input.folders) }
    })
    env = makeEnv({ chatJson } as unknown as LlmClient)
    return chatJson
}
async function suggest() {
    const res = await env.app.request('/api/v1/bookmarks/suggest', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, title }),
    })
    expect(res.status).toBe(200)
    return await res.json() as import('../../src/services/pipeline').SuggestResult
}

it('独立识别背单词，再按路径和样本选择英语学习及教育，保留新建选项', async () => {
    const chat = setup(options => {
        const english = options.find(f => f.path.at(-1) === '英语学习')!
        const education = options.find(f => f.path.at(-1) === '教育')!
        return [
            { index: education.index, relation: 'broader', confidence: 0.72 },
            { index: english.index, relation: 'broader', confidence: 0.96 },
            { index: english.index, relation: 'broader', confidence: 0.68 },
            { index: 999, relation: 'same', confidence: 1 },
            { index: education.index, relation: 'related', confidence: 1 },
        ]
    })
    const edu = env.store.createFolder('教育', null)
    const english = env.store.createFolder('英语学习', edu.id)
    const hidden = env.store.createFolder('私人收藏', null)
    env.store.createFolder('隐藏分支', hidden.id)
    env.store.addSensitiveWord('排除样本')
    for (const [name, host, priv] of [['听力练习', 'learn.example.org', 0], ['隐私样本', 'localhost', 0],
        ['私密样本', 'personal.example.org', 1], ['排除样本', 'exclude.example.org', 0]] as const) {
        const link = 'https://' + host + '/'
        env.store.createBookmark({ title: name, folderId: english.id, urlRaw: link, urlCanonical: link, isPrivate: !!priv })
    }
    const result = await suggest()
    expect(chat).toHaveBeenCalledTimes(2)
    expect(chat.mock.calls[1]![1].timeoutMs).toBeGreaterThan(0)
    expect(JSON.stringify(chat.mock.calls[0])).not.toContain('英语学习')
    const second = chat.mock.calls[1]![0][1]!.content
    expect(second).toContain('听力练习')
    expect(second).not.toMatch(/隐藏分支|隐私样本|私密样本|排除样本|learn.example.org/)
    expect(JSON.parse(second).purpose.label).toBe('背单词')
    expect(result).toMatchObject({ folderId: english.id, folderPath: ['教育','英语学习'],
        confidence: 0.91, newCategorySuggestions: ['背单词'] })
    expect(result.candidates.map(c => c.folderId)).toEqual([english.id, edu.id])
})

it('同名不同路径由模型消歧，低于新建门槛也能推荐已有目录', async () => {
    setup(options => [{ index: options.find(f => f.path.join('/') === '外语/背单词')!.index,
        relation: 'same', confidence: 0.9 }], 0.72)
    for (const parent of ['外语','儿童']) env.store.createFolder('背单词', env.store.createFolder(parent, null).id)
    expect(await suggest()).toMatchObject({ folderPath: ['外语','背单词'], confidence: 0.72, newCategorySuggestions: [] })
})

it('唯一精确命中无需再问模型', async () => {
    const chat = setup(() => [])
    const target = env.store.createFolder('A01 背单词', null)
    expect((await suggest()).folderId).toBe(target.id)
    expect(chat).toHaveBeenCalledTimes(1)
})

it.each(['timeout','irrelevant','empty'])('目录映射 %s 时保留独立建议，不硬选', async mode => {
    const chat = setup(() => {
        if (mode === 'timeout') throw new Error('timeout')
        return mode === 'empty' ? [] : [{ index: 0, relation: 'related', confidence: 0.99 }]
    })
    env.store.createFolder('商业', null)
    expect(await suggest()).toMatchObject({ folderId: null, candidates: [], newCategorySuggestions: ['背单词'] })
    expect(chat).toHaveBeenCalledTimes(2)
})

it('已有同用途目录的代表书签能帮助模型复用自定义目录，不重复新建', async () => {
    setup(options => [{ index: options.find(f => f.examples.includes('中考词汇跟读'))!.index,
        relation: 'same', confidence: 0.87 }])
    const target = env.store.createFolder('每天十分钟', null)
    const link = 'https://daily.example.org/'
    env.store.createBookmark({ title: '中考词汇跟读', folderId: target.id, urlRaw: link, urlCanonical: link })
    expect(await suggest()).toMatchObject({ folderId: target.id, newCategorySuggestions: [] })
})
