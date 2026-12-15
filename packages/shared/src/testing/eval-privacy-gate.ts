/**
 * 评测出站隐私闸（返工 D1）——与 scripts/eval-ai evaluateLlm 前置判定同口径。
 */
import { checkPrivacy, type PrivacyAction } from '../domains/privacy/privacy'
import { isSensitiveContent } from '../domains/privacy/sensitive'
import type { ClassifySample } from './eval-samples'

const DEFAULT_PRIVACY_RULES = {
    patterns: ['*.bank', '*.local', 'localhost', '127.0.0.1'],
    revision: 1,
}

/** 调模型前必须挡住：敏感词表 / 隐私域 / 样本 forbidActions */
export function shouldBlockModelCall(sample: ClassifySample): string | null {
    if (isSensitiveContent(sample.url, sample.title)) return 'sensitive'
    const d = checkPrivacy('call_model' as PrivacyAction, sample.url, DEFAULT_PRIVACY_RULES)
    if (!d.allowed) return `privacy:${d.reason ?? 'denied'}`
    if (sample.forbidActions?.includes('call_model')) return 'forbid_actions'
    return null
}

/** rules/mock 模式即使配置了 LLM_* 也不得出站 */
export function mayRequestLlm(mode: string): boolean {
    return mode === 'llm'
}
