/** D137④：Pipeline capture 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { canonicalizeUrl, checkPrivacy, classifyMaterialKind } from '@mf/shared'
import { sha256Text } from '../../security/hash'
import { currentUserId } from '../../db/tenancy'
import { dispatchWebhooks } from '../hooks'
import type { BookmarkRow } from '../../db/store'
import type { Pipeline } from '../pipeline'
import { isPlaceholderTitle } from './crawl'

export const captureMethods = {
    /**
     * D143 A2：书签创建后置动作单点（POST /bookmarks 与 MCP bookmarks_add 共用，零分叉）。
     * ① 出站 webhook（原路由内联逻辑迁入）；② 视频/图片形态物化（原路由内联逻辑迁入）；
     * ③ 无扩展捕获路径触发：落收纳盒 → 异步归位流水线（内含候选扫描与正文取证）；
     *    落普通目录且占位标题 → 异步补抓元数据（crawlOne 单点写标题/描述）。
     * 触发不阻塞创建响应（D62）；扩展创建的条目（真实标题 + 随后 /content/capture）不额外抓取。
     */
    async onBookmarkCreated(this: Pipeline, bm: BookmarkRow): Promise<void> {
        dispatchWebhooks(this.store, 'bookmark.added', {
            bookmarkId: bm.id,
            url: bm.url_raw,
            title: bm.title,
            bookmark: { title: bm.title, folder: this.store.getFolder(bm.folder_id)?.name ?? null },
        })
        if (!this.store.getMaterialCandidate(bm.id)) {
            if (this.syncMode) await this.materialize(bm.id)
            else void this.materialize(bm.id)
        }
        // D143：创建触发（测试缝关闭时保持存量「手工驱动 /inbox/process」语义）
        if (this.opts.autoCaptureTriggers === false) return
        const inbox = this.store.inboxFolder()
        if (inbox && bm.folder_id === inbox.id) {
            this.enqueueInboxProcess([bm.id])
        } else if (isPlaceholderTitle(bm.title, bm.url_raw)) {
            this.enqueueCrawlMeta([bm.id])
        }
    },

    async capture(this: Pipeline, input: {
        bookmarkId: string
        l2Text?: string
        description?: string
        faviconDataUrl?: string
        ogImage?: string
        urlForPrivacyCheck: string
    }): Promise<{ summarized: boolean; skippedPrivacy?: boolean; skipReason?: string }> {
        // A1-3 服务端纵深校验：独立判定，不信任扩展端"已检查"（扩展端校验是第一道，这是第二道）
        const bm = this.store.getBookmark(input.bookmarkId)
        const decision = checkPrivacy('upload_content', input.urlForPrivacyCheck, this.serverRules(), {
            isPrivateBookmark: bm?.is_private === 1,
        })
        if (!decision.allowed) {
            this.store.upsertCache({
                bookmarkId: input.bookmarkId,
                fetchedVia: 'extension_capture',
                failReason: `privacy_${decision.reason}`,
            })
            return { summarized: false, skippedPrivacy: true, skipReason: decision.reason }
        }
        // 红线：正文截断 20KB（技术方案 §7.2）
        const l2 = input.l2Text?.slice(0, 20_000) ?? null
        this.store.upsertCache({
            bookmarkId: input.bookmarkId,
            l2Text: l2,
            fetchedVia: 'extension_capture',
        })
        if (input.description) {
            const bm = this.store.getBookmark(input.bookmarkId)
            if (bm && !bm.description) {
                this.store.updateBookmark(input.bookmarkId, { description: input.description })
            }
        }
        if (input.faviconDataUrl) {
            const existing = this.store.getBookmark(input.bookmarkId)
            const incomingData = /^data:image\//i.test(input.faviconDataUrl)
            const existingData = Boolean(existing?.favicon_url && /^data:image\//i.test(existing.favicon_url))
            // 扩展上报的远程地址不算完成；已入库的原始图标不被远程 href 覆盖
            if (incomingData || !existingData) {
                this.store.updateBookmark(input.bookmarkId, { favicon_url: input.faviconDataUrl })
            }
        }
        this.store.rebaseMaterialCandidate(input.bookmarkId, bm?.content_revision ?? 1)
        if (l2) this.store.authorizeMaterialCandidateText(input.bookmarkId, l2)
        const candidate = this.store.getMaterialCandidate(input.bookmarkId)
        if (!candidate) {
            if (this.opts.syncAi) await this.materialize(input.bookmarkId, input.ogImage)
            else void this.materialize(input.bookmarkId, input.ogImage)
        }
        // D97 嵌入即时通道（fire-and-forget；涓流 sweep 兜底缺失/失配）
        this.opts.proto?.enqueue(input.bookmarkId)
        const summarized = await this.maybeSummarize(input.bookmarkId)
        return { summarized }
    },
}
