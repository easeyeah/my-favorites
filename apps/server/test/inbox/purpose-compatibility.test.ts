import { afterEach, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { makeEnv, type TestEnv } from '../test-env'
import { decidePurpose } from '../../src/services/pipeline/purpose'
import { supportsPurpose } from '../../src/services/pipeline/purpose-match'
import { applyTaxonomy } from '../../src/services/organize/plan-taxonomy'

let env: TestEnv
afterEach(() => env?.cleanup())

const title = '发现和分享开源项目，交流使用体验'
const community = {
    action: '发现和分享', object: '开源项目', label: '开源社区',
    equivalent: '代码托管', parent: '代码托管', confidence: 0.95, evidence: title,
}

it.each(['same', 'broader'])('拒绝高分 %s 错配和错位编号，保留合法上级和独立建议', async relation => {
    const chatJson = async (messages: Array<{content: string}>) => {
        if (!messages[0]!.content.includes('映射到用户现有目录')) return { purpose: community }
        const folders: Array<{index: number; path: string[]}> = JSON.parse(messages[1]!.content).folders
        const index = (name: string) => folders.find(f => f.path.at(-1) === name)!.index
        return { matches: [
            { index: index('代码托管'), relation, name: '代码托管', confidence: 1 },
            { index: index('商业'), relation, name: '开发', confidence: 1 },
            { index: index('开发'), relation: 'broader', name: '开发', confidence: 0.75 },
        ] }
    }
    env = makeEnv({ chatJson } as unknown as LlmClient)
    const dev = env.store.createFolder('开发', null)
    env.store.createFolder('代码托管', dev.id)
    env.store.createFolder('商业', null)
    const result = await env.pipeline.suggestWithLlmFallback('https://example.org/', title)
    expect(result.candidates.map(c => c.name)).toEqual(['开发'])
    expect(result.newCategorySuggestions).toEqual(['开源社区'])
})

it('同义名、父目录、首轮标签均不能绕过直接能力检查', async () => {
    expect(decidePurpose(community, [title], ['代码托管'])).toMatchObject({ category: '开源社区', existing: false })
    expect(decidePurpose({ ...community, label: '代码托管' }, [title], ['代码托管'])).toBeNull()
    env = makeEnv({ chatJson: async () => ({ purpose: community, matches: [] }) } as unknown as LlmClient)
    env.store.createFolder('代码托管', null)
    expect(await env.pipeline.suggestWithLlmFallback('https://example.org/', title))
        .toMatchObject({ folderId: null, newCategorySuggestions: ['开源社区'] })
})

it.each([
    ['开源项目发现', 'B01 代码托管', false], ['表单问卷', '平面', false],
    ['摄影教程', '修图', false], ['应用推荐', '软件下载', false],
    ['源码托管', '代码托管', true], ['思维导图', '图表', true],
    ['在线绘图', '图表', true], ['医学社区', '同行交流', true],
] as const)('%s → %s = %s', (label, name, expected) => {
    expect(supportsPurpose({ label }, name)).toBe(expected)
})

it('产品能力用途即使动作是下载，也不能配到资源下载', () => {
    expect(supportsPurpose({ label: '软件下载', action: '下载' }, '资源下载')).toBe(true)
    expect(supportsPurpose({ label: '跨设备文件传输', action: '下载安装' }, '资源下载')).toBe(false)
    expect(supportsPurpose({ label: '跨设备文件传输', action: '下载安装' }, '远程控制')).toBe(true)
})

it('目录整理不能借主题合并或大类分配将社区变成托管', () => {
    const topics = ['开源社区', '代码托管']
    const result = applyTaxonomy(new Map(topics.map(t => [t, { count: 50, samples: [], subs: new Map() }])), {
        merges: [{ name: '代码托管', mergeFrom: ['开源社区'] }],
        categories: [{ name: '代码托管', topics }, { name: '开发', topics: ['开源社区'] }],
    }, 8)!
    expect(result.resolve('开源社区')).toBe('开源社区')
    expect(result.categoryOf.get('开源社区')).toBe('开发')
    expect(result.categoryOf.get('代码托管')).toBe('代码托管')
})
