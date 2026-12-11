/** D137④：Pipeline capture 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { canonicalizeUrl, checkPrivacy, classifyMaterialKind } from '@mf/shared'
import { sha256Text } from '../../security/hash'
import { currentUserId } from '../../db/tenancy'
import type { Pipeline } from '../pipeline'

export const captureMethods = {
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
            this.store.updateBookmark(input.bookmarkId, { favicon_url: input.faviconDataUrl })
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
