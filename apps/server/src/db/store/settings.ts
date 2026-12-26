import type { OrganizeInventoryRow } from './rows'
import { isPrivacyDomain } from '@mf/shared'
import { newId, now } from '../connection'
import { protectKeyForStorage, keyForUse } from '../../security/secret-box'
import { type ClassificationSignalRow, type ClassificationModelRow, type TaxonomyCandidateRow } from './rows'
import type { Store } from '../store'

export const settingsMethods = {
    // ---------- 偏好记忆 ----------
    getPref(this: Store, key: string): unknown {
        const row = this.db.prepare('SELECT value FROM prefs WHERE key = ?').get(key) as { value: string } | undefined
        return row ? JSON.parse(row.value) : undefined
    },

    setPref(this: Store, key: string, value: unknown): void {
        this.db
            .prepare(
                'INSERT INTO prefs (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
            )
            .run(key, JSON.stringify(value), now())
    },

    // ==================== D129 私有分类学习 ====================
    recordLearningSignal(this: Store, input: {
        bookmarkId: string
        fromFolderId?: string | null
        toFolderId?: string | null
        kind: ClassificationSignalRow['kind']
        weight?: number
        source: ClassificationSignalRow['source']
        modelVersion?: number | null
    }): ClassificationSignalRow | null {
        const bm = this.getBookmark(input.bookmarkId)
        if (!bm || bm.is_private === 1 || bm.archived_into || bm.materialized_at) return null
        if (isPrivacyDomain(bm.url_raw, { patterns: this.privacyPatterns() })) return null
        const kind = input.kind
        const weight =
            input.weight ??
            { move: 1, batch_move: 1, undo: -1, apply: 0.3, reject: -1, rename: 0.5, delete: -1, explicit: 1 }[kind] ??
            0
        if (!weight) return null
        const bucket = new Date()
        bucket.setSeconds(Math.floor(bucket.getSeconds() / 300) * 300, 0)
        const bucketAt = bucket.toISOString()
        const dedupe = this.db
            .prepare(
                `SELECT id FROM classification_signal
       WHERE bookmark_id=? AND IFNULL(to_folder_id,'')=? AND created_at >= ?
       LIMIT 1`,
            )
            .get(input.bookmarkId, input.toFolderId ?? '', new Date(bucket.getTime() - 300_000).toISOString()) as
            { id: string } | undefined
        if (dedupe) return this.getLearningSignal(dedupe.id)
        const id = newId()
        const fromPath = input.fromFolderId ? this.folderPath(input.fromFolderId).join('/') : null
        const toPath = input.toFolderId ? this.folderPath(input.toFolderId).join('/') : null
        this.db
            .prepare(
                `INSERT INTO classification_signal
       (id,bookmark_id,from_folder_id,from_path,to_folder_id,to_path,kind,weight,source,model_version,created_at,reverted_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)`,
            )
            .run(
                id,
                input.bookmarkId,
                input.fromFolderId ?? null,
                fromPath,
                input.toFolderId ?? null,
                toPath,
                kind,
                weight,
                input.source,
                input.modelVersion ?? null,
                now(),
            )
        return this.getLearningSignal(id)
    },

    getLearningSignal(this: Store, id: string): ClassificationSignalRow | null {
        return (
            (this.db.prepare('SELECT * FROM classification_signal WHERE id=?').get(id) as
                ClassificationSignalRow | undefined) ?? null
        )
    },

    listLearningSignals(this: Store, 
        limit = 50,
        offset = 0,
    ): Array<ClassificationSignalRow & { title: string; from_name: string | null; to_name: string | null }> {
        const rows = this.db
            .prepare(
                `SELECT s.*, b.title AS title,
              (SELECT name FROM folders f WHERE f.id=s.from_folder_id) AS from_name,
              (SELECT name FROM folders f WHERE f.id=s.to_folder_id) AS to_name
       FROM classification_signal s LEFT JOIN bookmarks b ON b.id=s.bookmark_id
       ORDER BY s.created_at DESC, s.id DESC LIMIT ? OFFSET ?`,
            )
            .all(limit, offset) as unknown as Array<
            ClassificationSignalRow & { title: string; from_name: string | null; to_name: string | null }
        >
        return rows
    },

    countLearningSignals(this: Store): number {
        const row = this.db.prepare('SELECT COUNT(*) AS n FROM classification_signal').get() as { n: number }
        return row.n
    },

    deleteLearningSignal(this: Store, id: string): boolean {
        return this.db.prepare('DELETE FROM classification_signal WHERE id=?').run(id).changes > 0
    },

    revertLearningSignal(this: Store, bookmarkId: string): void {
        this.db
            .prepare(`UPDATE classification_signal SET reverted_at=? WHERE bookmark_id=? AND reverted_at IS NULL`)
            .run(now(), bookmarkId)
    },

    saveClassificationModel(this: Store, input: {
        featureModel: string
        embeddingDim: number
        topClasses: unknown
        weights: unknown
        metrics: unknown
        sampleCount: number
    }): ClassificationModelRow {
        const versionRow = this.db
            .prepare('SELECT COALESCE(MAX(version),0)+1 AS v FROM classification_model')
            .get() as { v: number }
        this.db
            .prepare(
                `INSERT INTO classification_model
       (version,feature_model,embedding_dim,top_classes,weights,metrics,trained_at,sample_count,active)
       VALUES (?,?,?,?,?,?,?,?,0)`,
            )
            .run(
                versionRow.v,
                input.featureModel,
                input.embeddingDim,
                JSON.stringify(input.topClasses),
                JSON.stringify(input.weights),
                JSON.stringify(input.metrics),
                now(),
                input.sampleCount,
            )
        this.db
            .prepare(
                'DELETE FROM classification_model WHERE version NOT IN (SELECT version FROM classification_model ORDER BY version DESC LIMIT 3)',
            )
            .run()
        return this.getClassificationModel(versionRow.v)!
    },

    getClassificationModel(this: Store, version?: number): ClassificationModelRow | null {
        const row =
            version === undefined
                ? this.db
                      .prepare('SELECT * FROM classification_model WHERE active=1 ORDER BY version DESC LIMIT 1')
                      .get()
                : this.db.prepare('SELECT * FROM classification_model WHERE version=?').get(version)
        return (row as ClassificationModelRow | undefined) ?? null
    },

    listClassificationModels(this: Store, limit = 3): ClassificationModelRow[] {
        return this.db
            .prepare('SELECT * FROM classification_model ORDER BY version DESC LIMIT ?')
            .all(limit) as unknown as ClassificationModelRow[]
    },

    activateClassificationModel(this: Store, version: number): boolean {
        const row = this.getClassificationModel(version)
        if (!row) return false
        this.db.prepare('UPDATE classification_model SET active=0').run()
        this.db.prepare('UPDATE classification_model SET active=1 WHERE version=?').run(version)
        this.setPref('learning_active_model', version)
        return true
    },

    clearLearningData(this: Store): void {
        this.db.exec('DELETE FROM taxonomy_candidate')
        this.db.exec('DELETE FROM classification_signal')
        this.db.exec('DELETE FROM classification_model')
        this.setPref('learning_active_model', null)
    },

    listTaxonomyCandidates(this: Store, status?: 'pending' | 'accepted' | 'dismissed'): TaxonomyCandidateRow[] {
        const sql = status
            ? 'SELECT * FROM taxonomy_candidate WHERE status=? ORDER BY cohesion DESC, count DESC'
            : 'SELECT * FROM taxonomy_candidate ORDER BY created_at DESC'
        return (status
            ? this.db.prepare(sql).all(status)
            : this.db.prepare(sql).all()) as unknown as TaxonomyCandidateRow[]
    },

    saveTaxonomyCandidate(this: Store, input: {
        parentFolderId?: string | null
        label: string
        sampleIds: string[]
        cohesion: number
    }): TaxonomyCandidateRow {
        const id = newId()
        const nowAt = now()
        this.db
            .prepare(
                `INSERT INTO taxonomy_candidate
       (id,parent_folder_id,label,sample_ids,count,cohesion,status,created_at,updated_at)
       VALUES (?,?,?,?,?,?, 'pending',?,?)`,
            )
            .run(
                id,
                input.parentFolderId ?? null,
                input.label,
                JSON.stringify(input.sampleIds),
                input.sampleIds.length,
                input.cohesion,
                nowAt,
                nowAt,
            )
        return this.db.prepare('SELECT * FROM taxonomy_candidate WHERE id=?').get(id) as unknown as TaxonomyCandidateRow
    },

    setTaxonomyCandidateStatus(this: Store, id: string, status: 'accepted' | 'dismissed'): boolean {
        return (
            this.db.prepare('UPDATE taxonomy_candidate SET status=?,updated_at=? WHERE id=?').run(status, now(), id)
                .changes > 0
        )
    },

    /** 记录一次采纳的目录迁移（F3.8 偏好记忆数据源） */
    recordCategoryAdoption(this: Store, category: string): void {
        const current = (this.getPref('category_adoption') as Record<string, number>) ?? {}
        current[category] = (current[category] ?? 0) + 1
        this.setPref('category_adoption', current)
    },

    topCategories(this: Store, limit = 5): string[] {
        const adoption = (this.getPref('category_adoption') as Record<string, number>) ?? {}
        return Object.entries(adoption)
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([k]) => k)
    },

    /** D76：每目录代表书签（置顶优先→新入库；排除用户归档与合并软归档）——整理 prompt 用内容
     *  归纳目录语义，不再只给扁平目录名让模型凭字面猜（「在线工具」吞掉原生远控客户端的教训）。
     *  D92 隐私前置：样本会进入模型输入，私密书签与隐私域名的标题一律不作为代表书签外发。 */
    organizeBookmarkInventory(this: Store) {
        return this.db.prepare(
            `SELECT id, folder_id, title, url_canonical, url_raw, is_private, archived_into,
                materialized_at, materialized_from_folder_id, status, content_revision
             FROM bookmarks ORDER BY folder_id, pinned DESC, added_at DESC, id`,
        ).all() as unknown as OrganizeInventoryRow[]
    },

    folderSampleTitles(this: Store, perFolder = 3, allow?: (url: string, title: string, id: string) => boolean): Map<string, string[]> {
        const rows = this.db
            .prepare(
                `SELECT id, folder_id, title, url_canonical, url_raw FROM (
           SELECT id, folder_id, title, url_canonical, url_raw, ROW_NUMBER() OVER (PARTITION BY folder_id ORDER BY pinned DESC, added_at DESC) AS rn
           FROM bookmarks WHERE archived_into IS NULL AND materialized_at IS NULL AND status <> 'archived' AND title <> '' AND is_private = 0
         ) WHERE rn <= ?`,
            )
            .all(perFolder + 6) as Array<{ id: string; folder_id: string; title: string; url_canonical: string; url_raw: string }>
        const patterns = this.privacyPatterns()
        const out = new Map<string, string[]>()
        for (const r of rows) {
            if (isPrivacyDomain(r.url_canonical, { patterns })) continue
            if (allow && !allow(r.url_raw, r.title, r.id)) continue
            const arr = out.get(r.folder_id) ?? []
            if (arr.length >= perFolder) continue
            arr.push(r.title)
            out.set(r.folder_id, arr)
        }
        return out
    },

    // ---------- BYOK 供应商配置 ----------
    listProviderConfigs(this: Store): Array<Record<string, unknown>> {
        const rows = this.db.prepare('SELECT * FROM provider_config ORDER BY created_at').all() as unknown as Array<
            Record<string, unknown>
        >
        for (const r of rows) {
            r.purpose_models = JSON.parse((r.purpose_models as string) ?? '{}')
            r.api_key = r.api_key ? '********' : null // 不回显明文（A4-2：展示永远脱敏）
            r.has_key = true
        }
        return rows
    },

    saveProviderConfig(this: Store, input: {
        id?: string
        providerId: string
        baseUrl: string
        apiKey?: string | null
        purposeModels?: Record<string, string>
        enabled?: boolean
    }): string {
        const id = input.id ?? newId()
        // A4-2：密钥加密保存（生产无 MF_SECRET_KEY 时拒绝保存明文）
        const protectedKey = protectKeyForStorage(input.apiKey ?? null)
        this.db
            .prepare(
                'INSERT INTO provider_config (id, provider_id, base_url, api_key, purpose_models, enabled, created_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id, base_url=excluded.base_url, api_key=COALESCE(excluded.api_key, api_key), purpose_models=excluded.purpose_models, enabled=excluded.enabled',
            )
            .run(
                id,
                input.providerId,
                input.baseUrl,
                protectedKey,
                JSON.stringify(input.purposeModels ?? {}),
                input.enabled === false ? 0 : 1,
                now(),
            )
        return id
    },

    enabledProviderConfigs(this: Store): Array<{
        id: string
        provider_id: string
        base_url: string
        api_key: string | null
        purpose_models: Record<string, string>
    }> {
        const rows = this.db
            .prepare('SELECT * FROM provider_config WHERE enabled = 1 ORDER BY created_at')
            .all() as unknown as Array<{
            id: string
            provider_id: string
            base_url: string
            api_key: string | null
            purpose_models: string
        }>
        return rows.map(r => ({
            ...r,
            api_key: keyForUse(r.api_key), // A4-2：使用时解密（内存中短暂存在）
            purpose_models: JSON.parse(r.purpose_models),
        }))
    },

    // ---------- 设置 KV ----------
    getSetting(this: Store, key: string): string | null {
        const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
            { value: string } | undefined
        return row?.value ?? null
    },

    setSetting(this: Store, key: string, value: string): void {
        this.db
            .prepare(
                'INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            )
            .run(key, value)
    },

    snapshotUsageBytes(this: Store): number {
        const row = this.db.prepare('SELECT IFNULL(SUM(size),0) as s FROM snapshot').get() as {
            s: number
        }
        return row.s
    },

    // ---------- D33 集成 Hook（出站 Webhook） ----------
    listHooks(this: Store): Array<{
        id: string
        label: string
        url: string
        events: string[]
        granularity: string
        enabled: number
        has_secret: boolean
        created_at: string
    }> {
        const rows = this.db.prepare('SELECT * FROM hook ORDER BY created_at').all() as Array<{
            id: string
            label: string
            url: string
            events: string
            granularity: string
            secret: string | null
            enabled: number
            created_at: string
        }>
        return rows.map(r => ({
            id: r.id,
            label: r.label,
            url: r.url,
            events: JSON.parse(r.events) as string[],
            granularity: r.granularity,
            enabled: r.enabled,
            has_secret: Boolean(r.secret),
            created_at: r.created_at,
        }))
    },

    saveHook(this: Store, input: {
        id?: string
        label: string
        url: string
        events: string[]
        granularity?: string
        secret?: string | null
        enabled?: boolean
    }): { id: string } {
        const id = input.id ?? newId()
        const granularity = input.granularity ?? 'meta'
        const enabled = input.enabled === false ? 0 : 1
        if (input.id) {
            // 更新：secret 为 undefined = 保持原值，null = 清除
            const current = this.db.prepare('SELECT secret FROM hook WHERE id = ?').get(input.id) as
                { secret: string | null } | undefined
            if (!current) throw new Error('hook_not_found')
            // D134：签名密钥与 Provider Key 同一加密层（此前明文落库，DB/备份泄露即凭据泄露）；
            // 存量明文由 keyForUse 兼容读取，下次保存即升级为密文
            const secret = input.secret === undefined ? current.secret : protectKeyForStorage(input.secret)
            this.db
                .prepare('UPDATE hook SET label=?, url=?, events=?, granularity=?, secret=?, enabled=? WHERE id=?')
                .run(input.label, input.url, JSON.stringify(input.events), granularity, secret, enabled, id)
        } else {
            this.db
                .prepare(
                    'INSERT INTO hook (id, label, url, events, secret, granularity, enabled, created_at) VALUES (?,?,?,?,?,?,?,?)',
                )
                .run(
                    id,
                    input.label,
                    input.url,
                    JSON.stringify(input.events),
                    protectKeyForStorage(input.secret ?? null),
                    granularity,
                    enabled,
                    now(),
                )
        }
        return { id }
    },

    deleteHook(this: Store, id: string): boolean {
        const r = this.db.prepare('DELETE FROM hook WHERE id = ?').run(id)
        return r.changes > 0
    },

    getHook(this: Store, id: string):
        | {
              id: string
              label: string
              url: string
              events: string[]
              secret: string | null
              granularity: string
              enabled: number
          }
        | undefined {
        const r = this.db.prepare('SELECT * FROM hook WHERE id = ?').get(id) as
            | {
                  id: string
                  label: string
                  url: string
                  events: string
                  secret: string | null
                  granularity: string
                  enabled: number
              }
            | undefined
        return r ? { ...r, events: JSON.parse(r.events) as string[] } : undefined
    },

    enabledHooksForEvent(this: Store, 
        event: string,
    ): Array<{ id: string; label: string; url: string; secret: string | null; granularity: string }> {
        return this.listHooks()
            .filter(h => h.enabled === 1 && h.events.includes(event))
            .map(h => ({ id: h.id, label: h.label, url: h.url, secret: null, granularity: h.granularity }))
    },

    // ==================== D192 AI 用量 ====================
    recordAiUsage(
        this: Store,
        input: {
            purpose: string
            kind: string
            model: string
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
            priceSource: string | null
            priceBand?: string | null
            usageMissing?: boolean
            /** D213：成本归属（official / byok / local / rule / unknown） */
            costSource?: string | null
            taskKey?: string | null
            processedItems?: number
            outcome?: 'success' | 'timeout' | 'rejected' | 'error' | 'cache_hit' | 'rule' | 'skipped'
            attempt?: number
            durationMs?: number | null
            firstOrganize?: boolean
        },
    ): string {
        const id = newId()
        this.db
            .prepare(
                `INSERT INTO ai_usage_event
        (id,created_at,purpose,kind,model,prompt_tokens,completion_tokens,total_tokens,cost_usd_micros,price_source,usage_missing,price_band,cost_source,task_key,processed_items,outcome,attempt,duration_ms,first_organize)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            )
            .run(
                id,
                now(),
                input.purpose,
                input.kind,
                input.model,
                Math.max(0, Math.trunc(input.promptTokens)),
                Math.max(0, Math.trunc(input.completionTokens)),
                Math.max(0, Math.trunc(input.totalTokens)),
                input.costUsdMicros,
                input.priceSource,
                input.usageMissing ? 1 : 0,
                input.priceBand ?? null,
                input.costSource ?? 'unknown',
                input.taskKey ?? null,
                Math.max(0, Math.trunc(input.processedItems ?? 0)),
                input.outcome ?? 'success',
                Math.max(1, Math.trunc(input.attempt ?? 1)),
                input.durationMs ?? null,
                input.firstOrganize ? 1 : 0,
            )
        return id
    },

    /** range: today | 7d | 30d —— 按本地日历日起算 */
    aiUsageReport(
        this: Store,
        range: 'today' | '7d' | '30d',
    ): {
        summary: {
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
            pricedCalls: number
            unpricedCalls: number
            peakCalls: number
            offpeakCalls: number
        }
        byModel: Array<{
            model: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
            priceSource: string | null
            peakCalls: number
            offpeakCalls: number
        }>
        byDay: Array<{
            day: string
            calls: number
            promptTokens: number
            completionTokens: number
            totalTokens: number
            costUsdMicros: number | null
        }>
    } {
        const since = aiUsageSinceIso(range)
        const rows = this.db
            .prepare(
                `SELECT model, purpose, kind, prompt_tokens, completion_tokens, total_tokens,
                        cost_usd_micros, price_source, price_band, created_at, usage_missing
                 FROM ai_usage_event WHERE created_at >= ? AND kind IN ('chat','embeddings') ORDER BY created_at ASC`,
            )
            .all(since) as Array<{
            model: string
            purpose: string
            kind: string
            prompt_tokens: number
            completion_tokens: number
            total_tokens: number
            cost_usd_micros: number | null
            price_source: string | null
            price_band: string | null
            created_at: string
            usage_missing: number
        }>

        let calls = 0
        let promptTokens = 0
        let completionTokens = 0
        let totalTokens = 0
        let costSum = 0
        let pricedCalls = 0
        let unpricedCalls = 0
        let peakCalls = 0
        let offpeakCalls = 0
        const modelMap = new Map<
            string,
            {
                model: string
                calls: number
                promptTokens: number
                completionTokens: number
                totalTokens: number
                costSum: number
                priced: number
                priceSource: string | null
                peakCalls: number
                offpeakCalls: number
            }
        >()
        const dayMap = new Map<
            string,
            {
                day: string
                calls: number
                promptTokens: number
                completionTokens: number
                totalTokens: number
                costSum: number
                priced: number
            }
        >()

        for (const r of rows) {
            calls++
            promptTokens += r.prompt_tokens
            completionTokens += r.completion_tokens
            totalTokens += r.total_tokens
            const hasCost = r.cost_usd_micros != null
            if (hasCost) {
                costSum += r.cost_usd_micros!
                pricedCalls++
            } else unpricedCalls++
            if (r.price_band === 'peak') peakCalls++
            if (r.price_band === 'offpeak') offpeakCalls++

            const m = modelMap.get(r.model) ?? {
                model: r.model,
                calls: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                costSum: 0,
                priced: 0,
                priceSource: null as string | null,
                peakCalls: 0,
                offpeakCalls: 0,
            }
            m.calls++
            m.promptTokens += r.prompt_tokens
            m.completionTokens += r.completion_tokens
            m.totalTokens += r.total_tokens
            if (hasCost) {
                m.costSum += r.cost_usd_micros!
                m.priced++
            }
            if (r.price_source) m.priceSource = r.price_source
            if (r.price_band === 'peak') m.peakCalls++
            if (r.price_band === 'offpeak') m.offpeakCalls++
            modelMap.set(r.model, m)

            const day = r.created_at.slice(0, 10)
            const d = dayMap.get(day) ?? {
                day,
                calls: 0,
                promptTokens: 0,
                completionTokens: 0,
                totalTokens: 0,
                costSum: 0,
                priced: 0,
            }
            d.calls++
            d.promptTokens += r.prompt_tokens
            d.completionTokens += r.completion_tokens
            d.totalTokens += r.total_tokens
            if (hasCost) {
                d.costSum += r.cost_usd_micros!
                d.priced++
            }
            dayMap.set(day, d)
        }

        return {
            summary: {
                calls,
                promptTokens,
                completionTokens,
                totalTokens,
                costUsdMicros: pricedCalls > 0 ? costSum : calls === 0 ? 0 : null,
                pricedCalls,
                unpricedCalls,
                peakCalls,
                offpeakCalls,
            },
            byModel: [...modelMap.values()]
                .map(m => ({
                    model: m.model,
                    calls: m.calls,
                    promptTokens: m.promptTokens,
                    completionTokens: m.completionTokens,
                    totalTokens: m.totalTokens,
                    costUsdMicros: m.priced > 0 ? m.costSum : null,
                    priceSource: m.priceSource,
                    peakCalls: m.peakCalls,
                    offpeakCalls: m.offpeakCalls,
                }))
                .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls),
            byDay: [...dayMap.values()]
                .map(d => ({
                    day: d.day,
                    calls: d.calls,
                    promptTokens: d.promptTokens,
                    completionTokens: d.completionTokens,
                    totalTokens: d.totalTokens,
                    costUsdMicros: d.priced > 0 ? d.costSum : null,
                }))
                .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0)),
        }
    },
}

function aiUsageSinceIso(range: 'today' | '7d' | '30d'): string {
    const now = new Date()
    if (range === 'today') {
        const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
        return start.toISOString()
    }
    const days = range === '7d' ? 7 : 30
    return new Date(Date.now() - days * 86400_000).toISOString()
}
