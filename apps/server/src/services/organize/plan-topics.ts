import { supportsPurpose } from '../pipeline/purpose-match'
import { canonicalizeUrl, classifyByRules, AUTO_MOVE_CONFIDENCE } from '@mf/shared'
import { readPurpose } from '../pipeline/purpose'
import { rejectFingerprintOf, runWithIsolation } from './llm-isolation'
import { classifyByPrototypes, isExcludedPrototype, type PrototypeEntry } from '../embedding/proto-classify'
import { type BookmarkRow, type OrganizeTaskItemRow } from '../../db/store'
import { PLAN_BATCH, MIN_NEW_FOLDER_ITEMS_FRESH, topicFingerprintOf, MAX_TOPIC_SAMPLE, type FolderNode, type RawVerdict, type TopicResult, type SubAgg, type TopicAgg, type TaxonomyMeta, type PlanContext } from './plan-contract'
import { chunk, cleanTopic, canonicalTopicName, safeUrl, fail, keep } from './plan-helpers'
import { topicSystem, consolidateSystem } from './plan-prompts'
import { runTaxonomy } from './plan-taxonomy'

import { sha256Text } from '../../security/hash'

export async function discoverTopics(ctx: PlanContext): Promise<void> {
    const { host, store, usable, plans, verdicts, scopeName, userRules, modelTag, isolationBudget } = ctx
    // ---------- ① 主题发现：首轮不给旧目录名，跨批用已归纳主题名保持一致 ----------
    const rulesHash = sha256Text(JSON.stringify(userRules))
    const known: string[] = []
    let analyzed = 0
    // D97 原型候选缩圈（一次性装配；无嵌入条目自然跳过，不阻塞主链路）
    const publicFolders = new Set(ctx.vision.folders.map(f => f.id))
    let protoEntries: PrototypeEntry[] | null = null
    const protoHintsFor = (bookmarkId: string): string[] => {
        if (protoEntries === null) {
            protoEntries = store.getFolderPrototypes().filter(p => publicFolders.has(p.folderId) && !isExcludedPrototype(p.name))
        }
        const emb = store.getBookmarkEmbedding(bookmarkId)
        if (!emb) return []
        const verdict = classifyByPrototypes(emb.vec, protoEntries, { minMembers: 5, topN: 3 })
        return verdict.top.map(t => t.path)
    }

    const pendingSaves: Array<{
        fingerprint: string
        use: string
        topic: string
        subtopic: string
        confidence: number
        model: string
    }> = []
    for (const batch of chunk(usable, PLAN_BATCH)) {
        await host.checkpoint()
        host.note(`正在归纳内容主题 · ${analyzed} / ${usable.length}`)
        // 明示的页面用途优先于旧主题缓存。后续仍按同一套成组门槛和目录映射规划。
        const rows = batch.flatMap(it => {
            const bm = store.getBookmark(it.bookmark_id)!
            const parsed = canonicalizeUrl(bm.url_canonical)
            const rule = parsed && classifyByRules(parsed.registrableDomain, bm.title)
            if (!rule || rule.source !== 'keyword' || rule.confidence < AUTO_MOVE_CONFIDENCE) return [{ it, bm }]
            const topic = rule.category
            verdicts.set(bm.id, {
                use: 'site', topic, subtopic: '', topicKey: `t:${topic}`, subKey: null,
                confidence: rule.confidence, reason: '标题明确标注站点用途',
            })
            analyzed += 1
            return []
        })
        if (!rows.length) continue
        // D121 主题结论缓存：同指纹（缓存版本+标题+URL+模型+规则）直接复用——重跑/继续/重新生成不再对已判条目重复计费
        const fps = rows.map(({ bm }) =>
            topicFingerprintOf(
                bm.title,
                bm.url_canonical,
                modelTag,
                rulesHash,
                ctx.preferExistingDirs ? 'prefer_existing' : 'fresh',
                ctx.treeFingerprint,
            ),
        )
        const cached = store.getTopicVerdictCache(fps, modelTag)
        const missRows: Array<{ it: OrganizeTaskItemRow; bm: BookmarkRow; fp: string }> = []
        rows.forEach(({ it, bm }, i) => {
            if (!cached.has(fps[i]!)) missRows.push({ it, bm, fp: fps[i]! })
        })
        // D123 拒收负缓存：上次已定位为肇因的内容不再发送（跳过不付费），按「模型拒收」语义保留原位
        const rejectFps = missRows.map(({ bm }) => rejectFingerprintOf(bm.title, bm.url_canonical))
        const rejectedBefore = store.getRejectCache(rejectFps)
        const sendRows = missRows.filter((_, i) => !rejectedBefore.has(rejectFps[i]!))
        missRows.forEach(({ it }, i) => {
            if (!rejectedBefore.has(rejectFps[i]!)) return
            plans.set(it.bookmark_id, keep(it, 'content_rejected_by_model'))
            analyzed += 1
        })
        const rawByBookmark = new Map<string, TopicResult | null>()
        if (sendRows.length > 0) {
            // D43/D123 二分隔离：整批拒收 → 对半定位肇因；肇因落负缓存，下一次不再付费
            const outcome = await runWithIsolation(
                sendRows,
                async slice => {
                    const out = await host.callJson<{ results?: TopicResult[] }>([
                        { role: 'system', content: topicSystem(scopeName, known.slice(0, 40), userRules) },
                        {
                            role: 'user',
                            content: JSON.stringify(
                                slice.map(({ bm }, i) => {
                                    const cache = store.getCache(bm.id)
                                    const u = safeUrl(bm.url_canonical)
                                    const slash = u.indexOf('/')
                                    return {
                                        index: i,
                                        title: bm.title.slice(0, 200),
                                        url: u,
                                        // D128：标题无信息量时（Untitled/Home）给模型域名与路径作为补充证据
                                        site: slash >= 0 ? u.slice(0, slash) : u,
                                        urlPath: (slash >= 0 ? u.slice(slash) : '').slice(0, 120),
                                        description: (bm.description ?? '').slice(0, 200),
                                        summary:
                                            typeof cache?.l1_summary === 'string' ? cache.l1_summary.slice(0, 200) : '',
                                        ...(protoHintsFor(bm.id).length > 0
                                            ? { protoCandidates: protoHintsFor(bm.id) }
                                            : {}),
                                    }
                                }),
                            ),
                        },
                    ])
                    return slice.map(({ bm }, i) => {
                        const raw = (out.results ?? []).find(r => r?.index === i) ?? null
                        if (raw?.evidence !== undefined) {
                            const summary = store.getCache(bm.id)?.l1_summary
                            const proof = readPurpose({ ...raw, label: raw.topic }, [
                                bm.title.slice(0, 200), bm.description?.slice(0, 200),
                                typeof summary === 'string' ? summary.slice(0, 200) : '',
                            ])
                            if (!proof) return { bm, raw: { use: 'unsure' } as TopicResult }
                        }
                        return { bm, raw }
                    })
                },
                isolationBudget,
            ).catch(() => null) // 非审核错误（故障 / 限流 / 返回无效）由下面按批如实记失败
            if (!outcome) {
                for (const { it } of sendRows) plans.set(it.bookmark_id, fail(it, 'model_error', 1))
                analyzed += sendRows.length
            } else {
                for (const { bm, raw } of outcome.ok) rawByBookmark.set(bm.id, raw)
                if (outcome.rejected.length > 0) {
                    store.saveRejectCache(
                        outcome.rejected.map(({ bm }) => ({
                            fingerprint: rejectFingerprintOf(bm.title, bm.url_canonical),
                            model: modelTag,
                            reason: 'content_rejected_by_model',
                        })),
                    )
                    for (const { it } of outcome.rejected) {
                        plans.set(it.bookmark_id, keep(it, 'content_rejected_by_model'))
                        analyzed += 1
                    }
                }
                // 隔离预算耗尽：如实记为失败（可重试），不把「没拿到结果」当作「无需调整」
                for (const { it } of outcome.abandoned) {
                    plans.set(it.bookmark_id, fail(it, 'model_error', 1))
                    analyzed += 1
                }
            }
        }
        // D121：未命中条目的模型结论落缓存（下次免费）
        for (const [i, { bm, fp }] of missRows.entries()) {
            if (rejectedBefore.has(rejectFps[i]!)) continue
            const raw = rawByBookmark.get(bm.id)
            const topic = canonicalTopicName(raw?.topic)
            const use = raw?.use === 'site' || raw?.use === 'content' ? raw.use : ''
            if (raw && use && topic) {
                pendingSaves.push({
                    fingerprint: fp,
                    use,
                    topic,
                    subtopic: canonicalTopicName(raw.subtopic),
                    confidence: Number(raw.confidence) || 0,
                    model: modelTag,
                })
            }
        }
        if (pendingSaves.length > 0) store.saveTopicVerdictCache(pendingSaves.splice(0))
        for (const [i, { it, bm }] of rows.entries()) {
            const hit = cached.get(fps[i]!)
            const raw = (
                hit
                    ? {
                          index: i,
                          use: hit.use,
                          topic: hit.topic,
                          subtopic: hit.subtopic,
                          confidence: hit.confidence,
                          reason: 'cache',
                      }
                    : rawByBookmark.get(bm.id)
            ) as TopicResult | null | undefined
            const topic = canonicalTopicName(raw?.topic)
            const use = raw?.use === 'site' || raw?.use === 'content' ? raw.use : 'unsure'
            if (!raw || use === 'unsure' || !topic) {
                // 已被负缓存 / 隔离 / 放弃路径写入结论的条目不覆盖（保留其「模型拒收」语义）
                if (!plans.has(it.bookmark_id)) {
                    plans.set(it.bookmark_id, keep(it, raw ? 'insufficient_evidence' : 'model_output_incomplete'))
                    analyzed += 1
                }
                continue
            }
            const subtopic = canonicalTopicName(raw.subtopic)
            verdicts.set(it.bookmark_id, {
                use,
                topic,
                subtopic: subtopic && subtopic !== topic ? subtopic : '',
                topicKey: `t:${topic}`,
                subKey: null,
                confidence: Number(raw.confidence),
                reason: String(raw.reason ?? '').slice(0, 60),
            })
            if (!known.includes(topic) && known.length < 40) known.push(topic)
            analyzed += 1
        }
    }
}

