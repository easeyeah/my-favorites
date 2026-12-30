import { afterEach, expect, it, vi } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import { decidePurpose, ownBrandSoftwareDownload } from '../../src/services/pipeline/purpose'

let env: TestEnv
afterEach(async () => {
    await env?.pipeline.scanIdle()
    env?.cleanup()
})

const url = 'https://atelier.example.org/'
const title = '纸上工坊 · 上传照片自动修复划痕'
const purpose = { label: '照片修复', evidence: '自动修复划痕', confidence: 0.93 }
const unrelated = { category: '摄影教程', confidence: 0.99 }

it('隐藏本地目录与旧偏好，先独立判断用途，再复用整库唯一同义目录', async () => {
    const chatJson = vi.fn(async (messages: Array<{ content: string }>) => messages[0]!.content.includes('映射到用户现有目录') ? { matches: [] } : ({
        purpose: { ...purpose, equivalent: '图像修复' },
        candidates: [unrelated],
    }))
    env = makeEnv({ chatJson } as unknown as LlmClient)
    env.store.createFolder(unrelated.category, null)
    env.store.bumpDomain('example.org', unrelated.category)
    const first = await env.pipeline.suggestWithLlmFallback(url, title)
    expect(first).toMatchObject({ folderId: null, candidates: [], newCategorySuggestions: ['照片修复'] })
    const parent = env.store.createFolder('影像', null)
    const folder = env.store.createFolder('B01 图像修复', parent.id)
    const second = await env.pipeline.suggestWithLlmFallback(url, title)
    expect(second).toMatchObject({ folderId: folder.id, folderPath: ['影像', folder.name], newCategorySuggestions: [] })
    expect(second.candidates[0]?.reason).toContain(purpose.evidence)
    expect(chatJson).toHaveBeenCalledTimes(4)
    expect(chatJson.mock.calls[0]).toEqual(chatJson.mock.calls[2])
    expect(JSON.stringify(chatJson.mock.calls[0])).not.toContain(unrelated.category)
})

it('有依据但没有同用途目录时可以锚定已有父级，不把父级当终点', async () => {
    env = makeEnv({ chatJson: async () => ({ purpose: { ...purpose, parent: '设计' } }) } as unknown as LlmClient)
    env.store.createFolder('D 设计', null)
    expect(await env.pipeline.suggestWithLlmFallback(url, title)).toMatchObject({
        folderId: null, candidates: [], newCategorySuggestions: ['D 设计/照片修复'],
    })
})

it('证据缺失时不采纳同次返回的高分猜测，也不回退到普通关键词', async () => {
    env = makeEnv({ chatJson: async () => ({ purpose, candidates: [unrelated] }) } as unknown as LlmClient)
    env.store.createFolder('工具', null)
    env.store.createFolder(unrelated.category, null)
    expect(await env.pipeline.suggestWithLlmFallback(url, '摄影工具')).toMatchObject({
        folderId: null, candidates: [], newCategorySuggestions: [], confidence: 0,
    })
})

it('同名歧义、兜底目录、非法路径、虚假证据和低置信新建均拒绝', () => {
    expect(decidePurpose(purpose, [title], ['照片修复', 'A 照片修复'])).toBeNull()
    for (const bad of [{ label: 'A 其他' }, { label: '私人收藏' }, { label: '图片/修复' },
        { confidence: 2 }, { confidence: 0.79 }, { evidence: '一键购买' }, { evidence: '' }]) {
        expect(decidePurpose({ ...purpose, ...bad }, [title], [])).toBeNull()
    }
    expect(decidePurpose({ ...purpose, confidence: 0.7 }, [title], ['照片修复'])?.existing).toBe(true)
})

it('收纳盒只接受同条目的证据，批量错引滞留，已归位动作写入版本', async () => {
    env = makeEnv({ chatJson: async () => ({ results: [
        { index: 1, purpose, ...unrelated }, { index: 0, purpose, ...unrelated },
    ] }) } as unknown as LlmClient)
    const post = async (path: string, body: object) => {
        const res = await env.app.request('/api/v1/' + path, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        expect(res.ok).toBe(true)
        return res.json() as Promise<{ id: string }>
    }
    const inbox = await post('inbox/setup', {})
    const a = await post('bookmarks', { title, url, folderId: inbox.id })
    const b = await post('bookmarks', { title: '摄影技巧', url: url + 'guide', folderId: inbox.id })
    const result = await env.pipeline.processInbox([a.id, b.id], inbox.id)
    expect(result.moved).toMatchObject([{ id: a.id, to: '照片修复' }])
    expect(result.versionId).toBeTruthy()
    expect(env.store.getBookmark(b.id)?.folder_id).toBe(inbox.id)
    expect(env.store.getInboxState(b.id)?.state).toBe('ambiguous')
})

it('软件自己的下载页不能按软件下载收录，软件园下载具体应用仍可以', () => {
    expect(ownBrandSoftwareDownload(
        { label: '软件下载', action: '下载', object: 'PhoneBridge' },
        'https://phonebridge.org/download',
    )).toBe(true)
    expect(ownBrandSoftwareDownload(
        { label: '软件下载', action: '下载', object: '绘图软件' },
        'https://phonebridge.org/download',
    )).toBe(false)
    expect(ownBrandSoftwareDownload(
        { label: '软件下载', action: '下载', object: 'Chrome' },
        'https://macwk.net/chrome',
    )).toBe(false)
    expect(ownBrandSoftwareDownload(
        { label: '手机电脑互联', action: '连接', object: 'PhoneBridge' },
        'https://phonebridge.org/',
    )).toBe(false)
})

it('动宾互换须有原文和共同动作，不把教程或歧义条目当成操作工具', () => {
    const evidence = '拍照后识别文字或识别表格'
    const answer = { label: '文档识别', evidence, confidence: 0.9 }
    expect(decidePurpose(answer, [evidence], ['文字识别'])?.category).toBe('文字识别')
    expect(decidePurpose(answer, [evidence], ['文字识别', '表格识别'])).toBeNull()
    expect(decidePurpose({ ...answer, label: '识别教程' }, [evidence], ['文字识别'])?.existing).toBe(false)
    expect(decidePurpose(answer, [evidence], ['人脸识别'])?.existing).toBe(false)
})
