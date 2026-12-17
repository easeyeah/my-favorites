/** D192/D213：用量与尝试落库汇聚——LlmClient.onAttempt / createEmbedFn / 缓存命中 / 规则引擎共用 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { LlmAttemptEvent, LlmUsageEvent } from '@mf/ai/llm-client'
import type { Store } from '../db/store'
import { quoteUsage } from './ai-pricing'

interface AiTaskContext {
    taskKey: string
    purpose: string
    firstOrganize: boolean
    itemKeys: string[]
    attempts: number
}

const aiTaskAls = new AsyncLocalStorage<AiTaskContext>()

/** 在 AI 任务上下文内运行：关联 task_key、登记去重处理条数、分配尝试序号（重试统计） */
export function runWithAiTask<T>(
    store: Store,
    opts: { taskKey: string; purpose: string; itemKeys: string[]; firstOrganize?: boolean },
    fn: () => Promise<T>,
): Promise<T> {
    const firstOrganize = opts.firstOrganize === true
    const itemKeys = [...new Set(opts.itemKeys.filter(Boolean))].slice(0, 5000)
    try {
        store.registerAiTaskItems(opts.taskKey, itemKeys, opts.purpose, firstOrganize)
    } catch {
        // 分析统计失败不影响业务
    }
    const ctx: AiTaskContext = { taskKey: opts.taskKey, purpose: opts.purpose, firstOrganize, itemKeys, attempts: 0 }
    return aiTaskAls.run(ctx, fn)
}

export function currentAiTask(): { taskKey: string; purpose: string; firstOrganize: boolean; itemKeys: string[] } | null {
    const c = aiTaskAls.getStore()
    if (!c) return null
    return { taskKey: c.taskKey, purpose: c.purpose, firstOrganize: c.firstOrganize, itemKeys: c.itemKeys }
}

/** 单次逻辑模型调用上下文（重置尝试序号；重试复用同一 task_key 时 attempt 递增） */
export function runWithAiCall<T>(fn: () => Promise<T>): Promise<T> {
    const c = aiTaskAls.getStore()
    if (!c) return fn()
    const nested: AiTaskContext = { ...c, attempts: 0 }
    return aiTaskAls.run(nested, fn)
}

function nextAttempt(): number {
    const c = aiTaskAls.getStore()
    if (!c) return 1
    c.attempts += 1
    return c.attempts
}

function costSourceOf(model: string, baseUrl: string | undefined, priceSource: string | null): string {
    const local =
        priceSource === 'local_free' ||
        /(^|\.)(localhost|127\.0\.0\.1)$/.test(safeHost(baseUrl)) ||
        /mock|ollama/i.test(model)
    return local ? 'local' : process.env.MF_OFFICIAL_AI === '1' ? 'official' : 'byok'
}

function writeUsage(
    store: Store,
    input: {
        model: string
        kind: 'chat' | 'embeddings'
        purpose: string
        baseUrl?: string
        promptTokens: number
        completionTokens: number
        totalTokens: number
        usageMissing: boolean
        durationMs?: number | null
    },
): void {
    const quote = quoteUsage({
        model: input.model,
        baseUrl: input.baseUrl,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        kind: input.kind,
    })
    const ctx = currentAiTask()
    const attempt = nextAttempt()
    store.recordAiUsage({
        purpose: input.purpose,
        kind: input.kind,
        model: input.model,
        promptTokens: input.promptTokens,
        completionTokens: input.completionTokens,
        totalTokens: input.totalTokens,
        costUsdMicros: quote.costUsdMicros,
        priceSource: quote.priceSource,
        priceBand: quote.priceBand,
        usageMissing: input.usageMissing,
        costSource: costSourceOf(input.model, input.baseUrl, quote.priceSource),
        taskKey: ctx?.taskKey ?? null,
        processedItems: ctx?.itemKeys.length ?? 0,
        outcome: 'success',
        attempt,
        durationMs: input.durationMs ?? null,
        firstOrganize: ctx?.firstOrganize ?? false,
    })
}

/** 旧入口兼容（provider 测试/旧调用）；也读取 AI 任务上下文 */
export function recordLlmUsageEvent(store: Store, event: LlmUsageEvent): void {
    try {
        writeUsage(store, {
            model: event.model,
            kind: event.kind,
            purpose: event.purpose,
            baseUrl: event.baseUrl,
            promptTokens: event.promptTokens,
            completionTokens: event.completionTokens,
            totalTokens: event.totalTokens,
            usageMissing: event.usageMissing,
        })
    } catch {
        // 统计失败不影响主流程
    }
}

