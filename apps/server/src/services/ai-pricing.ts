/**
 * D192：按模型自动估价——LiteLLM 公开价目缓存 + 内置种子兜底。
 * 不引入 litellm 整包；费用单位 = 微美元（1 USD = 1_000_000 micros）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
    listActiveWindowRuleLabels,
    resolvePriceBand,
    type PriceBand,
} from './ai-pricing-windows'

export type PriceSource = 'litellm' | 'seed' | 'local_free'
export type { PriceBand }

export interface ModelRate {
    /** USD per input token */
    inputPerToken: number
    /** USD per output token（embeddings 可与 input 相同或 0） */
    outputPerToken: number
    source: PriceSource
    matchedId: string
}

export interface PriceQuote {
    costUsdMicros: number | null
    priceSource: PriceSource | null
    matchedId: string | null
    /** D193：高峰 / 空闲 / 标准（无时段规则） */
    priceBand: PriceBand | null
    bandMultiplier: number
    bandRuleId: string | null
}

export interface PriceCatalogStatus {
    syncedAt: string | null
    source: 'litellm' | 'seed' | 'mixed' | 'empty'
    modelCount: number
    cachePath: string
}

/** 人民币参考汇率（公开价目多为美元；仅展示用） */
export const CNY_PER_USD = 7.2

const LITELLM_URL =
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json'
const TTL_MS = 24 * 60 * 60_000
const FETCH_TIMEOUT_MS = 45_000

/**
 * 种子价：覆盖 providers.json 常见模型（USD / token）。
 * 在线 LiteLLM 缓存优先生效；离线/超时用本表。数值为公开列表量级，非账单对账。
 */
export const SEED_MODEL_PRICES: Record<string, { input: number; output: number }> = {
    'deepseek-chat': { input: 2.8e-7, output: 4.2e-7 },
    'deepseek-reasoner': { input: 5.5e-7, output: 2.19e-6 },
    'glm-4.7': { input: 1e-6, output: 1e-6 },
    'glm-4.7-air': { input: 5e-7, output: 5e-7 },
    'embedding-4': { input: 5e-7, output: 0 },
    'qwen-max': { input: 2.4e-6, output: 9.6e-6 },
    'qwen-plus': { input: 4e-7, output: 1.2e-6 },
    'text-embedding-v4': { input: 5e-7, output: 0 },
    'kimi-k2-0905-preview': { input: 1e-6, output: 3e-6 },
    'moonshot-v1-8k': { input: 1.2e-6, output: 1.2e-6 },
    'MiniMax-M2': { input: 8e-7, output: 8e-7 },
    'doubao-seed-1-6': { input: 8e-7, output: 2e-6 },
    'MiMo-M2': { input: 8e-7, output: 8e-7 },
    'gpt-5-mini': { input: 2.5e-7, output: 2e-6 },
    'text-embedding-3-small': { input: 2e-8, output: 0 },
    'claude-haiku-4-5': { input: 1e-6, output: 5e-6 },
    'bge-m3': { input: 0, output: 0 },
    'mock-chat': { input: 0, output: 0 },
    mock: { input: 0, output: 0 },
}

interface CacheFile {
    syncedAt: string
    rates: Record<string, { input: number; output: number }>
}

let mem: { syncedAt: string; map: Map<string, { input: number; output: number }>; loadedAt: number } | null =
    null
let dataDirRef: string | null = null

export function initAiPricing(dataDir: string): void {
    dataDirRef = dataDir
}

function cachePath(): string {
    const dir = path.join(dataDirRef ?? '.', 'cache')
    mkdirSync(dir, { recursive: true })
    return path.join(dir, 'model-prices.json')
}

function seedMap(): Map<string, { input: number; output: number }> {
    const m = new Map<string, { input: number; output: number }>()
    for (const [k, v] of Object.entries(SEED_MODEL_PRICES)) {
        m.set(k.toLowerCase(), { input: v.input, output: v.output })
    }
    return m
}

function loadDiskCache(): CacheFile | null {
    const p = cachePath()
    if (!existsSync(p)) return null
    try {
        const j = JSON.parse(readFileSync(p, 'utf8')) as CacheFile
        if (!j?.rates || typeof j.rates !== 'object') return null
        return j
    } catch {
        return null
    }
}

