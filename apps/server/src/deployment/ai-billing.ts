/**
 * D214 官方 AI 计费适配：包在 LlmClient 的 billing 钩子上。
 *  - 仅云端官方模型路径挂载（BYOK/自建不挂）；
 *  - 调用前核验 Pro 与托管有效期，未授权时抛出可解释的 LlmUnavailableError。
 */
import { randomUUID } from 'node:crypto'
import { LlmUnavailableError, type LlmBillingHooks } from '@mf/ai/llm-client'
import { currentUserId } from '../db/tenancy'
import type { EntitlementService } from './entitlements'

export function createOfficialAiBilling(entitlements: EntitlementService, action: string): LlmBillingHooks {
    return {
        async reserve(kind, model) {
            if (entitlements.kind !== 'cloud') {
                return { settle: async () => {}, release: async () => {}, markUnknown: async () => {} }
            }
            const userId = currentUserId()
            const requestId = randomUUID()
            const result = await entitlements.reserveOfficialAi(userId, {
                requestId,
                action: action || kind,
                model,
                estimatedPoints: 0,
            })
            if (!result.ok) {
                throw new LlmUnavailableError(`${result.failure.code}: ${result.failure.hint}`)
            }
            return {
                settle: actualPoints => result.reservation.settle(actualPoints),
                release: reason => result.reservation.release(reason),
                markUnknown: reason => result.reservation.markUnknown(reason),
            }
        },
    }
}
