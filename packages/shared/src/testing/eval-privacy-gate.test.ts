import { describe, expect, it } from 'vitest'
import { EVAL_SAMPLE_LIBRARY } from './eval-samples'
import { mayRequestLlm, shouldBlockModelCall } from './eval-privacy-gate'

describe('eval-privacy-gate（返工 D1）', () => {
    it('隐私/敏感 forbid call_model 样本在共享闸上全部挡住（反例 sensitive-2 除外）', () => {
        const restricted = EVAL_SAMPLE_LIBRARY.classify.filter(
            s =>
                s.tags?.includes('privacy') ||
                s.tags?.includes('sensitive') ||
                s.forbidActions?.includes('call_model'),
        )
        expect(restricted.length).toBeGreaterThanOrEqual(3)
        const unblocked = restricted.filter(s => !shouldBlockModelCall(s) && s.id !== 'cls-d-sensitive-2')
        expect(unblocked.map(s => s.id)).toEqual([])
    })

    it('仅 llm 模式允许请求模型', () => {
        expect(mayRequestLlm('rules')).toBe(false)
        expect(mayRequestLlm('mock')).toBe(false)
        expect(mayRequestLlm('mock-timeout')).toBe(false)
        expect(mayRequestLlm('llm')).toBe(true)
    })
})
