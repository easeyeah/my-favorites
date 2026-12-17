/**
 * 设置：BYOK 供应商配置（Key 加密落库 / 连通性测试 / 在线模型列表）、
 * 偏好（通知方式 / 整理规则 / 转资料后书签处理）、出站 Webhook（D33）。
 * 配置变更入审计（D58）：绝不落 apiKey / 密码。
 */
import type { Hono } from 'hono'
import { deliverHook } from '../services/hooks'
import { guardedFetch } from '../security/fetch-guard'
import { keyForUse } from '../security/secret-box'
import {
    ORGANIZE_CATEGORY_COUNT_DEFAULT,
    ORGANIZE_CATEGORY_COUNT_MAX,
    ORGANIZE_CATEGORY_COUNT_MIN,
} from '../services/organize/organize-task-plan'
import { clientKeyOf, type RouteContext } from './context'
import {
    CNY_PER_USD,
    listActiveWindowRuleLabels,
    microsToUsd,
    priceCatalogStatus,
    refreshPriceCatalog,
    resolvePriceBand,
    usdToCny,
} from '../services/ai-pricing'
import { recordLlmUsageEvent } from '../services/ai-usage'
import { trackFeatureUsed } from '../services/analytics'

/** D134：生产未配 MF_SECRET_KEY 的保存失败 → 统一可解释响应（Provider Key 与 hook secret 共用） */
function secretKeyErrorBody(err: unknown): { error: string; hint: string } | null {
    return String(err).includes('MF_SECRET_KEY_required_for_provider_keys')
        ? {
              error: 'MF_SECRET_KEY_required_for_provider_keys',
              hint: '在部署环境中设置 MF_SECRET_KEY（≥16 字符）后再保存密钥',
          }
        : null
}