export async function consolidateTopics(ctx: PlanContext): Promise<void> {
    const { host, store, verdicts } = ctx
    // ---------- ② 合并同义主题 → 规范分类树 ----------
    const buildTree = (pick: (v: RawVerdict) => { topic: string; sub: string }): Map<string, TopicAgg> => {
        const tree = new Map<string, TopicAgg>()
        for (const [bookmarkId, v] of verdicts) {
            if (v.use === 'unsure') continue
            const { topic, sub } = pick(v)
            if (!topic) continue
            const title = store.getBookmark(bookmarkId)?.title ?? ''
            const agg = tree.get(topic) ?? { count: 0, samples: [], subs: new Map<string, SubAgg>() }
            agg.count += 1
            if (agg.samples.length < MAX_TOPIC_SAMPLE && title) agg.samples.push(title.slice(0, 40))
            tree.set(topic, agg)
            if (sub) {
                const s = agg.subs.get(sub) ?? { count: 0, samples: [] }
                s.count += 1
                if (s.samples.length < MAX_TOPIC_SAMPLE && title) s.samples.push(title.slice(0, 40))
                agg.subs.set(sub, s)
            }
        }
        return tree
    }
    let tree = buildTree(v => ({ topic: v.topic, sub: v.subtopic }))
    if (tree.size > 1) {
        await host.checkpoint()
        host.note('正在合并同义主题')
        try {
            const out = await host.callJson<{
                topics?: Array<{
                    name?: string
                    canonical?: string
                    subtopics?: Array<{ name?: string; canonical?: string }>
                }>
            }>([
                { role: 'system', content: consolidateSystem() },
                {
                    role: 'user',
                    content: JSON.stringify(
                        [...tree].map(([name, agg]) => ({
                            name,
                            count: agg.count,
                            subtopics: [...agg.subs].map(([sname, s]) => ({ name: sname, count: s.count })),
                        })),
                    ),
                },
            ])
            const topicMap = new Map<string, string>() // 原主题名 → 规范名
            const subMap = new Map<string, string>() // 原主题/原子主题 → 规范子主题
            for (const t of out?.topics ?? []) {
                const canonical = cleanTopic(t?.canonical)
                if (!t?.name || !canonical || !supportsPurpose({ label: t.name }, canonical)) continue
                topicMap.set(t.name, canonical)
                for (const s of t.subtopics ?? []) {
                    const subCanonical = cleanTopic(s?.canonical)
                    if (s?.name && subCanonical && subCanonical !== canonical && supportsPurpose({ label: s.name }, subCanonical))
                        subMap.set(`${t.name}/${s.name}`, subCanonical)
                }
            }
            for (const v of verdicts.values()) {
                if (v.use === 'unsure') continue
                // 先取原主题名作键（下面才改写 v.topic），未被合并覆盖的子主题保持原名
                const rawTopic = v.topic
                const rawSub = v.subtopic
                v.topic = topicMap.get(rawTopic) ?? rawTopic
                const mappedSub = rawSub ? subMap.get(`${rawTopic}/${rawSub}`) : undefined
                const sub = mappedSub ?? rawSub
                v.subtopic = sub && sub !== v.topic ? sub : ''
            }
            tree = buildTree(v => ({ topic: v.topic, sub: v.subtopic }))
        } catch {
            // 合并失败不致命：沿用各批原始主题名（仍是合法名称），不中断整理
        }
    }
    ctx.tree = tree
}

