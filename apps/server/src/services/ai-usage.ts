/** D192：用量落库汇聚——LlmClient.onUsage / createEmbedFn 共用 */
import type { LlmUsageEvent } from '@mf/ai/llm-client'
import type { Store } from '../db/store'
import { quoteUsage } from './ai-pricing'

export function recordLlmUsageEvent(store: Store, event: LlmUsageEvent): void {
    const quote = quoteUsage({
        model: event.model,
        baseUrl: event.baseUrl,
        promptTokens: event.promptTokens,
        completionTokens: event.completionTokens,
        kind: event.kind,
    })
    store.recordAiUsage({
        purpose: event.purpose,
        kind: event.kind,
        model: event.model,
        promptTokens: event.promptTokens,
        completionTokens: event.completionTokens,
        totalTokens: event.totalTokens,
        costUsdMicros: quote.costUsdMicros,
        priceSource: quote.priceSource,
        priceBand: quote.priceBand,
        usageMissing: event.usageMissing,
    })
}
