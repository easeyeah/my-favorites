/** D137④：Pipeline crawl 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { checkPrivacy } from '@mf/shared'
import { crawlBudget, guardedFetch, fetchGuardConfigFromEnv } from '../../security/fetch-guard'
import { bookmarkGate } from '../sensitive/sensitive'
import type { MaterialConversionCandidate } from '../../db/store'
import type { Pipeline } from '../pipeline'

/** D142：HTML → 页面 snippet 共享提取（crawlOne 取证与 suggest 内容增强共用，D102 收口）。
 *  粗取口径：title + meta/og description + 剥脚本样式标签后的正文摘录（maxChars 截断）。 */
export function extractPageSnippet(
    html: string,
    maxChars: number,
): { title: string | null; description: string | null; text: string } {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() || null
    const description =
        /<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
        /<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["']/i.exec(html)?.[1] ??
        null
    const text = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxChars)
    return { title, description, text }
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
        } = {},
    ): Promise<{ ok: boolean; reason?: string; detail?: string; text?: string }> {
        const bm = this.store.getBookmark(bookmarkId)
        if (!bm || bm.materialized_at) return { ok: false, reason: 'not_found' }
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
            const { description, text } = extractPageSnippet(html, 20_000)
            if (opts.expected && !this.store.materialCandidateMatches(opts.expected))
                return { ok: false, reason: 'stale_candidate' }
            // 即使显式 crawl，也不能把异步旧 URL 的正文写进已被修改的实体。
            const after = this.store.getBookmark(bookmarkId)
            if (
                !after ||
                after.url_raw !== bm.url_raw ||
                after.content_revision !== bm.content_revision ||
                !this.serverDecide('server_fetch', after.url_raw, { isPrivateBookmark: after.is_private === 1 }).allowed
            ) {
                return { ok: false, reason: 'stale_candidate' }
            }
            this.store.upsertCache({ bookmarkId, l2Text: text || null, fetchedVia: 'server_crawl' })
            // D92：整理任务取证不补写描述——描述写入会递增 content_revision，任务自己的 await 前基线会被误判为冲突
            if (!opts.expected && !opts.skipMeta && description && !bm.description) {
                this.store.updateBookmark(bookmarkId, { description: description.slice(0, 500) })
            }
            if (!opts.skipSummary) await this.maybeSummarize(bookmarkId)
            // D89 目录资料扫描：内容型页面判定由调用方完成后再物化（crawl 本身不等于资料）
            if (!opts.skipMaterialize) await this.materialize(bookmarkId)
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
                fetchedVia: 'server_crawl',
                failReason: `crawl_failed:${detail}`,
            })
            return { ok: false, reason: 'crawl_failed', detail }
        }
    },
}
