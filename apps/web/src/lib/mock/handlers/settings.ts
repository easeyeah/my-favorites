import type { ProviderConfigRow } from '../../api'
import { h, db, nid, now, type MockCtx } from '../db'

export function handleSettings(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/settings/providers') return db.providers

    // D28 通知偏好（管理台侧）：读 + 改（演示态存内存）
    if (method === 'GET' && path === '/settings/prefs') {
        return {
            topCategories: ['开发', '工具', '阅读清单'],
            planningModelConfigured: true,
            adoption: {},
            notifyStyle: db.notifyStyle,
            organizeRules: db.organizeRules,
            materialBookmarkPolicy: db.materialBookmarkPolicy,
            preferExistingDirs: db.preferExistingDirs,
            organizeCategoryCount: db.organizeCategoryCount,
            organizeTaxonomy: db.organizeTaxonomy,
            learningEnabled: db.learningEnabled,
            learningStatus: {
                activeModel: db.learningModelVersion,
                sampleCount: db.learningSignals.length,
                lastTrainedAt: db.learningModelVersion ? h(1) : null,
                lastError: null,
            },
        }
    }

    if (method === 'PATCH' && path === '/settings/prefs') {
        const body = (ctx.body ?? {}) as {
            notifyStyle?: string
            organizeRules?: string[]
            materialBookmarkPolicy?: string
            preferExistingDirs?: boolean
            clearOrganizeCache?: boolean
            organizeCategoryCount?: number
            organizeTaxonomy?: null
            learningEnabled?: boolean
        }
        if (body.notifyStyle === 'toast' || body.notifyStyle === 'silent') db.notifyStyle = body.notifyStyle
        if (Array.isArray(body.organizeRules)) db.organizeRules = body.organizeRules
        if (body.materialBookmarkPolicy === 'remove' || body.materialBookmarkPolicy === 'keep')
            db.materialBookmarkPolicy = body.materialBookmarkPolicy
        if (typeof body.preferExistingDirs === 'boolean') db.preferExistingDirs = body.preferExistingDirs
        if (
            typeof body.organizeCategoryCount === 'number' &&
            body.organizeCategoryCount >= 5 &&
            body.organizeCategoryCount <= 15
        ) {
            db.organizeCategoryCount = Math.trunc(body.organizeCategoryCount)
        }
        // D125：只接受 null（清空骨架），与服务端同口径
        if (body.organizeTaxonomy === null) db.organizeTaxonomy = null
        if (typeof body.learningEnabled === 'boolean') db.learningEnabled = body.learningEnabled
        return {
            ok: true,
            notifyStyle: db.notifyStyle,
            organizeRules: db.organizeRules,
            materialBookmarkPolicy: db.materialBookmarkPolicy,
            preferExistingDirs: db.preferExistingDirs,
            organizeCategoryCount: db.organizeCategoryCount,
            organizeTaxonomy: db.organizeTaxonomy,
        }
    }

    // 在线模型列表（演示：模拟供应商 /models 响应）
    if (method === 'GET' && seg[0] === 'settings' && seg[1] === 'providers' && seg[2] && seg[3] === 'models') {
        return {
            models: ['deepseek-chat', 'deepseek-reasoner', 'deepseek-v3-0324', 'deepseek-r1-0528', 'deepseek-coder'],
        }
    }

    if (method === 'GET' && path === '/privacy/rules') return { patterns: [...db.privacy], revision: 7 }

    if (method === 'GET' && path === '/settings/webhooks') return { webhooks: db.webhooks }

    if (method === 'POST' && path === '/settings/webhooks') {
        const body = (ctx.body ?? {}) as { url?: string; events?: string[] }
        if (!body.url || !/^https?:\/\//.test(body.url)) return { error: 'url_required' }
        const wh = { id: nid('wh'), url: body.url, events: body.events ?? ['bookmark.added'], enabled: true }
        db.webhooks.push(wh)
        return wh
    }

    if (method === 'PATCH' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg.length === 3) {
        const wh = db.webhooks.find(x => x.id === seg[2])
        if (!wh) return { error: 'not_found' }
        const body = (ctx.body ?? {}) as { enabled?: boolean }
        if (body.enabled !== undefined) wh.enabled = body.enabled
        return wh
    }

    if (method === 'DELETE' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg.length === 3) {
        db.webhooks = db.webhooks.filter(x => x.id !== seg[2])
        return { ok: true }
    }

    if (method === 'POST' && seg[0] === 'settings' && seg[1] === 'webhooks' && seg[3] === 'test' && seg.length === 4) {
        const wh = db.webhooks.find(x => x.id === seg[2])
        if (!wh) return undefined
        if (!/^https?:\/\//.test(wh.url)) return { ok: false, error: 'url_invalid' }
        return { ok: true }
    }

    // ---------- 设置 ----------
    if (method === 'POST' && path === '/settings/providers') {
        const body = (ctx.body ?? {}) as {
            id?: string
            providerId: string
            baseUrl: string
            purposeModels?: ProviderConfigRow['purpose_models']
        }
        if (body.id) {
            const r = db.providers.find(x => x.id === body.id)
            if (r) {
                r.provider_id = body.providerId
                r.base_url = body.baseUrl
                if (body.purposeModels) r.purpose_models = body.purposeModels
                return r
            }
        }
        const row: ProviderConfigRow = {
            id: nid('prov'),
            provider_id: body.providerId,
            base_url: body.baseUrl,
            api_key: '********',
            has_key: true,
            purpose_models: body.purposeModels ?? {},
            enabled: 1,
            created_at: now(),
        }
        db.providers.push(row)
        return row
    }

    if (method === 'POST' && seg[0] === 'settings' && seg[1] === 'providers' && seg[2] === 'test') {
        return { ok: true, sample: '（演示模式）你好，模型连接正常。' }
    }

    // D192 用量报表（演示假数据）
    if (method === 'GET' && path === '/settings/ai-usage') {
        const requested = ctx.query.get('range')
        const range = requested === 'today' || requested === '30d' ? requested : '7d'
        const dayCount = range === 'today' ? 1 : range === '30d' ? 30 : 7
        const byDay = Array.from({ length: dayCount }, (_, i) => {
            const d = new Date()
            d.setDate(d.getDate() - (dayCount - 1 - i))
            const y = d.getFullYear()
            const m = String(d.getMonth() + 1).padStart(2, '0')
            const dayNum = String(d.getDate()).padStart(2, '0')
            const day = `${y}-${m}-${dayNum}`
            const calls = 2 + ((i * 3) % 5)
            return {
                day,
                calls,
                promptTokens: calls * 2800,
                completionTokens: calls * 800,
                totalTokens: calls * 3600,
                costUsdMicros: calls * 900,
                costUsd: (calls * 900) / 1_000_000,
                costCny: Math.round(((calls * 900) / 1_000_000) * 7.2 * 100) / 100,
            }
        })
        const calls = byDay.reduce((s, r) => s + r.calls, 0)
        const promptTokens = byDay.reduce((s, r) => s + r.promptTokens, 0)
        const completionTokens = byDay.reduce((s, r) => s + r.completionTokens, 0)
        const costUsdMicros = byDay.reduce((s, r) => s + r.costUsdMicros, 0)
        const costUsd = costUsdMicros / 1_000_000
        const unpricedCalls = Math.min(2, calls)
        return {
            range,
            cnyPerUsd: 7.2,
            summary: {
                calls,
                promptTokens,
                completionTokens,
                totalTokens: promptTokens + completionTokens,
                costUsdMicros,
                costUsd,
                costCny: Math.round(costUsd * 7.2 * 100) / 100,
                pricedCalls: Math.max(0, calls - unpricedCalls),
                unpricedCalls,
                peakCalls: Math.round(calls * 0.4),
                offpeakCalls: Math.round(calls * 0.5),
            },
            byModel: [
                {
                    model: 'deepseek-chat',
                    calls: Math.max(1, Math.round(calls * 0.66)),
                    promptTokens: Math.round(promptTokens * 0.7),
                    completionTokens: Math.round(completionTokens * 0.66),
                    totalTokens: Math.round((promptTokens + completionTokens) * 0.69),
                    costUsdMicros: Math.round(costUsdMicros * 0.66),
                    costUsd: Math.round(costUsdMicros * 0.66) / 1_000_000,
                    costCny: Math.round((costUsdMicros * 0.66) / 1_000_000 * 7.2 * 100) / 100,
                    priceSource: 'seed',
                    peakCalls: Math.round(calls * 0.24),
                    offpeakCalls: Math.round(calls * 0.42),
                },
                {
                    model: 'qwen-plus',
                    calls: Math.max(1, Math.round(calls * 0.28)),
                    promptTokens: Math.round(promptTokens * 0.28),
                    completionTokens: Math.round(completionTokens * 0.3),
                    totalTokens: Math.round((promptTokens + completionTokens) * 0.285),
                    costUsdMicros: Math.round(costUsdMicros * 0.34),
                    costUsd: Math.round(costUsdMicros * 0.34) / 1_000_000,
                    costCny: Math.round((costUsdMicros * 0.34) / 1_000_000 * 7.2 * 100) / 100,
                    priceSource: 'seed',
                    peakCalls: Math.round(calls * 0.16),
                    offpeakCalls: Math.round(calls * 0.08),
                },
                {
                    model: 'custom-local',
                    calls: Math.max(1, calls - Math.round(calls * 0.66) - Math.round(calls * 0.28)),
                    promptTokens: Math.round(promptTokens * 0.02),
                    completionTokens: Math.round(completionTokens * 0.04),
                    totalTokens: Math.round((promptTokens + completionTokens) * 0.025),
                    costUsdMicros: null,
                    costUsd: null,
                    costCny: null,
                    priceSource: null,
                    peakCalls: 0,
                    offpeakCalls: 0,
                },
            ],
            byDay,
            priceCatalog: {
                syncedAt: new Date().toISOString(),
                source: 'seed',
                modelCount: 18,
            },
            timeWindows: {
                rules: [
                    'DeepSeek：工作日 9–12 / 14–18 高峰，其余空闲（半价；节假日全天空闲）',
                    '百炼千问：22:00–08:00 错峰约 4 折（限时活动口径，以账单为准）',
                ],
                deepseekNow: 'offpeak',
                note: '智谱按量 API 无时段价；DeepSeek / 百炼千问按上海时区规则自动乘算。',
            },
        }
    }

    if (method === 'POST' && path === '/privacy/rules') {
        const body = (ctx.body ?? {}) as { add?: string[]; remove?: string[] }
        if (body.add) db.privacy = [...new Set([...db.privacy, ...body.add])]
        if (body.remove) db.privacy = db.privacy.filter(p => !body.remove!.includes(p))
        return { patterns: [...db.privacy], purged: body.remove ? { bookmarks: 0, snapshots: 0 } : null }
    }
    return undefined
}
