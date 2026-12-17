/**
 * D214 官方 AI 计费适配：包在 LlmClient 的 billing 钩子上。
 *  - 仅云端官方模型路径挂载（BYOK/自建不挂）——个人自备模型不消耗官方点数；
 *  - 每次逻辑调用生成 requestId，先预留再调用，成功结算、明确失败释放、超时/结果不明记待对账；
 *  - 无法预留时抛出可解释的 LlmUnavailableError，调用链自然降级/返回原因。
 */
import { randomUUID } from 'node:crypto'
import { LlmUnavailableError, type LlmBillingHooks } from '@mf/ai/llm-client'
import { currentUserId } from '../db/tenancy'
import type { EntitlementService } from './entitlements'

export const OFFICIAL_AI_POINTS_PER_CALL = 1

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
                estimatedPoints: OFFICIAL_AI_POINTS_PER_CALL,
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