/** D213：LlmClient 每次调用尝试（成功/超时/审核拒收/失败）落入用量账本 */
export function recordLlmAttemptEvent(store: Store, event: LlmAttemptEvent): void {
    try {
        if (event.outcome === 'success' && event.usage) {
            writeUsage(store, {
                model: event.model,
                kind: event.kind,
                purpose: event.purpose,
                baseUrl: event.baseUrl,
                promptTokens: event.usage.promptTokens,
                completionTokens: event.usage.completionTokens,
                totalTokens: event.usage.totalTokens,
                usageMissing: event.usage.usageMissing,
                durationMs: event.durationMs,
            })
            return
        }
        const ctx = currentAiTask()
        const attempt = nextAttempt()
        store.recordAiUsage({
            purpose: event.purpose,
            kind: 'failed_call',
            model: event.model,
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costUsdMicros: null,
            priceSource: null,
            usageMissing: false,
            costSource: costSourceOf(event.model, event.baseUrl, null),
            taskKey: ctx?.taskKey ?? null,
            processedItems: ctx?.itemKeys.length ?? 0,
            outcome: event.outcome,
            attempt,
            durationMs: event.durationMs,
            firstOrganize: ctx?.firstOrganize ?? false,
        })
    } catch {
        // 统计失败不影响主流程
    }
}

/** 缓存命中（零模型调用）：记录处理后条数与命中次数 */
export function recordAiCacheHit(
    store: Store,
    input: { purpose: string; taskKey?: string; itemKeys?: string[]; firstOrganize?: boolean },
): void {
    try {
        const ctx = currentAiTask()
        const taskKey = input.taskKey ?? ctx?.taskKey ?? null
        const itemKeys = input.itemKeys ?? ctx?.itemKeys ?? []
        const firstOrganize = input.firstOrganize ?? ctx?.firstOrganize ?? false
        if (taskKey && itemKeys.length > 0) {
            store.registerAiTaskItems(taskKey, itemKeys, input.purpose, firstOrganize)
        }
        store.recordAiUsage({
            purpose: input.purpose,
            kind: 'cache_hit',
            model: 'cache',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costUsdMicros: 0,
            priceSource: 'cache',
            usageMissing: false,
            costSource: 'cache',
            taskKey,
            processedItems: itemKeys.length,
            outcome: 'cache_hit',
            attempt: 1,
            durationMs: 0,
            firstOrganize,
        })
    } catch {
        // 统计失败不影响主流程
    }
}

/** 规则引擎（零 Token）：区分成本来源 rule */
export function recordRuleUsage(
    store: Store,
    input: { purpose: string; taskKey?: string; itemKeys?: string[]; firstOrganize?: boolean },
): void {
    try {
        const ctx = currentAiTask()
        const taskKey = input.taskKey ?? ctx?.taskKey ?? null
        const itemKeys = input.itemKeys ?? ctx?.itemKeys ?? []
        const firstOrganize = input.firstOrganize ?? ctx?.firstOrganize ?? false
        if (taskKey && itemKeys.length > 0) {
            store.registerAiTaskItems(taskKey, itemKeys, input.purpose, firstOrganize)
        }
        store.recordAiUsage({
            purpose: input.purpose,
            kind: 'rule',
            model: 'rule',
            promptTokens: 0,
            completionTokens: 0,
            totalTokens: 0,
            costUsdMicros: 0,
            priceSource: 'rule',
            usageMissing: false,
            costSource: 'rule',
            taskKey,
            processedItems: itemKeys.length,
            outcome: 'rule',
            attempt: 1,
            durationMs: 0,
            firstOrganize,
        })
    } catch {
        // 统计失败不影响主流程
    }
}

export function isFirstOrganizePending(store: Store): boolean {
    return store.getPref('analytics_first_organize_done') !== true
}

export function markFirstOrganizeDone(store: Store): void {
    try {
        if (isFirstOrganizePending(store)) store.setPref('analytics_first_organize_done', true)
    } catch {
        // ignore
    }
}

function safeHost(baseUrl: string | undefined): string {
    try {
        return new URL(baseUrl ?? '').hostname.toLowerCase()
    } catch {
        return ''
    }
}
