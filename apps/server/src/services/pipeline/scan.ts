/** D137④：Pipeline scan 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { classifyMaterialKind, isSiteHomepageUrl, MATERIAL_ARTICLE_MIN_TEXT } from '@mf/shared'
import { judgeContentPages, MATERIAL_JUDGE_CONFIDENCE } from '../materials/material-judge'
import { sha256Text } from '../../security/hash'
import { currentUserId, runAsUser } from '../../db/tenancy'
import type { MaterialConversionCandidate } from '../../db/store'
import type { Pipeline } from '../pipeline'
import { pipelineQueues } from './queues'
import { recordAiCacheHit, runWithAiCall, runWithAiTask } from '../ai-usage'

export const scanMethods = {
    enqueueInboxScan(this: Pipeline, jobs: Array<{ id: string; kind?: 'materialize' | 'crawl' }>): void {
        const uid = currentUserId()
        for (const { id } of jobs) {
            const cand = this.store.getMaterialCandidate(id)
            if (
                !cand ||
                !['pending', 'retry', 'ready'].includes(cand.state) ||
                (cand.next_attempt_at && cand.next_attempt_at > new Date().toISOString())
            )
                continue
            const key = `${uid}:${id}:${cand.entry_id}`
            if (pipelineQueues.scanEnqueued.has(key)) continue
            pipelineQueues.scanEnqueued.add(key)
            pipelineQueues.scanQueue = pipelineQueues.scanQueue
                .then(() =>
                    runAsUser(uid, async () => {
                        try {
                            await this.scanOne(cand)
                        } catch (err) {
                            const fresh = this.store.getMaterialCandidate(id)
                            if (
                                fresh?.entry_id === cand.entry_id &&
                                ['pending', 'retry', 'ready'].includes(fresh.state)
                            ) {
                                this.setCandidateState(cand, 'retry', `scan_failed:${String(err).slice(0, 160)}`)
                            }
                            console.warn('[inbox-scan] failed:', String(err).slice(0, 160))
                        }
                    }),
                )
                .finally(() => pipelineQueues.scanEnqueued.delete(key))
                .catch(err => {
                    // 最外层防止单个租户库异常毒化全局 Promise 链，其持久候选仍留待补扫。
                    console.error('[inbox-scan] queue failed:', String(err).slice(0, 160))
                })
        }
    },

    /** 启动/定时补扫仅消费已登记的新入口，不遍历历史书签/资料，ready 也可跨重启提交。 */
    resumeMaterialCandidates(this: Pipeline, limit = 10): number {
        const candidates = this.store.pendingMaterialCandidates(limit)
        this.enqueueInboxScan(candidates.map(c => ({ id: c.bookmark_id })))
        return candidates.length
    },

    /** 必须有同一入口、同一URL/revision/策略下的成功证据。active material 本身不是证据。 */
    commitMaterialConversions(this: Pipeline, ids: string[]): number {
        const db = this.store.db
        db.exec('SAVEPOINT mf_material_convert')
        try {
            const actions: unknown[] = []
            const converted: string[] = []
            for (const id of new Set(ids)) {
                const r = this.store.convertToMaterial(id)
                if (!r) continue
                const after = this.store.getBookmark(id)!
                converted.push(id)
                // D101：keep 策略下书签未隐藏——无软移出动作，不写 material_convert 版本（无可逆动作）
                if (!r.anchored) continue
                actions.push({
                    type: 'convertToMaterial',
                    bookmarkId: id,
                    fromFolderId: r.folderId,
                    revisionAfter: after.content_revision,
                    materializedGeneration: after.materialized_generation,
                })
            }
            if (actions.length > 0) {
                const versionId = this.store.saveVersion(null, actions, { label: 'material_convert' })
                for (const id of converted) this.store.setMaterialVersion(id, versionId)
            }
            db.exec('RELEASE mf_material_convert')
            return converted.length
        } catch (err) {
            db.exec('ROLLBACK TO mf_material_convert')
            db.exec('RELEASE mf_material_convert')
            throw err
        }
    },

    /** 测试等待全局串行任务排空，不访问任何真实实例。 */
    scanIdle(this: Pipeline): Promise<void> {
        return pipelineQueues.scanQueue
    },

    /** 旧入口的异步结果不能取消新入口；系统归位/捕获重绑修订时，过期任务改为下轮重试。 */
    setCandidateState(this: Pipeline, 
        cand: MaterialConversionCandidate,
        state: string,
        reason: string | null = null,
        kind?: string,
    ): void {
        const fresh = this.store.getMaterialCandidate(cand.bookmark_id)
        if (
            !fresh ||
            fresh.entry_id !== cand.entry_id ||
            fresh.state === 'cancelled' ||
            (fresh.state === 'done' && state !== 'done')
        )
            return
        if (
            state === 'cancelled' &&
            fresh.content_revision !== cand.content_revision &&
            this.store.materialCandidateMatches(fresh)
        ) {
            state = 'retry'
            reason = 'stale_task_rebased'
        }
        this.store.setMaterialCandidateState(cand.bookmark_id, state, reason, kind)
    },

    async scanOne(this: Pipeline, enqueued: MaterialConversionCandidate): Promise<void> {
        const id = enqueued.bookmark_id
        let cand = this.store.getMaterialCandidate(id)
        if (!cand || cand.entry_id !== enqueued.entry_id || !['pending', 'retry', 'ready'].includes(cand.state)) return
        if (!this.store.materialCandidateMatches(cand)) {
            this.setCandidateState(cand, 'cancelled', 'stale_url_revision_or_policy')
            return
        }
        if (cand.state === 'ready') {
            if (this.commitMaterialConversions([id]) === 0)
                this.setCandidateState(cand, 'cancelled', 'evidence_no_longer_valid')
            return
        }
        const bm = this.store.getBookmark(id)!
        const cls = classifyMaterialKind(bm.url_canonical)
        if (!cls) {
            this.setCandidateState(cand, 'done', 'invalid_url')
            return
        }
        const existing = this.store.getMaterialByBookmark(id)
        if (existing && !this.store.getActiveMaterialByBookmark(id)) {
            this.setCandidateState(cand, 'cancelled', 'material_dismissed')
            return
        }
        let text = cand.authorized_text ?? ''
        if (cls.kind === 'article' && isSiteHomepageUrl(bm.url_canonical)) {
            this.setCandidateState(cand, 'done', 'home_entry')
            return
        }
        if (cls.kind === 'article') {
            // 判定缓存优先：同一正文（指纹一致）直接复用既有结论，不重问模型（防翻转、省成本）；
            // cachedVerdict === "entry" → 留书签；"content" → 沿用既有判定直接落到下方物化+转换
            const cachedVerdict =
                text.length >= MATERIAL_ARTICLE_MIN_TEXT ? this.store.getPageVerdict(id, sha256Text(text)) : null
            if (cachedVerdict === 'entry') {
                recordAiCacheHit(this.store, {
                    purpose: 'judge',
                    taskKey: `material_${id}`,
                    itemKeys: [id],
                    firstOrganize: false,
                })
                this.setCandidateState(cand, 'done', 'not_content_page')
                return
            }
            if (cachedVerdict === 'content') {
                recordAiCacheHit(this.store, {
                    purpose: 'judge',
                    taskKey: `material_${id}`,
                    itemKeys: [id],
                    firstOrganize: false,
                })
            }
            if (cachedVerdict !== 'content') {
                const llm = this.llmFor('summarize')
                if (!llm) {
                    this.setCandidateState(cand, 'retry', 'llm_unavailable_for_content_judgment')
                    return // 自动移出绝不使用字数规则兜底：模型不可用 = 不判定，不是「字多就算内容页」
                }
                if (!this.serverDecide('call_model', bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed) {
                    this.setCandidateState(cand, 'cancelled', 'privacy_call_model_denied')
                    return
                }
                if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
                    const crawled = await this.crawlOne(id, {
                        skipMaterialize: true,
                        skipSummary: true,
                        expected: cand,
                    })
                    if (!crawled.ok) {
                        if (this.store.materialCandidateMatches(cand)) {
                            this.setCandidateState(cand, 'retry', crawled.detail ?? crawled.reason ?? 'crawl_failed')
                        } else this.setCandidateState(cand, 'cancelled', 'stale_url_revision_or_policy')
                        return
                    }
                    text = crawled.text ?? ''
                    // D143 A1：服务端抓取可能顺带回填占位标题并重绑候选修订——
                    // 重新读取候选，避免内存里的旧修订把合法候选误判为 stale。
                    const fresh = this.store.getMaterialCandidate(id)
                    if (!fresh) {
                        this.setCandidateState(cand, 'cancelled', 'stale_url_revision_or_policy')
                        return
                    }
                    cand = fresh
                }
                if (!this.store.materialCandidateMatches(cand)) {
                    this.setCandidateState(cand, 'cancelled', 'stale_url_revision_or_policy')
                    return
                }
                if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
                    this.setCandidateState(cand, 'done', 'content_too_thin')
                    return
                }
                const fingerprint = sha256Text(text)
                // D100：判定走 material-judge 内核（无结论 = 未判定 → retry，不落缓存下轮重问）
                const [verdict] = await runWithAiTask(
                    this.store,
                    { taskKey: `material_${id}`, purpose: 'judge', itemKeys: [id], firstOrganize: false },
                    () =>
                        runWithAiCall(() =>
                            judgeContentPages(llm, [{ id, title: bm.title, url: bm.url_canonical, text }]),
                        ),
                )
                if (!this.store.materialCandidateMatches(cand)) {
                    this.setCandidateState(cand, 'cancelled', 'stale_url_revision_or_policy')
                    return
                }
                if (!verdict) {
                    this.setCandidateState(cand, 'retry', 'invalid_content_verdict')
                    return
                }
                if (!verdict.material) {
                    this.store.setPageVerdict(id, fingerprint, 'entry', verdict.confidence, 'candidate', verdict.reason)
                    this.setCandidateState(cand, 'done', 'not_content_page')
                    return
                }
                if (!(verdict.confidence >= MATERIAL_JUDGE_CONFIDENCE)) {
                    // 方向保守：模型说「是」但把握不足 → 保留书签（不转），结论同样落库避免下轮翻转
                    this.store.setPageVerdict(id, fingerprint, 'entry', verdict.confidence, 'candidate')
                    this.setCandidateState(cand, 'done', 'low_confidence_kept_bookmark')
                    return
                }
                this.store.setPageVerdict(id, fingerprint, 'content', verdict.confidence, 'candidate', verdict.reason)
            }
        }
        // 短事务内再次校验并同时写资料+证据+隐藏+版本；任何失败无半转换。
        const db = this.store.db
        db.exec('SAVEPOINT mf_material_evidence')
        try {
            if (!this.store.materialCandidateMatches(cand)) {
                db.exec('RELEASE mf_material_evidence')
                return
            }
            if (this.store.getMaterialByBookmark(id) && !this.store.getActiveMaterialByBookmark(id)) {
                this.setCandidateState(cand, 'cancelled', 'material_dismissed')
                db.exec('RELEASE mf_material_evidence')
                return
            }
            this.store.upsertMaterial({
                bookmarkId: id,
                type: cls.kind,
                signals: cls.signals,
                meta: text ? { textLen: text.length } : {},
            })
            this.setCandidateState(cand, 'ready', null, cls.kind)
            this.commitMaterialConversions([id])
            db.exec('RELEASE mf_material_evidence')
        } catch (err) {
            db.exec('ROLLBACK TO mf_material_evidence')
            db.exec('RELEASE mf_material_evidence')
            throw err
        }
        // 装饰/摘要迟到不影响转换；仍在同一个全局串行任务中限流，失败留 cache/candidate 痕迹。
        if (cls.kind === 'image') {
            try {
                await this.fetchCover(id, bm.url_raw)
                if (!this.store.getMaterial(this.store.getActiveMaterialByBookmark(id)!.id)?.has_cover) {
                    this.setCandidateState(cand, 'done', 'cover_unavailable')
                }
            } catch (err) {
                this.setCandidateState(cand, 'done', `cover_failed:${String(err).slice(0, 120)}`)
            }
        }
        await this.maybeSummarize(id, true)
    },
}