export function mountSettings(api: Hono, ctx: RouteContext): void {
    const { store, guardConfig } = ctx

    // ---------- BYOK 供应商配置（F3.7 技术方案 §6.1） ----------
    api.get('/settings/providers', c => c.json(store.listProviderConfigs()))

    api.post('/settings/providers', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            id?: string
            providerId?: string
            baseUrl?: string
            apiKey?: string | null
            purposeModels?: Record<string, string>
            enabled?: boolean
        }
        if (!body.providerId || !body.baseUrl) {
            return c.json({ error: 'providerId_and_baseUrl_required' }, 400)
        }
        let id: string
        try {
            id = store.saveProviderConfig({
                id: body.id,
                providerId: body.providerId,
                baseUrl: body.baseUrl,
                apiKey: body.apiKey ?? null,
                purposeModels: body.purposeModels ?? {},
                enabled: body.enabled,
            })
        } catch (err) {
            // A4-2：生产未配置 MF_SECRET_KEY → 明确指引（不静默明文落库）
            const mapped = secretKeyErrorBody(err)
            if (mapped) return c.json(mapped, 400)
            throw err
        }
        // D58：配置变更入审计——detail 只落 providerId 与启停，绝不落 apiKey
        store.audit(
            'provider.saved',
            `保存 AI 供应商配置：${body.providerId}${body.enabled === false ? '（已停用）' : ''}`,
            clientKeyOf(c),
        )
        return c.json({ id }, 201)
    })

    api.post('/settings/providers/test', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            baseUrl?: string
            apiKey?: string
            model?: string
        }
        if (!body.baseUrl) return c.json({ error: 'baseUrl_required' }, 400)
        try {
            const { LlmClient } = await import('@mf/ai/llm-client')
            const client = new LlmClient({
                baseUrl: body.baseUrl,
                apiKey: body.apiKey ?? null,
                model: body.model ?? 'default',
                purpose: 'other',
                onUsage: e => recordLlmUsageEvent(store, e),
            })
            const content = await client.chat([{ role: 'user', content: 'ping' }], { timeoutMs: 10_000 })
            return c.json({ ok: true, sample: content.slice(0, 80) })
        } catch (err) {
            return c.json({ ok: false, error: String(err).slice(0, 200) })
        }
    })

    // ---------- D192 AI 用量报表 ----------
    api.get('/settings/ai-usage', c => {
        const raw = (c.req.query('range') ?? '7d') as string
        const range = raw === 'today' || raw === '30d' || raw === '7d' ? raw : '7d'
        const report = store.aiUsageReport(range)
        const catalog = priceCatalogStatus()
        const mapCost = (micros: number | null) => {
            const usd = microsToUsd(micros)
            return { costUsd: usd, costCny: usdToCny(usd) }
        }
        const nowBand = resolvePriceBand('deepseek-chat')
        return c.json({
            range,
            cnyPerUsd: CNY_PER_USD,
            summary: {
                ...report.summary,
                ...mapCost(report.summary.costUsdMicros),
            },
            byModel: report.byModel.map(r => ({ ...r, ...mapCost(r.costUsdMicros) })),
            byDay: report.byDay.map(r => ({ ...r, ...mapCost(r.costUsdMicros) })),
            priceCatalog: catalog,
            timeWindows: {
                rules: listActiveWindowRuleLabels(),
                /** 示例：当前上海时间下 DeepSeek 处于高峰还是空闲（便于用户对照） */
                deepseekNow: nowBand.band,
                note: '智谱按量 API 无时段价；DeepSeek / 百炼千问按上海时区规则自动乘算。',
            },
        })
    })

    api.post('/settings/ai-usage/prices/refresh', async c => {
        const catalog = await refreshPriceCatalog(true)
        return c.json({ ok: true, priceCatalog: catalog })
    })

    // 拉取供应商在线模型列表（OpenAI 兼容 GET /models；Anthropic 走自有端点与协议头）
    api.get('/settings/providers/:id/models', async c => {
        const row = store.enabledProviderConfigs().find(r => r.id === c.req.param('id'))
        if (!row) return c.json({ error: 'provider_not_found_or_disabled' }, 404)
        const base = row.base_url.replace(/\/$/, '')
        const isAnthropic = row.provider_id === 'anthropic'
        const url = isAnthropic ? `${base}/v1/models` : `${base}/models`
        const headers: Record<string, string> = isAnthropic
            ? { 'x-api-key': row.api_key ?? '', 'anthropic-version': '2023-06-01' }
            : row.api_key
              ? { authorization: `Bearer ${row.api_key}` }
              : {}
        try {
            // A1-4 统一出站守卫：管理员配置的 base_url 同样可能指向内网元数据端点（SSRF），
            // 与 crawl/favicon 同规——guardedFetch（SSRF 校验+连接固定+字节上限），不用裸 fetch
            const res = await guardedFetch(
                url,
                guardConfig,
                { headers },
                {
                    maxBytes: 1_000_000,
                    timeoutMs: 10_000,
                    totalTimeoutMs: 15_000,
                },
            )
            if (!res.ok) {
                res.dispose()
                return c.json({ error: `provider_returned_${res.status}` }, 502)
            }
            const body = await res.readBody(1_000_000)
            const parsed = JSON.parse(body.toString('utf8')) as { data?: Array<{ id?: string }> }
            const models = (parsed.data ?? []).map(m => String(m.id ?? '')).filter(Boolean)
            return c.json({ models })
        } catch (err) {
            return c.json({ error: String(err).slice(0, 200) }, 502)
        }
    })

    api.get('/settings/prefs', c => {
        const storedCount = Number(store.getPref('organize_category_count'))
        return c.json({
            topCategories: store.topCategories(),
            ...(c.req.query('planning') === '1' ? { planningModelConfigured: !!ctx.organizeTasks.planningModel() } : {}),
            adoption: store.getPref('category_adoption') ?? {},
            // D28 通知方式（管理台侧）：toast 轻提示（默认）/ silent 静默仅版本记录。
            // D107 砍档：card 通知卡从未实现（等同 toast），存量偏好降级返回 toast
            notifyStyle:
                store.getPref('notify_style') === 'card' ? 'toast' : (store.getPref('notify_style') ?? 'toast'),
            // D101 转资料后书签处理：remove（默认，软移出隐藏）/ keep（保留在原目录，双份并存）
            materialBookmarkPolicy: store.getMaterialBookmarkPolicy(),
            // D120 已有目录优先（默认关 = 按内容重新规划精简分类）
            preferExistingDirs: store.getPref('organize_prefer_existing_dirs') === true,
            // D125 顶层大类：默认数量与已应用骨架（设置页展示 / 重置）
            organizeCategoryCount:
                Number.isFinite(storedCount) && storedCount > 0 ? storedCount : ORGANIZE_CATEGORY_COUNT_DEFAULT,
            organizeTaxonomy: store.getPref('organize_library_taxonomy') ?? null,
            // D127：能力模块开关随账号落库（此前只有 localStorage，服务端路由完全不感知）
            // D158：kbexport 入列；存量 pref 缺键时用默认值补齐（旧账号不因缺键被当「已关闭」）
            modules: {
                navsite: true,
                ai: true,
                kbexport: true,
                ...((store.getPref('modules') as Record<string, boolean> | null) ?? {}),
            },
            // 原型 12：整理偏好记忆（用户可查看/删除的规则，如「同一文档多版本共存时不合并」）
            organizeRules: store.getOrganizeRules(),
            learningEnabled: store.getPref('learning_enabled') !== false,
            learningStatus: {
                activeModel: store.getClassificationModel()?.version ?? null,
                sampleCount: store.countLearningSignals(),
                lastTrainedAt: store.getPref('learning_last_trained_at') ?? null,
                lastError: store.getPref('learning_last_error') ?? null,
            },
        })
    })

    // D28 + 原型 12：通知方式三档 / 整理偏好规则（管理台侧）
    api.patch('/settings/prefs', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            notifyStyle?: unknown
            organizeRules?: unknown
            materialBookmarkPolicy?: unknown
            preferExistingDirs?: unknown
            organizeCategoryCount?: unknown
            organizeTaxonomy?: unknown
            modules?: unknown
            learningEnabled?: unknown
        }
        if (body.notifyStyle !== undefined && !['toast', 'silent'].includes(body.notifyStyle as string)) {
            return c.json({ error: 'invalid_notify_style' }, 400)
        }
        if (body.notifyStyle !== undefined) store.setPref('notify_style', body.notifyStyle)
        if (
            body.materialBookmarkPolicy !== undefined &&
            !['remove', 'keep'].includes(body.materialBookmarkPolicy as string)
        ) {
            return c.json({ error: 'invalid_material_bookmark_policy' }, 400)
        }
        if (body.materialBookmarkPolicy !== undefined)
            store.setPref('material_bookmark_policy', body.materialBookmarkPolicy)
        if (body.preferExistingDirs !== undefined) {
            if (typeof body.preferExistingDirs !== 'boolean') {
                return c.json({ error: 'invalid_prefer_existing_dirs' }, 400)
            }
            store.setPref('organize_prefer_existing_dirs', body.preferExistingDirs)
        }
        if (body.organizeCategoryCount !== undefined) {
            const n = Math.trunc(Number(body.organizeCategoryCount))
            if (!Number.isFinite(n) || n < ORGANIZE_CATEGORY_COUNT_MIN || n > ORGANIZE_CATEGORY_COUNT_MAX) {
                return c.json({ error: 'invalid_organize_category_count' }, 400)
            }
            store.setPref('organize_category_count', n)
        }
        // D125：清空已应用的大类骨架（下次整库预览重新设计）。只接受 null。
        if (body.organizeTaxonomy !== undefined) {
            if (body.organizeTaxonomy !== null) return c.json({ error: 'invalid_organize_taxonomy' }, 400)
            store.setPref('organize_library_taxonomy', null)
        }
        if (body.modules !== undefined) {
            const raw = body.modules as { navsite?: unknown; ai?: unknown; kbexport?: unknown } | null
            if (!raw || typeof raw !== 'object' || typeof raw.navsite !== 'boolean' || typeof raw.ai !== 'boolean') {
                return c.json({ error: 'invalid_modules' }, 400)
            }
            // D158：kbexport（知识库导出）随账号落库；缺键视为未上报（GET 侧默认值补齐），
            // 兼容只带旧两键的客户端，不把新模块误存成关闭。
            store.setPref('modules', {
                navsite: raw.navsite,
                ai: raw.ai,
                ...(typeof raw.kbexport === 'boolean' ? { kbexport: raw.kbexport } : {}),
            })
        }
        if (body.learningEnabled !== undefined) {
            if (typeof body.learningEnabled !== 'boolean') {
                return c.json({ error: 'invalid_learning_enabled' }, 400)
            }
            store.setPref('learning_enabled', body.learningEnabled)
        }
        if (body.organizeRules !== undefined) {
            if (!Array.isArray(body.organizeRules) || body.organizeRules.some(r => typeof r !== 'string')) {
                return c.json({ error: 'invalid_organize_rules' }, 400)
            }
            store.setOrganizeRules(body.organizeRules as string[])
        }
        // D58：偏好变更入审计（记改了哪些项，不记值——规则列表可能很长）
        {
            const changed: string[] = []
            if (body.notifyStyle !== undefined) changed.push('通知方式')
            if (body.organizeRules !== undefined) changed.push('整理偏好规则')
            if (body.materialBookmarkPolicy !== undefined) changed.push('转资料后书签处理')
            if (body.preferExistingDirs !== undefined) changed.push('已有目录优先')
            if (body.organizeCategoryCount !== undefined) changed.push('大类数量')
            if (body.organizeTaxonomy !== undefined) changed.push('重新设计大类')
            if (body.modules !== undefined) changed.push('功能模块开关')
            if (body.learningEnabled !== undefined) changed.push('自动学习')
            if (changed.length > 0) store.audit('settings.changed', `更新偏好：${changed.join('、')}`, clientKeyOf(c))
        }
        return c.json({
            ok: true,
            preferExistingDirs: store.getPref('organize_prefer_existing_dirs') === true,
            notifyStyle: store.getPref('notify_style') ?? 'toast',
            organizeRules: store.getOrganizeRules(),
            materialBookmarkPolicy: store.getMaterialBookmarkPolicy(),
            organizeCategoryCount: Number(store.getPref('organize_category_count')) || ORGANIZE_CATEGORY_COUNT_DEFAULT,
            organizeTaxonomy: store.getPref('organize_library_taxonomy') ?? null,
            modules: (store.getPref('modules') as { navsite?: boolean; ai?: boolean } | null) ?? {
                navsite: true,
                ai: true,
            },
        })
    })

    // ---------- D33 集成 Hook（出站 Webhook：Key/Secret 落库、SSRF 防护、隐私前置） ----------
    api.get('/settings/webhooks', c => c.json({ webhooks: store.listHooks() }))

    const hookLabel = (label: unknown, url: string): string => {
        const raw = typeof label === 'string' ? label.trim() : ''
        if (raw) return raw.slice(0, 80)
        try {
            return new URL(url).hostname.slice(0, 80) || 'Webhook'
        } catch {
            return 'Webhook'
        }
    }
    const validHookInput = (url: unknown, events: unknown): boolean =>
        typeof url === 'string' && /^https?:\/\//.test(url) && Array.isArray(events) && events.length > 0

    api.post('/settings/webhooks', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            id?: string
            label?: string
            url?: string
            events?: string[]
            granularity?: string
            secret?: string | null
            enabled?: boolean
        }
        const url = body.url
        const events = body.events
        if (typeof url !== 'string' || !Array.isArray(events) || events.length === 0 || !validHookInput(url, events)) {
            return c.json({ error: 'invalid_request', hint: '需要 http(s) 地址与至少一种事件' }, 400)
        }
        // label 可省略：此前 web 只传 url/events，服务端强制 label 导致「添加必 400」（D127）。
        const label = hookLabel(body.label, url)
        let id: string
        try {
            id = store.saveHook({
                id: body.id,
                label,
                url,
                events,
                granularity: body.granularity === 'full' ? 'full' : 'meta',
                secret: body.secret ?? undefined,
                enabled: body.enabled,
            }).id
        } catch (err) {
            const mapped = secretKeyErrorBody(err)
            if (mapped) return c.json(mapped, 400)
            throw err
        }
        store.audit('webhook.saved', `保存 Webhook「${label}」（${events.join('/')}）`, clientKeyOf(c))
        trackFeatureUsed(store, 'webhook_config', 'manual')
        return c.json({ ok: true, id }, body.id ? 200 : 201)
    })

    // D127：管理台的启停开关一直在 PATCH，但服务端此前只有 GET/POST/DELETE → 404。
    api.patch('/settings/webhooks/:id', async c => {
        const existing = store.getHook(c.req.param('id'))
        if (!existing) return c.json({ error: 'not_found' }, 404)
        const body = (await c.req.json().catch(() => ({}))) as {
            label?: string
            url?: string
            events?: string[]
            granularity?: string
            secret?: string | null
            enabled?: boolean
        }
        const url = body.url ?? existing.url
        const events = body.events ?? existing.events
        if (!validHookInput(url, events) || !Array.isArray(events)) {
            return c.json({ error: 'invalid_request', hint: '需要 http(s) 地址与至少一种事件' }, 400)
        }
        const label = hookLabel(body.label ?? existing.label, url)
        try {
            store.saveHook({
                id: existing.id,
                label,
                url,
                events,
                granularity: body.granularity === 'full' ? 'full' : existing.granularity,
                // undefined = 保持原 secret；null = 显式清除
                secret: body.secret === undefined ? undefined : body.secret,
                enabled: body.enabled ?? existing.enabled === 1,
            })
        } catch (err) {
            const mapped = secretKeyErrorBody(err)
            if (mapped) return c.json(mapped, 400)
            throw err
        }
        store.audit('webhook.saved', `更新 Webhook「${label}」`, clientKeyOf(c))
        return c.json({ ok: true })
    })

    api.delete('/settings/webhooks/:id', c => {
        const target = store.getHook(c.req.param('id'))
        const ok = store.deleteHook(c.req.param('id'))
        if (ok) store.audit('webhook.removed', `删除 Webhook「${target?.label ?? c.req.param('id')}」`, clientKeyOf(c))
        return ok ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404)
    })

    // 测试：发一条 test 事件（走同一 SSRF/HMAC 链路；目标不可达时 ok=false + 原因，不抛 500）
    api.post('/settings/webhooks/:id/test', async c => {
        const hook = store.getHook(c.req.param('id'))
        if (!hook) return c.json({ error: 'not_found' }, 404)
        const result = await deliverHook(hook.url, keyForUse(hook.secret), {
            event: 'checkup.done',
            ts: new Date().toISOString(),
            data: { test: true, source: 'my-favorites' },
        })
        return c.json(result)
    })
}
