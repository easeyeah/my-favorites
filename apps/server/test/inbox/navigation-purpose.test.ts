import { afterEach, expect, it, vi } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { classifyByRules } from '@mf/shared'
import { makeEnv, type TestEnv } from '../test-env'

const url = 'https://kuafumang.cn/'
const title = '夸父忙导航 - 个人IP与副业工具导航 | AI工具、创作与变现'
let env: TestEnv
afterEach(async () => {
    await env?.pipeline.scanIdle()
    env?.cleanup()
})

async function post(path: string, body: object) {
    const response = await env.app.request('/api/v1/' + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    expect(response.ok).toBe(true)
    return response.json() as Promise<Record<string, unknown>>
}

it('明确用途优先于缓存和主题词，缺目录建议新建，已有编号目录则复用', async () => {
    const chatJson = vi.fn()
    env = makeEnv({ chatJson } as unknown as LlmClient)
    for (const name of ['AI 创作', '商业', '在线工具', '变现']) await post('folders', { name })
    env.store.bumpDomain('kuafumang.cn', '商业')
    expect(await post('bookmarks/suggest', { url, title })).toMatchObject({
        folderId: null, candidates: [], newCategorySuggestions: ['网址导航'], confidence: 0.85,
    })
    const folder = await post('folders', { name: 'A01 网址导航' })
    expect(await post('bookmarks/suggest', { url, title })).toMatchObject({
        folderId: folder.id, candidates: [{ folderId: folder.id }], newCategorySuggestions: [],
    })
    expect(chatJson).not.toHaveBeenCalled()
    expect(env.store.lookupDomain('kuafumang.cn')).toBe('商业')
})

it('收纳盒按同一用途归位，不向同域其他页面传播', async () => {
    env = makeEnv()
    const inbox = await post('inbox/setup', {})
    const bm = await post('bookmarks', { url, title, folderId: inbox.id })
    expect(await post('inbox/process', { bookmarkIds: [bm.id] })).toMatchObject({
        moved: [{ to: '网址导航', source: 'rule' }],
    })
    expect(env.store.lookupDomain('kuafumang.cn')).toBeFalsy()
})

it('陌生站看主标题，排除普通导航、教程和文章尾部站名', () => {
    expect(classifyByRules('example.org', '设计资源导航 | 在线工具').category).toBe('网址导航')
    for (const text of ['地图导航', '导航栏设计工具', '如何搭建网址导航', '入门教程 - AI工具导航', '网址导航源码']) {
        expect(classifyByRules('example.org', text).category).not.toBe('网址导航')
    }
})
