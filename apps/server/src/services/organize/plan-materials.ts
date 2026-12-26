import { MATERIAL_ARTICLE_MIN_TEXT, classifyMaterialKind, isSiteHomepageUrl, looksLikeContentPage } from '@mf/shared'
import { rejectFingerprintOf, runWithIsolation } from './llm-isolation'
import { sha256Text } from '../../security/hash'
import { JUDGE_BATCH, CONVERT_CONFIDENCE, MAX_CATEGORIES, MAX_CATEGORIES_LIBRARY, PlanError, type JudgeResult, type JudgeCandidate, type PlanContext, type RawVerdict } from './plan-contract'
import { chunk, cleanCategory, textOf, safeUrl, fail, keep, skip } from './plan-helpers'
import { MATERIAL_CATEGORY_CONTEXT_LIMIT, resolveMaterialCategory } from '../materials/category-policy'
import { judgeSystem } from './plan-prompts'

export async function judgeMaterials(ctx: PlanContext): Promise<void> {
    const { host, store, usable, verdicts, plans, modelTag, isolationBudget, library } = ctx
    // ---------- ④ 内容资料：正文取证 → 内容型判定 → 资料分类 ----------
    // D252：主题模型漏标的文章页仍进入取证。已有结论（拿不准留原处）的条目不重开。
    const contentRows = usable.filter(it => {
        if (plans.has(it.bookmark_id)) return false
        if (verdicts.get(it.bookmark_id)?.use === 'content') return true
        const bm = store.getBookmark(it.bookmark_id)
        if (!bm) return false
        const cache = store.getCache(bm.id)
        if (textOf(cache).length >= MATERIAL_ARTICLE_MIN_TEXT) return true
        if (cache?.page_kind === 'content') return true
        return looksLikeContentPage(bm.title, bm.url_canonical)
    })
    const toJudge: JudgeCandidate[] = []
    let evidenced = 0
    for (const it of contentRows) {
        await host.checkpoint()
        host.note(`正在为内容页确认正文 · ${evidenced} / ${contentRows.length}`)
        evidenced += 1
        const bm = store.getBookmark(it.bookmark_id)!
        const v =
            verdicts.get(it.bookmark_id) ??
            ({
                use: 'site',
                topic: '',
                subtopic: '',
                topicKey: '',
                subKey: null,
                confidence: 0,
                reason: '',
            } satisfies RawVerdict)
        if (!verdicts.has(it.bookmark_id)) verdicts.set(it.bookmark_id, v)
        const cls = classifyMaterialKind(bm.url_canonical)
        if (!cls) {
            v.use = 'site'
            continue
        }
        if (cls.kind === 'article' && isSiteHomepageUrl(bm.url_canonical)) {
            v.use = 'site'
            plans.set(it.bookmark_id, keep(it, 'home_entry'))
            continue
        }
        if (cls.kind === 'video' || cls.kind === 'image') {
            toJudge.push({
                it,
                bm,
                type: cls.kind,
                signals: cls.signals,
                excerpt: '',
                evidence: 'url_rule',
                fingerprint: null,
            })
            continue
        }
        if (!host.privacyAllowed(bm, 'call_model')) {
            plans.set(it.bookmark_id, skip(it, 'privacy_changed'))
            continue
        }
        let text = textOf(store.getCache(bm.id))
        let evidence: 'cache' | 'crawl' = 'cache'
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            if (!host.privacyAllowed(bm, 'server_fetch')) {
                plans.set(it.bookmark_id, skip(it, 'privacy_changed'))
                continue
            }
            const crawled = await host.crawl(bm.id)
            if (!crawled.ok) {
                plans.set(
                    it.bookmark_id,
                    fail(it, `crawl_failed:${crawled.detail ?? crawled.reason ?? 'unknown'}`.slice(0, 120), 1),
                )
                continue
            }
            text = crawled.text ?? textOf(store.getCache(bm.id))
            evidence = 'crawl'
        }
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            // 正文不足：不能确认为资料，按书签参与主题归位
            v.use = 'site'
            continue
        }
        // 判定缓存优先：同一正文（指纹一致）沿用既有结论，不重问模型（防翻转、省成本）。
        // entry → 留书签参与归位；content → 视同已知资料，只让模型补分类（knownMaterial 语义）。
        const fingerprint = sha256Text(text)
        const cachedVerdict = store.getPageVerdict(it.bookmark_id, fingerprint)
        if (cachedVerdict === 'entry') {
            v.use = 'site'
            continue
        }
        toJudge.push({
            it,
            bm,
            type: cls.kind,
            signals: cls.signals,
            excerpt: text.slice(0, 1200),
            evidence: cachedVerdict === 'content' ? 'verdict_cache' : evidence,
            fingerprint,
        })
    }

    const existingCategories = store.materialFacets(false).categories.map(c => c.category)
    const existingSet = new Set(existingCategories)
    const categories = ctx.categories
    const categorySet = new Set<string>()
    let judged = 0
    for (const batch of chunk(toJudge, JUDGE_BATCH)) {
        await host.checkpoint()
        host.note(`正在判定内容资料与资料分类 · ${judged} / ${toJudge.length}`)
        // D123 拒收负缓存 + D43 二分隔离（与主题阶段同一实现）：命中缓存不发、肇因落库
        const rejectFps = batch.map(c => rejectFingerprintOf(c.bm.title, c.bm.url_canonical))
        const rejectedBefore = store.getRejectCache(rejectFps)
        const send = batch.filter((_, i) => !rejectedBefore.has(rejectFps[i]!))
        const decidedByRejection = new Set<string>()
        batch.forEach((c, i) => {
            if (!rejectedBefore.has(rejectFps[i]!)) return
            plans.set(c.it.bookmark_id, keep(c.it, 'content_rejected_by_model'))
            decidedByRejection.add(c.it.bookmark_id)
            judged += 1
        })
        const rawByBookmark = new Map<string, JudgeResult | null>()
        if (send.length > 0) {
            const outcome = await runWithIsolation(
                send,
                async slice => {
                    const out = await host.callJson<{ results?: JudgeResult[] }>([
                        { role: 'system', content: judgeSystem() },
                        {
                            role: 'user',
                            content: JSON.stringify({
                                existingCategories: existingCategories.slice(0, MATERIAL_CATEGORY_CONTEXT_LIMIT),
                                items: slice.map((c, i) => ({
                                    index: i,
                                    title: c.bm.title.slice(0, 200),
                                    url: safeUrl(c.bm.url_canonical),
                                    excerpt: c.excerpt,
                                    knownMaterial: c.evidence === 'url_rule' || c.evidence === 'verdict_cache',
                                })),
                            }),
                        },
                    ])
                    return slice.map((c, i) => ({ c, raw: (out.results ?? []).find(r => r?.index === i) ?? null }))
                },
                isolationBudget,
            ).catch(() => null) // 非审核错误（故障 / 限流 / 返回无效）由下面按批如实记失败
            if (!outcome) {
                for (const c of send) {
                    plans.set(c.it.bookmark_id, fail(c.it, 'model_error', 1))
                    decidedByRejection.add(c.it.bookmark_id)
                    judged += 1
                }
            } else {
                for (const { c, raw } of outcome.ok) rawByBookmark.set(c.it.bookmark_id, raw)
                if (outcome.rejected.length > 0) {
                    store.saveRejectCache(
                        outcome.rejected.map(c => ({
                            fingerprint: rejectFingerprintOf(c.bm.title, c.bm.url_canonical),
                            model: modelTag,
                            reason: 'content_rejected_by_model',
                        })),
                    )
                    for (const c of outcome.rejected) {
                        plans.set(c.it.bookmark_id, keep(c.it, 'content_rejected_by_model'))
                        decidedByRejection.add(c.it.bookmark_id)
                        judged += 1
                    }
                }
                for (const c of outcome.abandoned) {
                    plans.set(c.it.bookmark_id, fail(c.it, 'model_error', 1))
                    decidedByRejection.add(c.it.bookmark_id)
                    judged += 1
                }
            }
        }
        for (const c of batch) {
            if (decidedByRejection.has(c.it.bookmark_id)) continue
            judged += 1
            const raw = rawByBookmark.get(c.it.bookmark_id) ?? null
            const v = verdicts.get(c.it.bookmark_id)!
            if (!raw) {
                plans.set(c.it.bookmark_id, fail(c.it, 'model_output_incomplete', 1))
                continue
            }
            const known = c.evidence === 'url_rule' || c.evidence === 'verdict_cache'
            // 网址形态/既有判定已确认的资料无需内容判定；其余必须由模型明确判为内容型（漏判不视为肯定）
            const material = known ? true : raw.material === true
            if (!known && typeof raw.material !== 'boolean') {
                plans.set(c.it.bookmark_id, fail(c.it, 'invalid_model_output', 1))
                continue
            }
            if (!material) {
                v.use = 'site'
                if (c.fingerprint)
                    store.setPageVerdict(
                        c.it.bookmark_id,
                        c.fingerprint,
                        'entry',
                        Number(raw.confidence ?? 0),
                        'organize',
                        raw.reason,
                    )
                continue
            }
            if (!(Number(raw.confidence) >= CONVERT_CONFIDENCE)) {
                plans.set(c.it.bookmark_id, keep(c.it, 'insufficient_evidence'))
                // 方向保守：模型说「是」但把握不足 → 保留书签，结论落库避免下轮翻转
                if (c.fingerprint)
                    store.setPageVerdict(
                        c.it.bookmark_id,
                        c.fingerprint,
                        'entry',
                        Number(raw.confidence ?? 0),
                        'organize',
                        raw.reason,
                    )
                continue
            }
            const category = cleanCategory(raw.category)
            if (!category) {
                plans.set(c.it.bookmark_id, fail(c.it, 'category_invalid', 1))
                continue
            }
            if (c.fingerprint)
                store.setPageVerdict(
                    c.it.bookmark_id,
                    c.fingerprint,
                    'content',
                    Number(raw.confidence ?? 0),
                    'organize',
                )
            plans.set(c.it.bookmark_id, {
                itemId: c.it.id,
                bookmarkId: c.it.bookmark_id,
                decision: 'convert',
                targetKey: null,
                category,
                materialType: c.type,
                reason: 'content_page',
                retryable: 0,
                kind: 'material',
                evidenceRef: c.evidence,
            })
        }
    }
    const support = new Map<string, number>()
    for (const plan of plans.values()) {
        if (plan.decision === 'convert' && plan.category) {
            support.set(plan.category, (support.get(plan.category) ?? 0) + 1)
        }
    }
    for (const plan of plans.values()) {
        if (plan.decision !== 'convert' || !plan.category) continue
        const path = resolveMaterialCategory(plan.category, existingSet, support.get(plan.category))
        plan.category = path
        if (!categorySet.has(path)) {
            categorySet.add(path)
            categories.push({ path, existedBefore: existingSet.has(path) || existingCategories.some(c => c.startsWith(path + '/')) })
        }
    }
    // D110：上限按范围分级——整库来源是全库，条目数是一个目录的几十倍
    const categoryCap = library ? MAX_CATEGORIES_LIBRARY : MAX_CATEGORIES
    if (categories.length > categoryCap) {
        throw new PlanError(
            'too_many_categories',
            `资料分类方案过细：拟使用 ${categories.length} 个分类路径，超过单次上限 ${categoryCap}，尚未应用任何调整。`,
        )
    }
}
