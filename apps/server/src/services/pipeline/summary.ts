import { modelFolderSamples } from '../sensitive/sensitive'
/** D137④：Pipeline summary 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { sha256Text } from '../../security/hash'
import { assertLibraryWriteAllowed, isLibraryWriteBlocked } from '../../db/reimport-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import type { Pipeline } from '../pipeline'
import { runWithAiCall, runWithAiTask } from '../ai-usage'

import { MATERIAL_CATEGORY_GUIDANCE, MATERIAL_CATEGORY_CONTEXT_LIMIT, resolveMaterialCategory } from '../materials/category-policy'

function categoryContext(categories: Array<{ category: string }>) {
    const paths = categories.map(row => row.category)
    return { existing: new Set(paths), prompt: JSON.stringify(paths.slice(0, MATERIAL_CATEGORY_CONTEXT_LIMIT)) }
}

function autoCategory(raw: unknown, existing: Set<string>): string[] {
    if (!Array.isArray(raw) || raw.length > 2 || raw.some(s => typeof s !== 'string' || !s.trim() || /[/\\]/.test(s))) return []
    const path = raw.map(s => s.trim().slice(0, 20)).join('/')
    return path ? resolveMaterialCategory(path, existing).split('/') : []
}

export const summaryMethods = {
    async maybeSummarize(this: Pipeline, bookmarkId: string, awaitRun = false): Promise<boolean> {
        const cache = this.store.getCache(bookmarkId)
        const l2 = (cache?.l2_text as string | null) ?? ''
        const llm = this.llmFor('summarize')
        if (!llm || !l2 || l2.length < 40) return false
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm) return false
        // D127：敏感词/私密/隐私域统一走同一条出网闸，摘要不得例外。
        const gateReason = bookmarkGate(this.store)(bm)
        if (gateReason) {
            // 既有契约：私密/隐私域仍记 privacy_call_model_denied；仅敏感词是新拒绝面。
            const failReason =
                gateReason === 'private' || gateReason === 'privacy'
                    ? 'privacy_call_model_denied'
                    : `sensitive_${gateReason}_denied`
            this.store.upsertCache({ bookmarkId, fetchedVia: 'extension_capture', failReason })
            return false
        }
        // A1-3：调用模型前独立判定 call_model（隐私域/私密书签不外发内容）
        if (!this.serverDecide('call_model', bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed) {
            // D63：拒绝也留痕（异步规范③失败可观测；privacy_* 前缀被补扫排除，不会反复重试）
            this.store.upsertCache({
                bookmarkId,
                fetchedVia: 'extension_capture',
                failReason: 'privacy_call_model_denied',
            })
            return false
        }
        // DEV-03：记录提交前的规则修订与实体修订（LLM 等待期间可能变化）
        const rulesRevBefore = this.store.privacyRevision()
        const contentRevBefore = bm.content_revision ?? 1
        const privateBefore = bm.is_private

        const run = async () => {
            try {
                // D65 标签收敛：注入已有标签库（频次 Top40），引导复用而非自由造词——
                // 自由生成会让标签总量随收藏线性爆炸（几百个 count=1 的长尾不可浏览）
                const facets = this.store.materialFacets(false)
                const categories = categoryContext(facets.categories)
                const knownTags = facets.tags.slice(0, 40)
                    .map(t => t.tag)
                const out = await runWithAiTask(
                    this.store,
                    { taskKey: `summary_${bookmarkId}`, purpose: 'summarize', itemKeys: [bookmarkId], firstOrganize: false },
                    () =>
                        runWithAiCall(() =>
                            llm.chatJson<{
                                summary: string
                                tags: string[]
                                keywords: string[]
                                category?: string[]
                            }>([
                    {
                        role: 'system',
                        content:
                            '你是网页摘要助手。根据正文生成：summary（≤80字中文摘要）、tags（2-4 个较通用的标签——优先复用已有标签库中的词（如适用），避免版本号/页面名等一次性词语）、keywords（关键词数组） 和 category。' + MATERIAL_CATEGORY_GUIDANCE + '没有合适分类时使用概括性一级主题。只返回 JSON。',
                    },
                    {
                        role: 'user',
                        content: `标题：${bm.title}\nURL：${bm.url_canonical}\n已有资料分类：${categories.prompt}\n已有标签库（优先复用，如适用）：${knownTags.join('、') || '（暂无）'}\n正文：${l2.slice(0, 4000)}`,
                    },
                ]),
                        ),
                )
                // DEV-03：响应完成后提交前重读策略与状态——过期结果丢弃并给原因码
                const after = this.store.getBookmark(bookmarkId)
                if (
                    !after ||
                    after.is_private !== privateBefore ||
                    (after.content_revision ?? 1) !== contentRevBefore ||
                    this.store.privacyRevision() !== rulesRevBefore ||
                    !this.serverDecide('call_model', after.url_raw, { isPrivateBookmark: after.is_private === 1 })
                        .allowed
                ) {
                    this.store.upsertCache({
                        bookmarkId,
                        fetchedVia: 'extension_capture',
                        failReason: 'stale_policy_discarded',
                    })
                    return false
                }
                this.store.upsertCache({
                    bookmarkId,
                    l1Summary: String(out.summary ?? '').slice(0, 200),
                    l1Tags: Array.isArray(out.tags) ? out.tags.slice(0, 5).map(String) : [],
                    keywords: Array.isArray(out.keywords) ? out.keywords.slice(0, 10).map(String) : [],
                    fetchedVia: 'extension_capture',
                })
                // D65：同一次 LLM 调用顺带产出资料分类路径（零额外成本），写入资料条目
                const mat = this.store.getMaterialByBookmark(bookmarkId)
                if (mat && !this.store.getMaterialCategoryState(mat.id)?.category) {
                    const path = autoCategory(out.category, categories.existing)
                    if (path.length > 0) this.store.setMaterialCategory(mat.id, path)
                }
                // D77：内容证据刚到位 → 复核自动归位去向（fire-and-forget 不阻塞摘要；
                // 非自动归位条目内部即跳过零开销；patrol 定时器兜底，D62/D63）
                void this.reviewPlacement(bookmarkId).catch((err: unknown) =>
                    console.warn('[placement-review] hook failed:', String(err).slice(0, 120)),
                )
                return true
            } catch (error) {
                try {
                    if (isLibraryWriteBlocked(error)) throw error
                    assertLibraryWriteAllowed(this.store.db)
                    if (!this.store.getBookmark(bookmarkId)) return false
                    this.store.upsertCache({
                        bookmarkId,
                        fetchedVia: 'extension_capture',
                        failReason: 'llm_unavailable',
                    })
                } catch (writeError) {
                    if (!isLibraryWriteBlocked(writeError)) throw writeError
                    console.info('[summary] deferred: library reimported or busy')
                }
                return false
            }
        }

        if (this.opts.syncAi || awaitRun) return await run()
        void run()
        return false
    },

    /**
     * D63 L1 摘要兜底补扫：摘要本就 fire-and-forget（async 模式 void run 不阻塞捕获），
     * 进程重启丢在途、LLM 当时不可用都会让摘要永久缺失——常驻补扫涓流找回。
     * 无 LLM 配置时零开销跳过；隐私/失败原因由 maybeSummarize 内部现行策略判定兜底。
     */
    backfillSummaries(this: Pipeline, limit = 5): number {
        if (!this.llmFor('summarize')) return 0 // 无 LLM：零开销（规则引擎形态全靠 manual，无摘要承诺）
        const rows = this.store.bookmarksMissingSummary(limit)
        for (const row of rows) {
            // maybeSummarize 内部 catch 已落 fail_reason；此处 .catch 仅防极端异常冒泡（不静默，留日志）
            void this.maybeSummarize(row.id).catch((err: unknown) => {
                console.warn('[summary-backfill] retry failed:', String(err).slice(0, 120))
            })
        }
        return rows.length
    },

    /**
     * D65 分类回灌：已有 L1 摘要但缺分类的资料条目，涓流补分类（≤limit 条/轮；无 LLM 零开销）。
     * 只用摘要/标签做分类（不送全文，控制 token）；单条失败不阻塞本轮——category 仍缺失会
     * 在下一轮重新进入候选（materialsMissingCategory 口径）。
     */
    async backfillCategories(this: Pipeline, limit = 5): Promise<number> {
        const llm = this.llmFor('summarize')
        if (!llm) return 0
        const candidates = this.store.materialsMissingCategory(limit)
        if (!candidates.length) return 0
        const categories = categoryContext(this.store.materialFacets(false).categories)
        let done = 0
        for (const cand of candidates) {
            const cache = this.store.getCache(cand.bookmark_id)
            const summary = typeof cache?.l1_summary === 'string' ? (cache.l1_summary as string) : ''
            const tags = Array.isArray(cache?.l1_tags) ? (cache!.l1_tags as string[]).join('、') : ''
            if (!summary) continue
            const bm = this.store.getBookmark(cand.bookmark_id)
            if (!bm || bookmarkGate(this.store)(bm) ||
                !this.serverDecide('call_model', bm.url_raw, { isPrivateBookmark: bm.is_private === 1 }).allowed) continue
            try {
                const out = await llm.chatJson<{ category?: string[] }>([
                    {
                        role: 'system',
                        content:
                            '你是资料分类助手。' + MATERIAL_CATEGORY_GUIDANCE + '单篇只复用已有二级分类。只返回 JSON。',
                    },
                    { role: 'user', content: `标题：${bm.title}\n已有资料分类：${categories.prompt}\n摘要：${summary}\n标签：${tags}` },
                ])
                const path = autoCategory(out.category, categories.existing)
                if (path.length > 0) {
                    if (!this.store.getMaterialCategoryState(cand.id)?.category && this.store.setMaterialCategory(cand.id, path)) done += 1
                }
            } catch (err) {
                console.warn('[category-backfill] classify failed:', String(err).slice(0, 120))
            }
        }
        return done
    },

    /** D76/D77：分类 prompt 的目录上下文——完整路径 + 代表书签（每目录 3 条）。
     *  旧实现只给扁平目录名，模型凭字面猜语义（「在线工具」吞掉原生远控客户端）；
     *  按内容证据归纳收录范围，不硬编码分类规则（样本永远比规则新鲜，D65 自组织同源） */
    folderContextForPrompt(this: Pipeline): { context: string; names: string[]; pathOf: (id: string) => string } {
        const folderRows = this.store.listFolders().filter(f => !f.is_system_inbox)
        const samples = modelFolderSamples(this.store, 3)
        const byId = new Map(folderRows.map(f => [f.id, f] as const))
        const pathCache = new Map<string, string>()
        const pathOf = (id: string): string => {
            const hit = pathCache.get(id)
            if (hit !== undefined) return hit
            const f = byId.get(id)
            const p = !f ? '' : f.parent_id && byId.has(f.parent_id) ? `${pathOf(f.parent_id)}/${f.name}` : f.name
            pathCache.set(id, p)
            return p
        }
        const context = folderRows
            .map(
                f =>
                    `${pathOf(f.id)}：${(samples.get(f.id) ?? []).map(t => t.slice(0, 40)).join('、') || '（空目录）'}`,
            )
            .join('\n')
        return { context, names: folderRows.map(f => f.name), pathOf }
    },
}
