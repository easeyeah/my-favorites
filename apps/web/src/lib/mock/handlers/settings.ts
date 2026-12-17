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
                activeModel: 3,
                sampleCount: db.learningSignals.length,
                lastTrainedAt: h(1),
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
        const range = ctx.query.get('range') || '7d'
        return {
            range: range === 'today' || range === '30d' ? range : '7d',
            cnyPerUsd: 7.2,
            summary: {
                calls: 42,
                promptTokens: 128_400,
                completionTokens: 36_200,
                totalTokens: 164_600,
                costUsdMicros: 48_600,
                costUsd: 0.0486,
                costCny: 0.35,
                pricedCalls: 40,
                unpricedCalls: 2,
                peakCalls: 18,
                offpeakCalls: 22,
            },
            byModel: [
                {
                    model: 'deepseek-chat',
                    calls: 28,
                    promptTokens: 90_000,
                    completionTokens: 24_000,
                    totalTokens: 114_000,
                    costUsdMicros: 32_000,
                    costUsd: 0.032,
                    costCny: 0.23,
                    priceSource: 'seed',
                    peakCalls: 10,
                    offpeakCalls: 18,
                },
                {
                    model: 'qwen-plus',
                    calls: 12,
                    promptTokens: 36_000,
                    completionTokens: 11_000,
                    totalTokens: 47_000,
                    costUsdMicros: 16_600,
                    costUsd: 0.0166,
                    costCny: 0.12,
                    priceSource: 'seed',
                    peakCalls: 8,
                    offpeakCalls: 4,
                },
                {
                    model: 'custom-local',
                    calls: 2,
                    promptTokens: 2400,
                    completionTokens: 1200,
                    totalTokens: 3600,
                    costUsdMicros: null,
                    costUsd: null,
                    costCny: null,
                    priceSource: null,
                    peakCalls: 0,
                    offpeakCalls: 0,
                },
            ],
            byDay: Array.from({ length: 12 }, (_, i) => {
                const d = new Date()
                d.setDate(d.getDate() - i)
                const day = d.toISOString().slice(0, 10)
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
            }),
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

    if (method === 'POST' && path === '/settings/ai-usage/prices/refresh') {
        return {
            ok: true,
            priceCatalog: { syncedAt: new Date().toISOString(), source: 'seed', modelCount: 18 },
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