function applyCache(file: CacheFile): void {
    const map = new Map<string, { input: number; output: number }>()
    for (const [k, v] of Object.entries(file.rates)) {
        if (typeof v?.input === 'number' && typeof v?.output === 'number') {
            map.set(k.toLowerCase(), { input: v.input, output: v.output })
        }
    }
    mem = { syncedAt: file.syncedAt, map, loadedAt: Date.now() }
}

/** 从 LiteLLM JSON 抽 input/output per-token */
export function extractRatesFromLitellmJson(raw: unknown): Record<string, { input: number; output: number }> {
    const out: Record<string, { input: number; output: number }> = {}
    if (!raw || typeof raw !== 'object') return out
    for (const [id, row] of Object.entries(raw as Record<string, unknown>)) {
        if (id.startsWith('sample_') || !row || typeof row !== 'object') continue
        const r = row as { input_cost_per_token?: unknown; output_cost_per_token?: unknown }
        const input = Number(r.input_cost_per_token)
        const output = Number(r.output_cost_per_token)
        if (!Number.isFinite(input) || input < 0) continue
        out[id] = {
            input,
            output: Number.isFinite(output) && output >= 0 ? output : 0,
        }
    }
    return out
}

export async function refreshPriceCatalog(force = false): Promise<PriceCatalogStatus> {
    ensureMem(false)
    if (!force && mem && Date.now() - mem.loadedAt < TTL_MS && mem.map.size > seedMap().size) {
        return statusOf()
    }
    try {
        const res = await fetch(LITELLM_URL, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = (await res.json()) as unknown
        const rates = extractRatesFromLitellmJson(json)
        if (Object.keys(rates).length < 10) throw new Error('catalog_too_small')
        const file: CacheFile = { syncedAt: new Date().toISOString(), rates }
        writeFileSync(cachePath(), JSON.stringify(file))
        applyCache(file)
    } catch {
        // 拉取失败：保留旧缓存；若无缓存则用种子
        if (!mem) {
            const seed = seedMap()
            mem = {
                syncedAt: new Date().toISOString(),
                map: seed,
                loadedAt: Date.now(),
            }
        }
    }
    return statusOf()
}

function ensureMem(triggerBackgroundRefresh: boolean): void {
    if (mem) {
        if (triggerBackgroundRefresh && Date.now() - mem.loadedAt >= TTL_MS) {
            void refreshPriceCatalog(true).catch(() => {})
        }
        return
    }
    const disk = loadDiskCache()
    if (disk) {
        applyCache(disk)
        if (triggerBackgroundRefresh && Date.now() - Date.parse(disk.syncedAt) >= TTL_MS) {
            void refreshPriceCatalog(true).catch(() => {})
        }
        return
    }
    mem = { syncedAt: new Date().toISOString(), map: seedMap(), loadedAt: Date.now() }
    void refreshPriceCatalog(true).catch(() => {})
}

export function priceCatalogStatus(): PriceCatalogStatus {
    ensureMem(true)
    return statusOf()
}

function statusOf(): PriceCatalogStatus {
    const m = mem
    if (!m) {
        return { syncedAt: null, source: 'empty', modelCount: 0, cachePath: cachePath() }
    }
    const seedSize = seedMap().size
    const source: PriceCatalogStatus['source'] =
        m.map.size <= seedSize ? 'seed' : m.map.size > seedSize * 2 ? 'litellm' : 'mixed'
    return {
        syncedAt: m.syncedAt,
        source,
        modelCount: m.map.size,
        cachePath: cachePath(),
    }
}

export function isLocalFreeModel(model: string, baseUrl?: string | null): boolean {
    const m = model.toLowerCase()
    if (m.includes('mock') || m.includes('ollama') || m === 'bge-m3') return true
    if (!baseUrl) return false
    try {
        const u = new URL(baseUrl)
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') return true
        if (u.port === '11434') return true
    } catch {
        if (/localhost|127\.0\.0\.1|11434/.test(baseUrl)) return true
    }
    return false
}

/** 匹配价目：精确 → 去前缀 → 后缀 → 种子 → local_free */
export function resolveModelRate(model: string, baseUrl?: string | null): ModelRate | null {
    ensureMem(true)
    if (isLocalFreeModel(model, baseUrl)) {
        return { inputPerToken: 0, outputPerToken: 0, source: 'local_free', matchedId: model }
    }
    const map = mem?.map ?? seedMap()
    const raw = model.trim()
    const lower = raw.toLowerCase()

    const hit = (id: string, source: PriceSource): ModelRate | null => {
        const row = map.get(id.toLowerCase())
        if (!row) return null
        return {
            inputPerToken: row.input,
            outputPerToken: row.output,
            source: source === 'litellm' && seedMap().has(id.toLowerCase()) && map === mem?.map ? 'litellm' : source,
            matchedId: id,
        }
    }

    // 精确
    if (map.has(lower)) {
        const inSeedOnly = seedMap().has(lower) && !(mem && mem.map.size > seedMap().size && mem.map.has(lower))
        // 若内存来自 litellm 缓存且含该键 → litellm；否则若仅种子 → seed
        const source: PriceSource =
            mem && mem.map.size > seedMap().size && mem.map.has(lower) ? 'litellm' : seedMap().has(lower) ? 'seed' : 'litellm'
        void inSeedOnly
        return {
            inputPerToken: map.get(lower)!.input,
            outputPerToken: map.get(lower)!.output,
            source,
            matchedId: raw,
        }
    }

    // 去 provider/ 前缀
    const slash = lower.lastIndexOf('/')
    if (slash >= 0) {
        const bare = lower.slice(slash + 1)
        if (map.has(bare)) {
            return {
                inputPerToken: map.get(bare)!.input,
                outputPerToken: map.get(bare)!.output,
                source: mem && mem.map.size > seedMap().size ? 'litellm' : 'seed',
                matchedId: bare,
            }
        }
    }

    // 后缀匹配（价目键以 /model 结尾或以 model 结尾）
    let best: { id: string; len: number } | null = null
    for (const id of map.keys()) {
        if (id === lower || id.endsWith('/' + lower) || id.endsWith(lower)) {
            if (!best || id.length < best.len) best = { id, len: id.length }
        }
        if (lower.endsWith(id) && id.length >= 4) {
            if (!best || id.length > best.len) best = { id, len: id.length }
        }
    }
    if (best) {
        const row = map.get(best.id)!
        return {
            inputPerToken: row.input,
            outputPerToken: row.output,
            source: mem && mem.map.size > seedMap().size ? 'litellm' : 'seed',
            matchedId: best.id,
        }
    }

    // 种子精确（内存可能是旧 litellm 且未含该键）
    const seed = seedMap().get(lower)
    if (seed) {
        return { inputPerToken: seed.input, outputPerToken: seed.output, source: 'seed', matchedId: raw }
    }

    return null
}

export function quoteUsage(input: {
    model: string
    baseUrl?: string | null
    promptTokens: number
    completionTokens: number
    kind: 'chat' | 'embeddings'
    /** 计价时刻；缺省=现在（上海时区判高峰/空闲） */
    at?: Date
}): PriceQuote {
    const rate = resolveModelRate(input.model, input.baseUrl)
    if (!rate) {
        return {
            costUsdMicros: null,
            priceSource: null,
            matchedId: null,
            priceBand: null,
            bandMultiplier: 1,
            bandRuleId: null,
        }
    }
    const band = resolvePriceBand(input.model, input.at ?? new Date())
    const prompt = Math.max(0, input.promptTokens)
    const completion = input.kind === 'embeddings' ? 0 : Math.max(0, input.completionTokens)
    const usd =
        (prompt * rate.inputPerToken + completion * rate.outputPerToken) * band.multiplier
    const micros = Math.round(usd * 1_000_000)
    return {
        costUsdMicros: micros,
        priceSource: rate.source,
        matchedId: rate.matchedId,
        priceBand: band.band,
        bandMultiplier: band.multiplier,
        bandRuleId: band.ruleId,
    }
}

export { listActiveWindowRuleLabels, resolvePriceBand }

export function microsToUsd(micros: number | null | undefined): number | null {
    if (micros == null || !Number.isFinite(micros)) return null
    return micros / 1_000_000
}

export function usdToCny(usd: number | null | undefined): number | null {
    if (usd == null || !Number.isFinite(usd)) return null
    return Math.round(usd * CNY_PER_USD * 100) / 100
}

/** 测试用：重置内存态 */
export function _resetAiPricingForTest(): void {
    mem = null
}
