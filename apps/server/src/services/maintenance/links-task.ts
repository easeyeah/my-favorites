/**
 * D105：失效检测后台任务——检测循环与 SSE 连接解耦。
 * 缘起：旧实现 `/maintenance/links/run/stream` 把检测生命周期绑在 SSE 连接上
 * （断开即停），用户切换页签/关闭管理台检测就没了；且 web 端硬编码 limit=20、
 * 服务端上限 50——「全部书签」实际只检 20 条。
 * 现在：POST /maintenance/links/run 立即返回任务快照，检测在服务端继续跑；
 * 进度真相在 link_check_task 表 + 书签 last_checked_at，REST 轮询快照；
 * 进程重启后按同一待检判据（last_checked_at < started_at）续跑（startResumer）。
 * 范围跟随左侧选中目录：folderId = 目录子树；null = 全部书签。
 * 隐私红线不变：私密书签不进候选，隐私域书签不探测（probeBookmark 内核统一执行）。
 */
import type { Store, LinkCheckTaskRow, BookmarkRow } from '../../db/store'
import type { Registry } from '../../db/registry'
import { runAsUser, currentUserId } from '../../db/tenancy'
import { newId, now } from '../../db/connection'
import { fetchGuardConfigFromEnv, type FetchGuardConfig } from '../../security/fetch-guard'
import { probeBookmark, type LinkCheckResult } from './link-probe'

/**
 * 常数即决策（D102 / D257）：
 * - 并发 6：探测只取状态码、占连接短；比旧值 3 更快跑完全库，仍低于资料抓取那种读正文的压力。
 * - 同域并发 2：同一站点不被 6 路同时打满，其它域名可以继续往前走。
 * - 批 25：每轮从库里取待检的批量；批间让出事件循环，UI 请求不被长循环挤占。
 * - 礼貌间隔 150ms：批间全局节流（对目标站点的礼貌限速由单条 300ms 调度涓流保留，
 *   后台任务以并发闸为主）。
 */
export const LINK_CHECK_CONCURRENCY = 6
export const LINK_CHECK_HOST_CONCURRENCY = 2
export const LINK_CHECK_BATCH_SIZE = 25
export const LINK_CHECK_POLITE_DELAY_MS = 150
/** 进度明细环上限（与 web 进度列表展示条数一致） */
export const LINK_CHECK_RECENT_LIMIT = 8

/** 最近检测明细条（进度 UI；内存环 + 重启后由书签表回放还原） */
export interface LinkCheckRecentItem {
    title: string
    host: string
    verdict: 'normal' | 'dead'
    detail: string
}

interface Runner {
    taskId: string
    stopRequested: boolean
}

export class LinkCheckTaskService {
    /**
     * 进程内运行器注册表（每用户最多一个在途运行器；任务状态真相在库里）。
     * 按实例而非模块静态持有——重启接管时新实例不被旧实例状态卡住（D92 同判）。
     */
    private readonly runners = new Map<string, Runner>()
    /** 进度明细环（每用户；重启清空，status 回退到书签表回放） */
    private readonly recentRing = new Map<string, LinkCheckRecentItem[]>()
    private readonly guardConfig: FetchGuardConfig

    constructor(
        private store: Store,
        private opts: {
            guardConfig?: FetchGuardConfig
            /** 后台恢复遍历口径：自建单用户 self；多用户逐库 */
            listUserIds?: () => string[]
        } = {},
    ) {
        this.guardConfig = opts.guardConfig ?? fetchGuardConfigFromEnv()
    }

    /**
     * 启动检测任务（管理台交互入口）。已有活动任务时不并行开第二个——幂等返回同一任务
     * 并确保运行器在途（覆盖「重启后用户直接点开始」的续跑入口）。
     */
    start(
        folderId: string | null,
        scopeLabel: string,
    ): { task: LinkCheckTaskRow; created: boolean; existing: boolean } {
        const uid = currentUserId()
        return runAsUser(uid, () => {
            const active = this.store.latestLinkTask()
            if (active && (active.status === 'running' || active.status === 'stopping')) {
                if (active.status === 'stopping' && !this.runners.has(uid)) {
                    // 重启窗口遗留的 stopping（停止已请求、收尾没跑）→ 直接收尾，不挡新任务
                    this.finalize(uid, active.id, 'stopped', [])
                } else {
                    this.kick(uid, active.id)
                    return { task: this.store.getLinkTask(active.id) ?? active, created: false, existing: true }
                }
            }
            const scopeIds = folderId ? this.store.folderSubtreeIds(folderId) : null
            const task: LinkCheckTaskRow = {
                id: newId(),
                scope_folder_id: folderId,
                scope_label: scopeLabel,
                status: 'running',
                total: this.store.countLinkCheckScope(scopeIds),
                checked: 0,
                dead: 0,
                suspect: 0,
                normal: 0,
                skipped: 0,
                error: null,
                report_id: null,
                started_at: now(),
                finished_at: null,
            }
            this.store.createLinkTask(task)
            this.recentRing.delete(uid)
            this.kick(uid, task.id)
            return { task, created: true, existing: false }
        })
    }

