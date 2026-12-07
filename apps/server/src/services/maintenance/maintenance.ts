/**
 * 定期维护（F5）：死链检测涓流 + 体检报告。
 * 探测判定内核在 ./link-probe.ts；后台任务启动器在 ../../jobs/scheduler.ts；
 * 管理台交互入口的失效检测后台任务在 ./links-task.ts。
 * 查重不在这里：重复判定是纯内存计算，每次请求现算（store.duplicateSuggestions），不落报告快照（D109）。
 */
import type { Store, BookmarkRow } from '../../db/store'
import { fetchGuardConfigFromEnv, type FetchGuardConfig } from '../../security/fetch-guard'
import { probeBookmark, type LinkCheckResult, type LinkCheckProgressItem } from './link-probe'

export class MaintenanceService {
    constructor(
        private store: Store,
        private opts: { guardConfig?: FetchGuardConfig } = {},
    ) {}

    /**
     * 死链检测涓流（调度器每周批用；带逐条进度回调）。
     * onProgress 返回 false 或抛错时中止检测（客户端断开场景）。
     * D105：管理台交互入口已改为后台任务（links-task.ts），此方法保留给定时涓流。
     */
    async runLinkCheckWithProgress(
        limit: number,
        onProgress?: (item: LinkCheckProgressItem, total: number) => boolean | void,
    ): Promise<{ checked: number; results: LinkCheckResult[]; reportId: string }> {
        const candidates: BookmarkRow[] = this.store.candidatesForLinkCheck(limit)
        const guardConfig = this.opts.guardConfig ?? fetchGuardConfigFromEnv()
        const results: LinkCheckResult[] = []
        let aborted = false
        for (const [idx, bm] of candidates.entries()) {
            const res = await probeBookmark(this.store, bm, guardConfig)
            results.push(res)
            if (onProgress) {
                let host = bm.url_raw
                try {
                    host = new URL(bm.url_raw).host
                } catch {
                    // 保底原样
                }
                const ok = onProgress(
                    { i: idx + 1, id: bm.id, title: bm.title, host, verdict: res.verdict, detail: res.detail },
                    candidates.length,
                )
                if (ok === false) {
                    aborted = true
                    break
                }
            }
            await new Promise(r => setTimeout(r, 300)) // 礼貌限速
        }
        const reportId = this.store.saveReport('link_check', {
            checked: results.length,
            dead: results.filter(r => r.verdict === 'dead').length,
            suspect: results.filter(r => r.verdict === 'suspect').length,
            normal: results.filter(r => r.verdict === 'normal').length,
            deadWithSnapshot: results.filter(r => r.verdict === 'dead' && r.hasSnapshot).length,
            results,
            // 原型 14：归档建议清单（D37 收口：首次引导只做分类，归档建议从周报开始给；永不自动执行）
            archiveCandidates: this.archiveCandidates(),
            ...(aborted ? { aborted: true } : {}),
        })
        return { checked: results.length, results, reportId }
    }

    async runLinkCheck(limit = 20): Promise<{ checked: number; results: LinkCheckResult[]; reportId: string }> {
        return this.runLinkCheckWithProgress(limit)
    }

    /** 归档建议（原型 04/14）：两年前收藏且非置顶——只出清单，一键归档由用户执行（红线③） */
    archiveCandidates(
        days = 730,
        limit = 50,
    ): Array<{
        id: string
        title: string
        url_canonical: string
        folder_id: string
        added_at: string
        hasSnapshot: boolean
    }> {
        return this.store.archiveCandidates(days, limit)
    }

    /** 体检报告（管理台概览数据源；公开 HTML 落地页已按 D21 移除）。重复数实时计算，与「重复」页签同口径 */
    healthReport(): {
        dead: number
        suspect: number
        duplicates: number
        stale: number
        oldestBookmark: string | null
        snapshotUsageMb: number
    } {
        const counts = this.store.countBookmarks()
        const dupes = this.store.duplicateGroups()
        const stale = this.store.staleStats()
        return {
            dead: counts.dead,
            suspect: counts.suspect,
            duplicates: dupes.length,
            stale: stale.stale,
            oldestBookmark: stale.oldestCheck,
            snapshotUsageMb: Math.round((this.store.snapshotUsageBytes() / 1024 / 1024) * 10) / 10,
        }
    }
}
