/** D137④：Pipeline crawl 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { checkPrivacy, decodeHtmlEntities, isNoiseImage, mdImageMarker, MAX_PAGE_IMAGES } from '@mf/shared'
import { crawlBudget, guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { currentUserId, runAsUser } from '../../db/tenancy'
import { bookmarkGate } from '../sensitive/sensitive'
import type { MaterialConversionCandidate } from '../../db/store'
import type { Pipeline } from '../pipeline'
import { pipelineQueues } from './queues'
import { trackOperationFinished } from '../analytics'

/** D143：占位标题判定——标题从未被真实采集（创建时回退成 URL 或为空）。
 *  确定性规则（非启发式猜测）：用户手填/手改的标题（≠ URL）永不被服务端回填覆盖（D77 用户意图神圣）。 */
export function isPlaceholderTitle(title: string, urlRaw: string): boolean {
    const t = title.trim()
    return t === '' || t === urlRaw.trim()
}

/** D142：HTML → 页面 snippet 共享提取（crawlOne 取证与 suggest 内容增强共用，D102 收口）。
 *  粗取口径：title + meta/og description + 剥脚本样式标签后的正文摘录（maxChars 截断）。
 *  D166 链接保留：`<a href>` 转 Markdown 链接后再剥其余标签——网盘/下载地址等 href 是
 *  资源类资料的核心内容，剥标签一律丢弃会让「下载地址搞没了」（用户实测）；实体解码
 *  （decodeHtmlEntities，源站常以 &#NNNN; 字面量输出正文）。 */
export function extractPageSnippet(
    html: string,
    maxChars: number,
    /** D166 图片标记的相对地址解析基准（页面 URL） */
    baseUrl?: string,
): { title: string | null; description: string | null; text: string } {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || null
    const description =
        /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
        /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
        null
    const text = decodeHtmlEntities(
        html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            // 图片 → Markdown 图片标记（D166 插图保留；logo/图标/小尺寸装饰过滤，单页封顶）
            .replace(/<img\s[^>]*>/gi, tag => {
                const attr = (name: string): string => {
                    const m = new RegExp(`${name}=["']([^"']*)["']`, 'i').exec(tag)
                    return (m?.[1] ?? '').trim()
                }
                const width = Number.parseInt(attr('width'), 10)
                const height = Number.parseInt(attr('height'), 10)
                const src = attr('src') || attr('data-src')
                if (isNoiseImage(src, attr('alt'), Number.isFinite(width) ? width : undefined, Number.isFinite(height) ? height : undefined)) return ' '
                return ' ' + (mdImageMarker(src, attr('alt'), baseUrl) || ' ')
            })
            // 链接 → Markdown 链接（内嵌子标签剥壳取文字；空文字锚点退化为裸 URL）
            .replace(
                /<a\s[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi,
                (_, href: string, inner: string) => {
                    const text = inner.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()
                    return text ? `[${text}](${href})` : ` ${href} `
                },
            )
            .replace(/<[^>]+>/g, ' ')
            .replace(/[ \t]{2,}/g, ' ')
            .replace(/(?:\n ){2,}/g, '\n')
            .trim()
            .slice(0, maxChars),
    )
    // D166 图片标记封顶：单页最多 MAX_PAGE_IMAGES 个图片标记（防图片站标记洪水）
    let imgCount = 0
    const capped = text.replace(/!\[[^\]]*\]\([^)]*\)/g, m => (++imgCount <= MAX_PAGE_IMAGES ? m : ''))
    return { title, description, text: capped }
}

