/**
 * D100 资料内容判定内核契约测试：
 *  - 判定 prompt 含形态识别与「入口页即使文字量大也是入口」判据（防判据漂移）；
 *  - 回包解析：material boolean 缺失 = 未判定（null）；旧形状（无 kind/reason）兼容；
 *  - 无 LLM / 调用失败 = 全部未判定（绝不拿字数猜价值——D96 教训，方向保守）；
 *  - 理由码透传（repo_entry 等）供 page_kind_reason 落库。
 */
import { describe, expect, it } from 'vitest'
import type { LlmClient } from '@mf/ai/llm-client'
import { CONTENT_PAGE_PROMPT, JUDGE_CRITERIA, judgeContentPages, parseVerdict, type JudgeInput } from './material-judge'

const item = (id: string, text = '正文内容'): JudgeInput => ({
    id,
    title: `T-${id}`,
    url: `https://example.com/${id}`,
    text,
})

describe('判定 prompt（判据单一来源）', () => {
    it('含形态识别与入口页判据；整理任务 judgeSystem 应复用 JUDGE_CRITERIA（防三处漂移）', () => {
        expect(CONTENT_PAGE_PROMPT).toContain('入口页即使文字量大')
        expect(CONTENT_PAGE_PROMPT).toContain('repo=代码仓库页')
        expect(JUDGE_CRITERIA).toContain('material=false 时给 reason 码')
        expect(CONTENT_PAGE_PROMPT).toContain(JUDGE_CRITERIA)
    })
})

describe('parseVerdict（回包容错）', () => {
    it('标准形状：material/confidence/kind/reason', () => {
        expect(
            parseVerdict({ index: 0, kind: 'repo', material: false, confidence: 0.9, reason: 'repo_entry' }),
        ).toMatchObject({
            material: false,
            confidence: 0.9,
            kind: 'repo',
            reason: 'repo_entry',
        })
    })

    it('旧形状兼容：缺 kind/reason 时补默认值，不判未判定', () => {
        expect(parseVerdict({ index: 0, material: true, confidence: 0.9 })).toMatchObject({
            material: true,
            kind: 'unknown',
            reason: null,
        })
    })

    it('material 非布尔 / confidence 非数值 = null（未判定，不落缓存）', () => {
        expect(parseVerdict({ material: 'yes', confidence: 0.9 })).toBeNull()
        expect(parseVerdict({ material: true, confidence: 'high' })).toBeNull()
        expect(parseVerdict(null)).toBeNull()
        expect(parseVerdict(undefined)).toBeNull()
    })
})

describe('judgeContentPages（批量判定）', () => {
    const scripted = (results: Array<Record<string, unknown>> | null, throw_ = false) =>
        ({
            chatJson: async () => {
                if (throw_) throw new Error('boom')
                return results === null ? {} : { results }
            },
        }) as unknown as LlmClient

    it('按 index 对齐回包；缺项 = null（漏判不落缓存）', async () => {
        const items = [item('a'), item('b'), item('c')]
        const out = await judgeContentPages(
            scripted([
                { index: 0, kind: 'article', material: true, confidence: 0.92, reason: null },
                { index: 2, kind: 'repo', material: false, confidence: 0.88, reason: 'repo_entry' },
            ]),
            items,
        )
        expect(out[0]).toMatchObject({ material: true, kind: 'article' })
        expect(out[1]).toBeNull() // 模型漏答 index 1
        expect(out[2]).toMatchObject({ material: false, reason: 'repo_entry' })
    })

    it('无 LLM = 全部未判定（方向保守：不猜）', async () => {
        const out = await judgeContentPages(null, [item('a'), item('b')])
        expect(out).toEqual([null, null])
    })

    it('模型抛错 = 本批全部未判定，不向上抛', async () => {
        const out = await judgeContentPages(scripted(null, true), [item('a'), item('b'), item('c')])
        expect(out).toEqual([null, null, null])
    })

    it('空回包（results 缺失）= 全部未判定', async () => {
        const out = await judgeContentPages(scripted(null), [item('a')])
        expect(out).toEqual([null])
    })
})