export async function orchestrateTaxonomy(ctx: PlanContext): Promise<void> {
    const { host, preferExistingDirs, scopeName, categoryCount, fixedTaxonomy, verdicts } = ctx
    let tree = ctx.tree
    // ---------- ②.5 顶层大类编排（D125）：把主题归入少而稳定的大类，主题降为子目录 ----------
    // 只改 tree 的顶层键与 verdicts 的落点键——FolderNode/apply/撤销/预览树零结构改动（复用现有两级树）。
    let taxonomyMeta: TaxonomyMeta | null = null
    if (!preferExistingDirs && tree.size > 0) {
        await host.checkpoint()
        host.note('正在设计顶层大类')
        const result = await runTaxonomy(host, tree, scopeName, categoryCount, fixedTaxonomy)
        if (result) {
            tree = result.applied.tree
            taxonomyMeta = result.meta
            for (const v of verdicts.values()) {
                if (v.use === 'unsure') continue
                const merged = result.applied.resolve(v.topic)
                const cat = result.applied.categoryOf.get(merged) ?? merged
                v.topic = cat === '未归类' ? merged : cat
                // 不足 MIN_NEW_FOLDER_ITEMS_FRESH 的主题不建子目录：条目直接落大类
                v.subtopic = result.applied.leafTopics.has(merged) && merged !== cat ? merged : ''
            }
        }
        // result = null：大类输出不可用 → 回退原始主题（与合并失败同口径），任务继续
    }
    for (const v of verdicts.values()) {
        v.topicKey = `t:${v.topic}`
        v.subKey = v.subtopic ? `s:${v.topic}/${v.subtopic}` : null
    }
    ctx.tree = tree
    ctx.taxonomyMeta = taxonomyMeta
}