export const crawlMethods = {
    async crawlOne(this: Pipeline,
        bookmarkId: string,
        opts: {
            skipMaterialize?: boolean
            skipSummary?: boolean
            expected?: MaterialConversionCandidate
            /** D92：整理任务取证用——不补写书签描述（会递增修订，破坏任务的 await 前基线） */
            skipMeta?: boolean
            /** D101：抓取预算分级——background 后台涓流（保守）/ explicit 用户显式单条动作（放宽） */
            budget?: 'background' | 'explicit'
            /** D168：重新提取通道——已转资料（materialized_at）的书签允许重抓正文（跳过物化由调用方保证） */
            allowMaterialized?: boolean
            /** fetched_via 落库标识（重提取与候选抓取区分，排障可观测） */
            fetchedVia?: string
        } = {},
    ): Promise<{ ok: boolean; reason?: string; detail?: string; text?: string }> {
        const started = Date.now()
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm || (bm.materialized_at && !opts.allowMaterialized)) return { ok: false, reason: 'not_found' }
        if (opts.expected && !this.store.materialCandidateMatches(opts.expected))
            return { ok: false, reason: 'stale_candidate' }
        // D127：敏感内容不抓取、不送模型。私密/隐私域保持既有 reason=privacy 契约。
        const gateReason = bookmarkGate(this.store)(bm)
        if (gateReason) {
            return { ok: false, reason: gateReason === 'sensitive' ? 'sensitive_content' : 'privacy' }
        }
        // A1-3 服务端纵深校验：隐私域/私密书签禁止抓取
        const decision = this.serverDecide('server_fetch', bm.url_raw, {
            isPrivateBookmark: bm.is_private === 1,
        })
        if (!decision.allowed) {
            this.store.upsertCache({
                bookmarkId,
                fetchedVia: 'server_crawl',
                failReason: `privacy_${decision.reason}`,
            })
            return { ok: false, reason: 'privacy', detail: `privacy_${decision.reason}` }
        }
        try {
            const guardConfig = this.opts.guardConfig ?? fetchGuardConfigFromEnv()
            // 抓取地址用原始 URL（canonical 只是查重键）；连接固定 + 字节上限（DEV-04/13）
            const budget = crawlBudget(opts.budget ?? 'background')
            const res = this.opts.crawlFetcher
                ? await this.opts.crawlFetcher(bm.url_raw, guardConfig)
                : await guardedFetch(
                      bm.url_raw,
                      guardConfig,
                      { headers: { 'user-agent': 'my-favorites-bot/0.1 (+https://github.com/easeyeah/my-favorites)' } },
                      budget,
                  )
            if (!res.ok) {
                res.dispose()
                throw new Error(`HTTP ${res.status}`)
            }
            const html = (await res.readBody(budget.maxBytes)).toString('utf8')
            const { title, description, text } = extractPageSnippet(html, 20_000, bm.url_raw)
            if (opts.expected && !this.store.materialCandidateMatches(opts.expected))
                return { ok: false, reason: 'stale_candidate' }
            // 即使显式 crawl，也不能把异步旧 URL 的正文写进已被修改的实体。
            // D144 修订：作废正文的只有「实体身份变化」——被删、URL 改了、隐私收紧。
            // 抓取窗口期内目录移动/置顶/状态等簿记字段递增 revision 是并发常态（D143 创建即触发
            // 收纳盒自动归位，显式转资料的 4–45s 抓取窗与之必然相撞），不再据此丢弃已成功的抓取；
            // 候选绑定的竞态由 opts.expected 的 materialCandidateMatches 专职把关。
            const after = this.store.getBookmark(bookmarkId)
            if (
                !after ||
                after.url_raw !== bm.url_raw ||
                (opts.expected !== undefined && after.content_revision !== bm.content_revision) ||
                !this.serverDecide('server_fetch', after.url_raw, { isPrivateBookmark: after.is_private === 1 }).allowed
            ) {
                return { ok: false, reason: 'stale_candidate' }
            }
            this.store.upsertCache({ bookmarkId, l2Text: text || null, fetchedVia: opts.fetchedVia ?? 'server_crawl' })
            // D92：整理任务取证不补写元数据（skipMeta）——写入会递增 content_revision，
            // 任务自己的 await 前基线会被误判为冲突。
            // D143：标题回填与描述回填同口径（crawlOne 是服务端唯一抓取写者，新触发点自动继承）：
            // 只动占位标题（用户手填/手改永不覆盖）；自动元数据更新后重绑转换候选修订
            // （materialCandidateMatches 要求 revision 一致，rebase 语义见 store.rebaseMaterialCandidate 注释）。
            if (!opts.skipMeta) {
                const meta: { title?: string; description?: string } = {}
                if (title && isPlaceholderTitle(bm.title, bm.url_raw)) meta.title = title.slice(0, 512)
                if (description && !bm.description) meta.description = description.slice(0, 500)
                if (Object.keys(meta).length > 0) {
                    this.store.updateBookmark(bookmarkId, meta)
                    this.store.rebaseMaterialCandidate(bookmarkId, bm.content_revision ?? 1)
                }
            }
            if (!opts.skipSummary) await this.maybeSummarize(bookmarkId)
            // D89 目录资料扫描：内容型页面判定由调用方完成后再物化（crawl 本身不等于资料）
            if (!opts.skipMaterialize) await this.materialize(bookmarkId)
            trackOperationFinished(this.store, 'extract', Date.now() - started, true)
            return { ok: true, text }
        } catch (err) {
            if (
                !this.store.getBookmark(bookmarkId) ||
                (opts.expected && !this.store.materialCandidateMatches(opts.expected))
            ) {
                return { ok: false, reason: 'stale_candidate' }
            }
            // D62 规范③失败可观测：原因落 cache.failReason（带 crawl_failed: 前缀，补扫可解释）
            const detail = String(err).slice(0, 120)
            this.store.upsertCache({
                bookmarkId,
                fetchedVia: opts.fetchedVia ?? 'server_crawl',
                failReason: `crawl_failed:${detail}`,
            })
            trackOperationFinished(this.store, 'extract', Date.now() - started, false, { errorCode: /timeout|abort/i.test(detail) ? 'timeout' : 'network' })
            return { ok: false, reason: 'crawl_failed', detail }
        }
    },

    /**
     * D143：服务端捕获路径的元数据补抓触发（无扩展时粘贴/bookmarklet/分享/MCP 收藏的标题与描述来源）。
     * 触发即返回（D62①）；全局单队列串行（D62②，禁止每收藏一发无上限并发）；
     * 失败由 crawlOne 落 cache.fail_reason（D62③）。隐私/敏感判定在 crawlOne 内部汇聚点执行，不在此另写。
     */
    enqueueCrawlMeta(this: Pipeline, ids: string[]): void {
        const uid = currentUserId()
        for (const id of ids) {
            const key = `${uid}:${id}`
            if (pipelineQueues.crawlEnqueued.has(key)) continue
            pipelineQueues.crawlEnqueued.add(key)
            pipelineQueues.crawlQueue = pipelineQueues.crawlQueue
                .then(() =>
                    runAsUser(uid, async () => {
                        await this.crawlOne(id, { budget: 'background' })
                    }),
                )
                .catch(err => console.warn('[crawl-backfill] failed:', String(err).slice(0, 160)))
                .finally(() => pipelineQueues.crawlEnqueued.delete(key))
        }
    },
}
