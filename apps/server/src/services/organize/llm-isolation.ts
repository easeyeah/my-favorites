/**
 * D43 二分隔离 + D123 拒收负缓存（单一实现：旧整理会话与整理任务共用）
 *
 * 供应商内容审核是**整包拒收**：批里混进一条敏感内容，整批 30–40 条一起失败。
 * 本模块把「漏判」的代价压到一条：
 *  1. 批次拒收 → 对半拆成两次串行重试，直到单条（该条即肇因项）；
 *  2. 预算 `MAX_ISOLATE_CALLS` 只计**拆分批次的调用**——正常批次不计，否则分批后
 *     第一批就把预算烧光，后续批次的毒丸再也无法隔离（D104 教训）；
 *  3. 预算耗尽 → 放弃条目如实上报（不静默、不误伤整块）；
 *  4. 非审核错误（故障/限流）原样上抛，由调用方按批保持原位并计入失败。
 *
 * D123 负缓存：定位到的肇因条目按指纹落库（`llm_reject_cache`），下一次整理
 * 出网前直接跳过——重跑、引擎修复后重新生成都不再为同一条内容重复付费。
 * 指纹只含标题与规范 URL、**不含模型**：拒收是内容属性，换模型同样会被拒。
 */
import { createHash } from 'node:crypto'
import { REJECT_CACHE_VERSION } from '@mf/shared'
import { isLlmContentModeration } from '@mf/ai/llm-client'

/** D43 二分隔离的额外 LLM 调用预算上限（40 条批次内定位一颗毒丸 ≈ log2(40) ≈ 6 次失败重试，
 *  预算 12 支持两颗；全局共享，防「每批都有毒丸」的审核风暴雪崩）。 */
export const MAX_ISOLATE_CALLS = 12

/** 拒收负缓存指纹（标题 + 规范 URL；不含模型——拒收是内容属性不是模型属性） */
export function rejectFingerprintOf(title: string, urlCanonical: string): string {
    const digest = createHash('sha256')
        .update(`${title ?? ''}\n${(urlCanonical ?? '').toLowerCase()}`, 'utf8')
        .digest('hex')
    return `r${REJECT_CACHE_VERSION}:${digest.slice(0, 32)}`
}

export interface IsolatedOutcome<T, R> {
    /** 成功分类的结果（调用方已解析，index 相对各自子切片） */
    ok: R[]
    /** 定位到的肇因条目（单条仍被拒收） */
    rejected: T[]
    /** 隔离预算耗尽：放弃处理，调用方如实计入失败 */
    abandoned: T[]
}

/**
 * 带二分隔离的模型调用。
 * `call` 接收子切片并返回**已解析**的结果（索引相对子切片）；抛审核类错误即触发隔离。
 */
export async function runWithIsolation<T, R>(
    items: T[],
    call: (slice: T[]) => Promise<R[]>,
    budget: { calls: number },
    maxCalls = MAX_ISOLATE_CALLS,
): Promise<IsolatedOutcome<T, R>> {
    try {
        return { ok: await call(items), rejected: [], abandoned: [] }
    } catch (err) {
        if (!isLlmContentModeration(err)) throw err
        if (items.length === 1) return { ok: [], rejected: items, abandoned: [] }
        if (budget.calls >= maxCalls) return { ok: [], rejected: [], abandoned: items }
        budget.calls++
        const mid = Math.ceil(items.length / 2)
        const left = await runWithIsolation(items.slice(0, mid), call, budget, maxCalls)
        const right = await runWithIsolation(items.slice(mid), call, budget, maxCalls)
        return {
            ok: [...left.ok, ...right.ok],
            rejected: [...left.rejected, ...right.rejected],
            abandoned: [...left.abandoned, ...right.abandoned],
        }
    }
}