    /** 任务快照 + 最近检测明细（进度 UI 轮询；真相在库里，重启可续） */
    status(): { task: LinkCheckTaskRow | null; recent: LinkCheckRecentItem[] } {
        const uid = currentUserId()
        return runAsUser(uid, () => {
            const task = this.store.latestLinkTask()
            const ringed = this.recentRing.get(uid)
            if (!task) return { task: null, recent: ringed ?? [] }
            if (ringed && ringed.length > 0) return { task, recent: ringed }
            return { task, recent: this.replayRecent(task) }
        })
    }

    /** 请求停止（软停：在途批次完成后收尾；已检条目与计数保留） */
    stop(): { task: LinkCheckTaskRow | null } {
        const uid = currentUserId()
        return runAsUser(uid, () => {
            const task = this.store.latestLinkTask()
            if (!task || (task.status !== 'running' && task.status !== 'stopping')) return { task }
            const runner = this.runners.get(uid)
            if (runner && runner.taskId === task.id) {
                runner.stopRequested = true
                this.store.updateLinkTask(task.id, { status: 'stopping' })
            } else {
                // 无在途运行器（重启后未续跑即点停）→ 直接收尾
                this.finalize(uid, task.id, 'stopped', [])
            }
            return { task: this.store.getLinkTask(task.id) }
        })
    }

    /** 进程启动恢复：running 续跑（同一待检判据，进度/计数从库里接着走）；stopping 遗留直接收尾 */
    startResumer(): void {
        const users = this.opts.listUserIds ?? (() => ['self'])
        for (const uid of users()) {
            runAsUser(uid, () => {
                const task = this.store.latestLinkTask()
                if (!task) return
                if (task.status === 'running') {
                    console.log(
                        `[link-check] resuming task ${task.id} (scope=${task.scope_label}, ${task.checked}/${task.total})`,
                    )
                    this.kick(uid, task.id)
                } else if (task.status === 'stopping') {
                    this.finalize(uid, task.id, 'stopped', [])
                }
            })
        }
    }

    /** 调度器避让判据：该用户有在途后台任务（running）时，每周涓流不再并行开第二路 */
    isBusy(uid: string): boolean {
        return this.runners.has(uid)
    }

    // ==================== 内部 ====================

    /** 派生分离运行器（不 await——任务生命周期与请求解耦，即 D62 非核心任务①异步） */
    private kick(uid: string, taskId: string): void {
        if (this.runners.has(uid)) return
        this.runners.set(uid, { taskId, stopRequested: false })
        void runAsUser(uid, () => this.runLoop(uid, taskId))
    }

    private async runLoop(uid: string, taskId: string): Promise<void> {
        const runner = this.runners.get(uid)
        if (!runner) return
        const results: LinkCheckResult[] = []
        try {
            for (;;) {
                const task = this.store.getLinkTask(taskId)
                if (!task || task.status === 'stopping' || runner.stopRequested) {
                    this.finalize(uid, taskId, 'stopped', results)
                    return
                }
                if (task.status !== 'running') {
                    // done/failed 等终态（理论不可达：终态只在 finalize 写）——防御性退出
                    this.runners.delete(uid)
                    return
                }
                const scopeIds = task.scope_folder_id ? this.store.folderSubtreeIds(task.scope_folder_id) : null
                const batch = this.store.pendingLinkCheckBatch(scopeIds, task.started_at, LINK_CHECK_BATCH_SIZE)
                if (batch.length === 0) {
                    this.finalize(uid, taskId, 'done', results)
                    return
                }
                await this.processBatch(runner, task, batch, results)
                await new Promise(r => setTimeout(r, LINK_CHECK_POLITE_DELAY_MS))
            }
        } catch (err) {
            console.error(`[link-check] task ${taskId} failed:`, String(err).slice(0, 200))
            this.finalize(uid, taskId, 'failed', results, String(err).slice(0, 200))
        }
    }

