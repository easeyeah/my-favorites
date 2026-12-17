import { CLASSIFY_PRINCIPLE, userRulesNote } from './classify-prompt'
import { decidePurpose, PURPOSE_INSTRUCTIONS, PURPOSE_SCHEMA } from './purpose'
/** D137④：Pipeline review 域方法组（partial-class，this: Pipeline；D130 store 模式） */
import { matchCategoryFolderGlobally } from '@mf/shared'
import { enqueueMirrorMoves } from '../organize/organize'
import { bookmarkGate } from '../sensitive/sensitive'
import type { Pipeline } from '../pipeline'
import { runWithAiCall, runWithAiTask } from '../ai-usage'

/** D77：分类自检移动阈值——比归位更保守，只移入现有目录永不新建 */
const REVIEW_MOVE_CONFIDENCE = 0.85

export const reviewMethods = {
    async reviewPlacement(this: Pipeline, bookmarkId: string): Promise<'moved' | 'kept' | 'skipped' | 'failed'> {
        const llm = this.llmFor('organize')
        if (!llm) return 'skipped'
        const bm = this.store.getBookmark(bookmarkId)
        const st = this.store.getInboxState(bookmarkId)
        if (!bm || !st || st.state !== 'placed' || st.reviewed_at) return 'skipped'
        if (bm.materialized_at) return 'skipped' // D91：已转资料（书签面实体），不再参与目录复核
        const candidate = this.store.getMaterialCandidate(bookmarkId)
        if (candidate && ['pending', 'retry', 'ready'].includes(candidate.state)) return 'skipped'
        const inbox = this.store.inboxFolder()
        if (inbox && bm.folder_id === inbox.id) return 'skipped' // 仍在箱内归收纳盒管线
        if (bookmarkGate(this.store)(bm)) {
            this.store.markClassificationReviewed(bookmarkId) // 隐私/敏感终结：永不送模型，也不占 patrol 名额
            return 'skipped'
        }
        const { context, names, pathOf } = this.folderContextForPrompt()
        const currentName = this.store.getFolder(bm.folder_id)?.name ?? ''
        const cache = this.store.getCache(bookmarkId)
        const summary = typeof cache?.l1_summary === 'string' ? (cache!.l1_summary as string) : ''
        const tags = Array.isArray(cache?.l1_tags) ? (cache!.l1_tags as string[]).join('、') : ''
        const rulesRevBefore = this.store.privacyRevision()
        const revBefore = bm.content_revision ?? 1
        let out: { category?: string; confidence?: number; purpose?: unknown }
        try {
            out = await runWithAiTask(
                this.store,
                { taskKey: `review_${bookmarkId}`, purpose: 'review', itemKeys: [bookmarkId], firstOrganize: false },
                () =>
                    runWithAiCall(() =>
                        llm.chatJson<{ category?: string; confidence?: number; purpose?: unknown }>([
                {
                    role: 'system',
                    content:
                        CLASSIFY_PRINCIPLE +
                        '你是书签分类复核助手。现有目录（格式「路径：代表书签」——按代表书签归纳各目录的实际收录范围，不要仅凭目录名字面猜测）：\n' +
                        context +
                        PURPOSE_INSTRUCTIONS + userRulesNote(this.store.getOrganizeRules()) +
                        `复核当前目录，只允许移到现有等价目录。只返回 JSON：{${PURPOSE_SCHEMA}}。`,
                },
                {
                    role: 'user',
                    content: JSON.stringify({
                        title: bm.title,
                        url: bm.url_canonical,
                        currentFolder: pathOf(bm.folder_id),
                        summary: summary || undefined,
                        tags: tags || undefined,
                    }),
                },
            ]),
                    ),
            )
        } catch (err) {
            console.warn('[placement-review] llm failed:', String(err).slice(0, 120))
            return 'failed'
        }
        const decision = decidePurpose(out.purpose, [bm.title, summary], names)
        const category = decision === undefined ? String(out.category ?? '').trim() : decision?.existing ? decision.category : ''
        const confidence = decision === undefined ? out.confidence ?? 0 : decision?.confidence ?? 0
        const targetName =
            category && names.includes(category) && category !== currentName && confidence >= REVIEW_MOVE_CONFIDENCE
                ? category
                : null
        // 短事务重查（与流水线阶段 B 同源）：等待期间用户可能已手动移动/改隐私
        const db = this.store.db
        db.exec('BEGIN')
        try {
            const fresh = this.store.getBookmark(bookmarkId)
            const freshState = this.store.getInboxState(bookmarkId)
            if (
                !fresh ||
                !freshState ||
                freshState.state !== 'placed' ||
                (fresh.content_revision ?? 1) !== revBefore ||
                this.store.privacyRevision() !== rulesRevBefore ||
                fresh.is_private === 1 ||
                bookmarkGate(this.store)(fresh) !== null ||
                fresh.materialized_at || // D91：等待期间已转资料 → 不再移动
                this.privacyCheck(fresh.url_raw)
            ) {
                db.exec('ROLLBACK')
                return 'skipped'
            }
            let result: 'moved' | 'kept' = 'kept'
            if (targetName) {
                const target = this.store.listFolders().find(f => f.name === targetName && !f.is_system_inbox)
                if (target && target.id !== fresh.folder_id) {
                    const before = this.store.moveBookmark(bookmarkId, target.id)
                    if (before) {
                        const versionId = this.store.saveVersion(null, [
                            {
                                type: 'move',
                                bookmarkId,
                                fromFolderId: before.folder_id,
                                toFolderId: target.id,
                                revisionAfter: this.store.getBookmark(bookmarkId)?.content_revision ?? 1,
                                meta: 'auto_review',
                            },
                        ])
                        enqueueMirrorMoves(this.store, bookmarkId, target.id)
                        this.store.upsertInboxState(bookmarkId, 'placed', confidence, target.name, 0)
                        this.store.setInboxStateVersion(bookmarkId, versionId)
                        result = 'moved'
                    }
                }
            }
            if (result === 'kept') {
                // 保持也刷新去向展示（D54 面板读 reason）——顺带自愈历史移动留下的过期 reason
                this.store.upsertInboxState(bookmarkId, 'placed', confidence || null, currentName, 0)
            }
            this.store.markClassificationReviewed(bookmarkId)
            db.exec('COMMIT')
            return result
        } catch (err) {
            db.exec('ROLLBACK')
            throw err
        }
    },

    /** D77 patrol 回灌：未复核的自动归位条目涓流复核（≤limit 条/轮，串行；无 LLM 零开销）。
     *  覆盖摘要缺失条目与旧 prompt 时代归位的存量（D63 常驻兜底模式） */
    async backfillPlacementReviews(this: Pipeline, limit = 10): Promise<number> {
        if (!this.llmFor('organize')) return 0
        const candidates = this.store.classificationReviewCandidates(limit)
        let done = 0
        for (const id of candidates) {
            const r = await this.reviewPlacement(id)
            if (r === 'moved' || r === 'kept') done++
        }
        return done
    },
}
