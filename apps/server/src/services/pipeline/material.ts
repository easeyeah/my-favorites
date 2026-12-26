/** D137④：Pipeline material 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { checkPrivacy, classifyMaterialKind, isSiteHomepageUrl, MATERIAL_ARTICLE_MIN_TEXT } from '@mf/shared'
import { sha256Text } from '../../security/hash'
import { fetchMaterialCover, saveCoverFile } from '../materials/materials'
import { judgeContentPages, MATERIAL_JUDGE_CONFIDENCE } from '../materials/material-judge'
import { crawlBudget, guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { currentUserId, runAsUser } from '../../db/tenancy'
import { assertLibraryWriteAllowed, isLibraryWriteBlocked } from '../../db/reimport-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import type { MaterialScanItem, MaterialScanResult, Pipeline } from '../pipeline'
import { recordAiCacheHit, runWithAiCall, runWithAiTask } from '../ai-usage'

export const materialMethods = {
    async materialize(this: Pipeline, bookmarkId: string, ogImage?: string, opts: { awaitCover?: boolean } = {}): Promise<void> {
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm || bm.archived_into) return
        if (bm.is_private === 1 || this.privacyCheck(bm.url_raw)) return
        const cls = classifyMaterialKind(bm.url_canonical)
        if (!cls) return
        if (cls.kind === 'article') return // 直通车已拆：article 入库必须先过 AI 内容判定
        const meta: Record<string, unknown> = {}
        const cache = this.store.getCache(bookmarkId)
        const l2 = typeof cache?.l2_text === 'string' ? (cache.l2_text as string) : ''
        if (l2) meta.textLen = l2.length
        this.store.upsertMaterial({ bookmarkId, type: cls.kind, signals: cls.signals, meta })
        // 封面线索：图片条目 = URL 本体；视频/文章 = og:image（扩展捕获上行）
        const coverSource = cls.kind === 'image' ? bm.url_raw : ogImage
        if (coverSource) {
            // D89 目录扫描：串行链路内 await 封面，避免一批图片同时起 N 个出站请求（D60 并发闸口径）
            if (opts.awaitCover) await this.fetchCover(bookmarkId, coverSource)
            else void this.fetchCover(bookmarkId, coverSource).catch(error => {
                // 装饰性异步写入可能被重导/旧代际拒绝，不能变成未处理的 Promise 拒绝。
                if (isLibraryWriteBlocked(error)) console.info('[cover] deferred: library reimported or busy')
                else console.warn('[cover] fetch/write failed:', String(error).slice(0, 160))
            })
        }
        // D101：视频/图片形态级转资料同样按全局策略处理书签（候选在途时由候选提交路径统一隐藏）
        this.hideBookmarkAfterMaterialize(bookmarkId)
    },

    /**
     * D101：转资料后按全局策略处理书签——remove（默认）隐藏入锚点（软移出，浏览器节点同步移除）；
     * keep 保留在原目录（双份并存）。有在途候选的条目由候选提交路径（convertToMaterial）统一隐藏，
     * 避免双写竞争；判定缓存与资料本体不受策略影响。
     */
    hideBookmarkAfterMaterialize(this: Pipeline, bookmarkId: string): void {
        if (this.store.getMaterialBookmarkPolicy() !== 'remove') return
        const cand = this.store.getMaterialCandidate(bookmarkId)
        if (cand && ['pending', 'retry', 'ready'].includes(cand.state)) return
        this.store.anchorConvertedBookmark(bookmarkId)
    },

    /**
     * D100 显式即入库：用户显式「转资料」→ 跳过内容判定直接物化（meta.user_forced），
     * 不写 page_kind 判定缓存（用户意图 ≠ 模型结论，防缓存污染）。可撤销 = 资料页「移出」。
     * 正文来源：已有捕获正文 → 不足则 crawlOne 补抓（隐私前置照旧）→ 仍不足如实失败，
     * 绝不凭空造资料。视频/图片走 materialize（本就无条件形态入库）；幂等：已有 active 资料返回 already。
     */
    async convertExplicit(this: Pipeline, 
        bookmarkId: string,
    ): Promise<
        | { status: 'created' | 'already'; type: string; bookmark: 'removed' | 'kept' }
        | { status: 'failed'; reason: string }
    > {
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm) return { status: 'failed', reason: 'not_found' }
        if (bm.is_private === 1 || this.privacyCheck(bm.url_raw)) return { status: 'failed', reason: 'privacy_domain' }
        if (bm.archived_into) return { status: 'failed', reason: 'bookmark_archived' }
        const existing = this.store.getActiveMaterialByBookmark(bookmarkId)
        if (existing) {
            return {
                status: 'already',
                type: String(this.store.getMaterial(existing.id)?.type ?? 'article'),
                bookmark: bm.materialized_at ? 'removed' : 'kept',
            }
        }
        // 曾被用户显式移出（dismissed）→ 不复活，去资料页「恢复」（D61 语义）
        if (this.store.getMaterialByBookmark(bookmarkId)) return { status: 'failed', reason: 'material_dismissed' }
        const cls = classifyMaterialKind(bm.url_canonical)
        if (!cls) return { status: 'failed', reason: 'invalid_url' }
        // 网站首页是入口，显式转资料也不能入库
        if (cls.kind === 'article' && isSiteHomepageUrl(bm.url_canonical)) {
            return { status: 'failed', reason: 'home_entry' }
        }

        if (cls.kind !== 'article') {
            await this.materialize(bookmarkId, undefined, { awaitCover: true })
            const made = this.store.getActiveMaterialByBookmark(bookmarkId)
            if (made) {
                // D101：显式意图超越转换候选——终结候选再按策略隐藏
                this.store.setMaterialCandidateState(bookmarkId, 'done', 'converted_explicitly')
                this.hideBookmarkAfterMaterialize(bookmarkId)
            }
            if (!made) return { status: 'failed', reason: 'materialize_failed' }
            return {
                status: 'created',
                type: cls.kind,
                bookmark: this.store.getBookmark(bookmarkId)?.materialized_at ? 'removed' : 'kept',
            }
        }

        let text =
            typeof this.store.getCache(bookmarkId)?.l2_text === 'string'
                ? (this.store.getCache(bookmarkId)!.l2_text as string)
                : ''
        let crawlError: string | null = null
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            // D101：显式转资料用放宽预算（用户显式单条动作，非后台涓流）——大页（仓库/长文）不再被后台预算卡死
            const crawled = await this.crawlOne(bookmarkId, {
                skipMaterialize: true,
                skipSummary: true,
                budget: 'explicit',
            })
            if (crawled.ok) {
                const after = this.store.getCache(bookmarkId)
                text = typeof after?.l2_text === 'string' ? (after.l2_text as string) : ''
            } else {
                const after = this.store.getCache(bookmarkId)
                crawlError =
                    typeof after?.fail_reason === 'string'
                        ? after.fail_reason
                        : (crawled.detail ?? crawled.reason ?? 'crawl_failed')
            }
        }
        if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
            return { status: 'failed', reason: crawlError ?? 'content_too_thin' }
        }

        this.store.upsertMaterial({
            bookmarkId,
            type: 'article',
            signals: [],
            meta: { textLen: text.length, user_forced: true },
        })
        // D101：显式意图超越转换候选——终结候选再按策略隐藏（不留给自动路径重复处理）
        this.store.setMaterialCandidateState(bookmarkId, 'done', 'converted_explicitly')
        this.hideBookmarkAfterMaterialize(bookmarkId)
        await this.maybeSummarize(bookmarkId)
        return {
            status: 'created',
            type: 'article',
            bookmark: this.store.getBookmark(bookmarkId)?.materialized_at ? 'removed' : 'kept',
        }
    },

    /** 封面下载落盘（网络执行者；server_fetch 策略判定在此前置——不信任任何上游"已检查"声明） */
    async fetchCover(this: Pipeline, bookmarkId: string, coverUrl: string): Promise<void> {
        if (!this.opts.dataDir) return
        const before = this.store.getBookmark(bookmarkId)
        if (!before || before.is_private === 1) return
        const decision = checkPrivacy('server_fetch', coverUrl, this.serverRules(), {})
        if (!decision.allowed) return
        const got = await (this.opts.coverFetcher ?? fetchMaterialCover)(coverUrl, this.opts.guardConfig)
        if (!got) return
        // 先验证写入代际再落盘，避免下载期间重导/换 URL 后留下孤儿封面或污染新实体。
        assertLibraryWriteAllowed(this.store.db)
        const after = this.store.getBookmark(bookmarkId)
        if (!after || after.url_raw !== before.url_raw || after.is_private === 1) return
        if (!checkPrivacy('server_fetch', coverUrl, this.serverRules(), {}).allowed || this.privacyCheck(after.url_raw)) return
        const row = this.store.getMaterialByBookmark(bookmarkId)
        if (!row) return
        const rel = saveCoverFile(this.opts.dataDir, row.id, got.buf, got.mime)
        if (rel) {
            this.store.setMaterialCover(row.id, { mime: got.mime, size: got.buf.length, url: coverUrl, relPath: rel })
        }
    },

    // ==================== D89 目录级「内容页转资料」扫描 ====================
    /**
     * 目录资料扫描（用户显式发起、可中止）：把目录（默认含子目录）内的内容型书签
     * 抓正文入资料库，失败条目进「建议丢弃」清单（只出建议，不自动删除——红线③）。
     *
     * 单条流程：隐私/私密 → skipped（永不抓取）；视频/图片 → 直接物化；
     * 文章候选 → crawlOne 补抓（失败 → failed + 原因落 cache.fail_reason），
     * 正文 ≥ MATERIAL_ARTICLE_MIN_TEXT 后按批判定「是否内容型页面」（无 LLM 时按
     * 正文 ≥ 800 字规则兜底），是 → 物化，否 → not_content（书签保持不动）。
     *
     * D62：串行抓取（天然并发闸 ≤1）、单次上限 limit、断开即停（onItem 返回 false）、
     * 每条结果实时回调（SSE 逐条进度）。
     */
    async scanFolderForMaterials(this: Pipeline, 
        folderId: string,
        opts: {
            includeSubfolders?: boolean
            limit?: number
            onItem?: (item: MaterialScanItem, done: number, total: number) => boolean | void
        } = {},
    ): Promise<MaterialScanResult> {
        const folder = this.store.getFolder(folderId)
        if (!folder || folder.is_system_inbox === 1) throw new Error('folder_not_found')
        const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 30), 1), 60)
        const ids = opts.includeSubfolders === false ? [folderId] : this.store.folderSubtreeIds(folderId)
        const rows = this.store.listBookmarks({ folderIds: ids, limit: 100_000 })

        let skipped = 0
        const scanGate = bookmarkGate(this.store)
        const candidates: typeof rows = []
        for (const bm of rows) {
            // 已归档条目是用户主动收起的，不抓取也不计入隐私跳过
            if (bm.status === 'archived') continue
            // 隐私/私密永不抓取，也不进丢弃清单（不是「失败」，红线②）
            if (scanGate(bm)) {
                skipped += 1
                continue
            }
            // 已有资料条目：无需再扫（dismissed 是用户显式移出——不复活，也不反复抓）
            if (this.store.getMaterialByBookmark(bm.id)) continue
            candidates.push(bm)
        }
        const take = candidates.slice(0, limit)
        const result: MaterialScanResult = {
            total: take.length,
            processed: 0,
            created: 0,
            notContent: 0,
            skipped,
            failed: [],
            remaining: 0,
        }

        let aborted = false
        const report = (item: MaterialScanItem): boolean => {
            result.processed += 1
            if (item.status === 'created') result.created += 1
            else if (item.status === 'not_content') result.notContent += 1
            else if (item.status === 'failed')
                result.failed.push({
                    id: item.id,
                    title: item.title,
                    url: item.url,
                    reason: item.reason ?? 'unknown',
                })
            if (opts.onItem?.(item, result.processed, result.total) === false) aborted = true
            return !aborted
        }

        // 已抓到足够正文的文章候选，统一批量判定（避免每条一发 LLM）
        const pendingJudge: Array<{ id: string; title: string; url: string; text: string }> = []
        for (const bm of take) {
            if (aborted) break
            const cls = classifyMaterialKind(bm.url_canonical)
            const base = { id: bm.id, title: bm.title, url: bm.url_canonical }
            if (!cls) {
                // 非 http/解析失败：明确不是资料，书签保持不动
                if (!report({ ...base, status: 'not_content', reason: 'invalid_url' })) break
                continue
            }
            if (cls.kind === 'video' || cls.kind === 'image') {
                await this.materialize(bm.id, undefined, { awaitCover: true })
                const made = this.store.getActiveMaterialByBookmark(bm.id)
                if (!report({ ...base, status: made ? 'created' : 'not_content' })) break
                continue
            }
            if (isSiteHomepageUrl(bm.url_canonical)) {
                if (!report({ ...base, status: 'not_content', reason: 'home_entry' })) break
                continue
            }
            // article：已有全文（扩展就地捕获）则跳过抓取，否则服务端补抓
            const cache = this.store.getCache(bm.id)
            let text = typeof cache?.l2_text === 'string' ? cache.l2_text : ''
            if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
                const crawled = await this.crawlOne(bm.id, { skipMaterialize: true })
                if (!crawled.ok) {
                    const after = this.store.getCache(bm.id)
                    const reason =
                        typeof after?.fail_reason === 'string'
                            ? after.fail_reason
                            : (crawled.detail ?? crawled.reason ?? 'crawl_failed')
                    if (!report({ ...base, status: 'failed', reason })) break
                    continue
                }
                const after = this.store.getCache(bm.id)
                text = typeof after?.l2_text === 'string' ? after.l2_text : ''
            }
            if (text.length < MATERIAL_ARTICLE_MIN_TEXT) {
                if (!report({ ...base, status: 'not_content', reason: 'content_too_thin' })) break
                continue
            }
            // 判定缓存优先：同一正文（指纹一致）沿用既有结论，不重问模型（防翻转、省成本）
            const cachedVerdict = this.store.getPageVerdict(bm.id, sha256Text(text))
            if (cachedVerdict === 'entry') {
                recordAiCacheHit(this.store, {
                    purpose: 'judge',
                    taskKey: `material_${bm.id}`,
                    itemKeys: [bm.id],
                    firstOrganize: false,
                })
                if (!report({ ...base, status: 'not_content', reason: 'previously_judged_entry' })) break
                continue
            }
            if (cachedVerdict === 'content') {
                recordAiCacheHit(this.store, {
                    purpose: 'judge',
                    taskKey: `material_${bm.id}`,
                    itemKeys: [bm.id],
                    firstOrganize: false,
                })
                this.store.upsertMaterial({
                    bookmarkId: bm.id,
                    type: 'article',
                    signals: [],
                    meta: { textLen: text.length },
                })
                this.hideBookmarkAfterMaterialize(bm.id)
                const made = this.store.getActiveMaterialByBookmark(bm.id)
                if (!report({ ...base, status: made ? 'created' : 'not_content' })) break
                continue
            }
            pendingJudge.push({ ...base, text })
        }

        if (!aborted && pendingJudge.length > 0) {
            await this.judgeAndMaterialize(pendingJudge, report)
        }

        result.remaining = Math.max(0, candidates.length - result.processed)
        return result
    },

    /**
     * 内容型页面批量判定（薄壳：判定内核在 material-judge.ts，D100 收口）。
     * 模型不可用/调用失败/漏判 = 不判定（书签保留原位），绝不拿字数猜「是不是内容页」——
     * 官网/工具首页文字量轻松过任何字数门槛，字数兜底是「不确定 → 转资料」的错误方向。
     * 判定结论随正文指纹落库（page_kind + 理由码 page_kind_reason），四条入库通道共用同一份判定。
     */
    async judgeAndMaterialize(this: Pipeline, 
        items: Array<{ id: string; title: string; url: string; text: string }>,
        report: (item: MaterialScanItem) => boolean,
    ): Promise<void> {
        const llm = this.llmFor('summarize')
        if (!llm) {
            for (const it of items) {
                if (
                    !report({
                        id: it.id,
                        title: it.title,
                        url: it.url,
                        status: 'not_content',
                        reason: 'judge_llm_unavailable',
                    })
                )
                    return
            }
            return
        }
        const verdicts = await runWithAiTask(
            this.store,
            {
                taskKey: `material_batch_${items.map(i => i.id).sort().join('|').slice(0, 100)}`,
                purpose: 'judge',
                itemKeys: items.map(i => i.id),
                firstOrganize: false,
            },
            () => runWithAiCall(() => judgeContentPages(llm, items)),
        )
        for (let idx = 0; idx < items.length; idx++) {
            const it = items[idx]!
            const base = { id: it.id, title: it.title, url: it.url }
            const verdict = verdicts[idx]
            if (isSiteHomepageUrl(it.url)) {
                if (!report({ ...base, status: 'not_content', reason: 'home_entry' })) return
                continue
            }
            if (!verdict) {
                // 未判定：不落判定缓存，下轮扫描/整理会重新问模型
                if (!report({ ...base, status: 'not_content', reason: 'model_output_incomplete' })) return
                continue
            }
            const fingerprint = sha256Text(it.text)
            if (!verdict.material) {
                this.store.setPageVerdict(it.id, fingerprint, 'entry', verdict.confidence, 'scan', verdict.reason)
                if (!report({ ...base, status: 'not_content', reason: verdict.reason ?? 'not_content_page' })) return
                continue
            }
            if (!(verdict.confidence >= MATERIAL_JUDGE_CONFIDENCE)) {
                // 方向保守：模型说「是」但把握不足 → 保留书签（不转），结论同样落库避免下轮翻转
                this.store.setPageVerdict(it.id, fingerprint, 'entry', verdict.confidence, 'scan')
                if (!report({ ...base, status: 'not_content', reason: 'low_confidence_kept_bookmark' })) return
                continue
            }
            this.store.setPageVerdict(it.id, fingerprint, 'content', verdict.confidence, 'scan', verdict.reason)
            this.store.upsertMaterial({
                bookmarkId: it.id,
                type: 'article',
                signals: [],
                meta: { textLen: it.text.length },
            })
            this.hideBookmarkAfterMaterialize(it.id)
            const made = this.store.getActiveMaterialByBookmark(it.id)
            if (!report({ ...base, status: made ? 'created' : 'not_content' })) return
        }
    },
}