    /** 批内并发闸（全局 ≤6、同域 ≤2）；逐条回填任务计数（进度真相随时可查） */
    private async processBatch(
        runner: Runner,
        task: LinkCheckTaskRow,
        batch: BookmarkRow[],
        results: LinkCheckResult[],
    ): Promise<void> {
        const claimed = batch.map(() => false)
        const inflightHost = new Map<string, number>()
        const hostOf = (bm: BookmarkRow): string => {
            try {
                return new URL(bm.url_raw).host.toLowerCase()
            } catch {
                return bm.id
            }
        }
        const claimNext = (): BookmarkRow | null => {
            for (let i = 0; i < batch.length; i++) {
                if (claimed[i]) continue
                const bm = batch[i]!
                const host = hostOf(bm)
                if ((inflightHost.get(host) ?? 0) >= LINK_CHECK_HOST_CONCURRENCY) continue
                claimed[i] = true
                inflightHost.set(host, (inflightHost.get(host) ?? 0) + 1)
                return bm
            }
            return null
        }
        const workers = Array.from({ length: Math.min(LINK_CHECK_CONCURRENCY, batch.length) }, async () => {
            while (!runner.stopRequested) {
                const bm = claimNext()
                if (!bm) {
                    if (claimed.every(Boolean)) return
                    await new Promise(r => setTimeout(r, 25))
                    continue
                }
                const host = hostOf(bm)
                try {
                    const res = await probeBookmark(this.store, bm, this.guardConfig)
                    results.push(res)
                    this.pushRecent(bm, res)
                    if (res.skipped) {
                        this.store.updateLinkTask(task.id, { checked: 1, skipped: 1 })
                    } else {
                        this.store.updateLinkTask(task.id, {
                            checked: 1,
                            ...(res.verdict === 'dead' ? { dead: 1 } : { normal: 1 }),
                        })
                    }
                } finally {
                    inflightHost.set(host, Math.max(0, (inflightHost.get(host) ?? 1) - 1))
                }
            }
        })
        await Promise.all(workers)
    }

    private pushRecent(bm: BookmarkRow, res: LinkCheckResult): void {
        const uid = currentUserId()
        let host = bm.url_raw
        try {
            host = new URL(bm.url_raw).host
        } catch {
            // 保底原样
        }
        const ring = this.recentRing.get(uid) ?? []
        ring.unshift({ title: bm.title, host, verdict: res.verdict, detail: res.detail })
        this.recentRing.set(uid, ring.slice(0, LINK_CHECK_RECENT_LIMIT))
    }

    /** 重启后内存环清空：从书签表回放本轮最近检测（判定取 status，理由取 last_fail_reason） */
    private replayRecent(task: LinkCheckTaskRow): LinkCheckRecentItem[] {
        const scopeIds = task.scope_folder_id ? this.store.folderSubtreeIds(task.scope_folder_id) : null
        const rows = this.store.recentLinkChecks(scopeIds, task.started_at, LINK_CHECK_RECENT_LIMIT)
        return rows.map(bm => {
            let host = bm.url_raw
            try {
                host = new URL(bm.url_raw).host
            } catch {
                // 保底原样
            }
            const reason = bm.last_fail_reason ?? ''
            const skippedByPrivacy = reason.startsWith('隐私策略拦截')
            return {
                title: bm.title,
                host,
                verdict: bm.status === 'dead' ? 'dead' : 'normal',
                detail: skippedByPrivacy ? reason : reason || '正常',
            }
        })
    }

    /** 收尾：保存检测报告（/maintenance/report/latest 消费口径不变）+ 任务终态落库 */
    private finalize(
        uid: string,
        taskId: string,
        status: 'done' | 'stopped' | 'failed',
        results: LinkCheckResult[],
        error?: string,
    ): void {
        runAsUser(uid, () => {
            const task = this.store.getLinkTask(taskId)
            this.runners.delete(uid)
            if (!task || (task.status !== 'running' && task.status !== 'stopping')) return
            // 报告计数以任务行计数为准（重启续跑后内存 results 只有后半程）；
            // D248 起不再把隐私跳过计入 suspect；suspect 字段保留为 0 以兼容旧客户端。
            // deadWithSnapshot/明细只在内存已知范围内（报告为快照工件，接受此近似）
            const reportId = this.store.saveReport('link_check', {
                checked: Math.max(task.checked, results.length),
                dead: task.dead,
                suspect: 0,
                normal: task.normal,
                skipped: task.skipped,
                deadWithSnapshot: results.filter(r => r.verdict === 'dead' && r.hasSnapshot).length,
                results,
                ...(status === 'stopped' ? { aborted: true } : {}),
                ...(error ? { error } : {}),
            })
            this.store.updateLinkTask(taskId, {
                status,
                finished_at: now(),
                report_id: reportId,
                error: error ?? null,
            })
            console.log(
                `[link-check] task ${taskId} ${status}: ${task.checked}/${task.total} checked (dead ${task.dead}, suspect ${task.suspect})`,
            )
        })
    }
}
