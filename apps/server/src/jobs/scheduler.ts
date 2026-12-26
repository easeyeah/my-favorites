/**
 * 后台任务启动器：进程启动时由 index.ts 逐个拉起的常驻定时器。
 *
 * 调度：env MF_MAINTENANCE_INTERVAL_HOURS 启用周检/查重（自建 compose 默认 168=每周；
 * 默认 0=关，便于测试）；其余补扫类任务「启动即跑一次 + 固定间隔」常驻，不挂可选开关——
 * 自动承诺必须有兜底定时器（D57 教训）。
 * D67：传入 registry 的任务逐用户库执行（自建单用户等价于原行为）。
 */
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'
import { currentUserId, runAsUser } from '../db/tenancy'
import { assertLibraryWriteAllowed, withLibraryWriteScope } from '../db/reimport-guard'
import type { MaintenanceService } from '../services/maintenance/maintenance'
import { latestBackupDay, runBackup, type BackupDeps } from './backup'
import { trainUserModel } from '../services/learning/trainer'
import { discoverCandidates } from '../services/learning/candidates'
import { runSynonymPatrol } from '../services/folders/synonym-patrol'
import { processSnapshotIndexBatch, SNAPSHOT_INDEX_BATCH } from '../services/search/snapshot-index'
import { runAnalyticsDailyJob } from '../services/analytics-report'
import { analyticsProductCollectionAllowed, trackFeatureDailySnapshot } from '../services/analytics'
import { pushAnalyticsRollupToOps } from '../services/analytics-ops-push'
import type { OpsTransport } from '../deployment/entitlements'
import { sweepBaseUrlReports } from '../services/base-url-report'
import type { Pipeline } from '../services/pipeline'
import { fetchGuardConfigFromEnv, type FetchGuardConfig } from '../security/fetch-guard'
import { FAVICON_SWEEP_BATCH, sweepFavicons } from '../services/favicon-fill'

/**
 * D58：增长表保留裁剪（常驻，不依赖 MF_MAINTENANCE_INTERVAL_HOURS——
 * 未设 env 的部署同样不能让 changes/events/idempotency 无限增长）。
 * 启动即跑一次 + 每日一次；幂等可重跑。
 * D67：传入 registry 时逐用户库裁剪（自建单用户等价于原行为）。
 */
export function startRetentionPrune(store: Store, registry?: Registry): void {
    const prune = (): void => {
        // D107：令牌死行裁剪（主库部署级，一次即可——不在逐用户循环里）
        if (registry) {
            try {
                const staleSessions = registry.sweepStaleLoginSessions()
                if (staleSessions > 0) console.log(`[retention] revoked ${staleSessions} stale login sessions`)
                const deadTokens = registry.pruneDeadTokens()
                if (deadTokens > 0) console.log(`[retention] pruned ${deadTokens} dead token rows`)
            } catch (err) {
                console.error('[retention] token prune failed:', String(err))
            }
        }
        const users = registry ? registry.listUserIds() : ['self']
        for (const uid of users) {
            runAsUser(uid, () => {
                try {
                    assertLibraryWriteAllowed(store.db)
                    const r = store.pruneRetention()
                    const receipts = store.pruneOpReceipts() // D81：opId 回执 7 天裁剪
                    const tasks = store.pruneOrganizeTasks() // D92：整理任务明细 30 天 / 最近 20 次（版本事实不裁剪）
                    const total = r.changes + r.events + r.idempotency + r.audit + receipts + tasks
                    if (total > 0)
                        console.log(`[retention] pruned ${total} rows (${JSON.stringify({ ...r, receipts, tasks })})`)
                } catch (err) {
                    console.error('[retention] prune failed:', String(err))
                }
            })
        }
    }
    prune()
    setInterval(prune, 86400_000)
    if (registry) {
        setInterval(() => {
            try {
                const staleSessions = registry.sweepStaleLoginSessions()
                if (staleSessions > 0) console.log(`[retention] revoked ${staleSessions} stale login sessions`)
            } catch (err) {
                console.error('[retention] stale session sweep failed:', String(err))
            }
        }, 3600_000)
    }
}

/**
 * D63：L1 摘要兜底补扫（常驻，不依赖 MF_MAINTENANCE_INTERVAL_HOURS——
 * capture 摘要本就 fire-and-forget（async 模式 void run 不阻塞捕获响应），
 * 进程重启丢在途、LLM 当时不可用都会让摘要永久缺失；D57 教训：自动承诺必须有兜底）。
 * 启动即跑一次 + 每 30 分钟一次；每次最多 5 条（涓流，不与整理抢 LLM 配额）；
 * 无 LLM 配置时 backfillSummaries 返回 0（零网络零开销）。
 * D67：传入 registry 时逐用户库执行。
 */
export function startSummaryBackfill(
    pipeline: { backfillSummaries(limit?: number): number },
    registry?: Registry,
): void {
    const kick = (): void => {
        const users = registry ? registry.listUserIds() : ['self']
        for (const uid of users) {
            runAsUser(uid, () => {
                try {
                    const kicked = pipeline.backfillSummaries(5)
                    if (kicked > 0) console.log(`[summary-backfill] kicked ${kicked} summaries`)
                } catch (err) {
                    console.error('[summary-backfill] sweep failed:', String(err))
                }
            })
        }
    }
    kick()
    setInterval(kick, 1800_000)
}

/**
 * D65 资料分类回灌调度：已有 L1 摘要但缺分类的资料条目，涓流补分类。
 * 启动即跑一次 + 每 30 分钟一次（≤5 条/轮，不与整理抢 LLM 配额）；
 * 无 LLM 配置时 backfillCategories 返回 0（零网络零开销）。
 * D67：传入 registry 时逐用户库执行。
 */
export function startCategoryBackfill(
    pipeline: { backfillCategories(limit?: number): Promise<number> },
    registry?: Registry,
): void {
    const kick = (): void => {
        const users = registry ? registry.listUserIds() : ['self']
        for (const uid of users) {
            runAsUser(uid, () => {
                void pipeline
                    .backfillCategories(5)
                    .then(kicked => {
                        if (kicked > 0) console.log(`[category-backfill] classified ${kicked} materials`)
                    })
                    .catch(err => console.error('[category-backfill] sweep failed:', String(err)))
            })
        }
    }
    kick()
    setInterval(kick, 1800_000)
}

/**
 * D77 分类自检 patrol：自动归位条目的一次性复核涓流（启动 + 30min，≤10 条/轮）。
 * 兜底摘要后钩子（fire-and-forget 遇重启丢失）与旧 prompt 时代存量；无 LLM 零开销。
 * 仿 D63/D65 常驻模式——不挂可选开关，自动承诺必须有兜底定时器（D57 教训）。
 */
export function startClassificationReview(
    pipeline: { backfillPlacementReviews(limit?: number): Promise<number> },
    registry?: Registry,
): void {
    const kick = (): void => {
        const users = registry ? registry.listUserIds() : ['self']
        for (const uid of users) {
            runAsUser(uid, () => {
                void pipeline
                    .backfillPlacementReviews(10)
                    .then(done => {
                        if (done > 0) console.log(`[placement-review] reviewed ${done} placements`)
                    })
                    .catch(err => console.error('[placement-review] sweep failed:', String(err)))
            })
        }
    }
    kick()
    setInterval(kick, 1800_000)
}

/**
 * D156：目录同义体检涓流（启动 + 30min，每轮 ≤10 目录；零出站、零模型调用）。
 * 非核心任务：失败只记日志，下轮重进候选（synonym_checked_at 未写 = 自动重试）。
 */
export function startFolderSynonymPatrol(store: Store, registry?: Registry): void {
    const kick = (): void => {
        for (const uid of registry ? registry.listUserIds() : ['self']) {
            runAsUser(uid, () => {
                try {
                    const r = runSynonymPatrol(store)
                    if (r.suggestions > 0)
                        console.log(`[folder-synonym] checked ${r.checkedFolders} folders, ${r.suggestions} suggestions`)
                } catch (err) {
                    console.error('[folder-synonym] patrol failed:', String(err).slice(0, 160))
                }
            })
        }
    }
    kick()
    setInterval(kick, 1800_000)
}

/** D91：持久新入口候选补扫（启动+每分钟，不回溯历史；单个任务失败不阻塞其他用户）。 */
export function startMaterialConversionSweep(
    pipeline: { resumeMaterialCandidates(limit?: number): number },
    registry?: Registry,
): void {
    const kick = (): void => {
        for (const uid of registry ? registry.listUserIds() : ['self']) {
            runAsUser(uid, () => {
                try {
                    pipeline.resumeMaterialCandidates(10)
                } catch (err) {
                    console.error('[material-convert] sweep failed:', String(err).slice(0, 160))
                }
            })
        }
    }
    kick()
    setInterval(kick, 60_000)
}

/** D97：嵌入缺失/指纹失配补扫 + 原型重算（启动+每分钟涓流；无 EMBED 配置零开销）。 */
export function startEmbeddingProtoSweep(
    svc: {
        sweepOnce(limit?: number): Promise<{ embedded: number; prototypes: number }>
        recomputeDirty(limit?: number): Promise<number>
    },
    registry?: Registry,
): void {
    const kick = (): void => {
        for (const uid of registry ? registry.listUserIds() : ['self']) {
            runAsUser(uid, () => {
                void svc
                    .sweepOnce(40)
                    .then(async r => {
                        const protos = await svc.recomputeDirty(50)
                        if (r.embedded > 0 || protos > 0) {
                            console.log(`[embed-proto] embedded ${r.embedded}, prototypes ${protos}`)
                        }
                    })
                    .catch(err => console.error('[embed-proto] sweep failed:', String(err).slice(0, 160)))
            })
        }
    }
    kick()
    setInterval(kick, 60_000)
}

/** D129：逐用户夜间训练与候选发现；训练预算由 trainer 的最小样本与 10s 调度预算约束。 */
export function startLearningJob(store: Store, registry?: Registry): void {
    const run = (): void => {
        for (const uid of registry ? registry.listUserIds() : ['self']) {
            runAsUser(uid, () => {
                if (store.getPref('learning_enabled') === false) return
                try {
                    assertLibraryWriteAllowed(store.db)
                    const r = trainUserModel(store)
                    store.setPref('learning_last_trained_at', new Date().toISOString())
                    if (!r.trained) store.setPref('learning_last_error', r.reason ?? '训练未晋级')
                    else store.setPref('learning_last_error', null)
                    const created = discoverCandidates(store)
                    if (r.trained || created > 0) {
                        console.log(
                            `[learning] uid=${uid} trained=${r.trained ? r.version : 'no'} candidates=${created}`,
                        )
                    }
                } catch (err) {
                    store.setPref('learning_last_error', String(err).slice(0, 200))
                    console.error('[learning] nightly job failed:', String(err).slice(0, 200))
                }
            })
        }
    }
    // 启动回调不得在监听前同步跑候选聚类；进程先监听，再延迟 30s 启动夜间学习。
    setTimeout(() => void run(), 30_000)
    setInterval(run, 86_400_000)
}

/** 进程内调度器（自建端 compose 通过 env 启用；默认关闭便于测试） */
export function startScheduler(
    store: Store,
    maintenance: MaintenanceService,
    registry?: Registry,
    /** D105：失效检测后台任务进行中时避让——同一库不并行两路探测 */
    linkTasksBusy?: (uid: string) => boolean,
): void {
    const hours = Number(process.env.MF_MAINTENANCE_INTERVAL_HOURS ?? 0)
    if (hours <= 0) return
    const users = (): string[] => (registry ? registry.listUserIds() : ['self'])
    const run = async () => {
        for (const uid of users()) {
            if (linkTasksBusy?.(uid)) continue
            runAsUser(uid, () => {
                void (async () => {
                    try {
                        assertLibraryWriteAllowed(store.db)
                        // 查重不在此列：重复判定每次请求现算，没有可提前跑的扫描（D109）
                        await maintenance.runLinkCheck(30)
                    } catch (err) {
                        console.error('[maintenance] scheduled run failed:', String(err))
                    }
                })()
            })
        }
    }
    setInterval(() => void run(), hours * 3600_000)
    console.log(`[maintenance] scheduler on, every ${hours}h`)
}

/** D143 A3：收纳盒清扫常驻（启动补扫 + 每小时）——不挂 MF_MAINTENANCE_INTERVAL_HOURS（D58/D63 先例：
 *  自动承诺必须有兜底定时器，不依赖可选调度开关）。web 粘贴/bookmarklet/分享/MCP 收藏落盒后由创建触发
 *  即时归位；本清扫兜底进程重启、触发失败与积压条目（pending/retry，逐用户库）。 */
export const INBOX_SWEEP_INTERVAL_MS = 3600_000

export function startInboxSweep(
    store: Store,
    pipeline: {
        processInbox(bookmarkIds: string[], inboxFolderId: string, opts?: { deviceId?: string }): Promise<unknown>
    },
    registry?: Registry,
): void {
    const sweep = async (): Promise<void> => {
        const users = registry ? registry.listUserIds() : ['self']
        for (const uid of users) {
            runAsUser(uid, () => {
                void (async () => {
                    try {
                        assertLibraryWriteAllowed(store.db)
                        const inbox = store.inboxFolder()
                        if (!inbox) return
                        const ids = store
                            .listInboxWithState()
                            .filter(i => i.state === 'pending' || i.state === 'retry')
                            .map(i => i.id)
                        if (ids.length > 0) {
                            await pipeline.processInbox(ids, inbox.id, {})
                            console.log(`[inbox] sweep processed ${ids.length}`)
                        }
                    } catch (err) {
                        console.error('[inbox] sweep failed:', String(err))
                    }
                })()
            })
        }
    }
    // 启动补扫延后一拍，避开启动期迁移/连接初始化与外发探活
    setTimeout(() => void sweep(), 5_000)
    setInterval(() => void sweep(), INBOX_SWEEP_INTERVAL_MS)
    console.log('[inbox] resident sweep on')
}

/**
 * D175：快照正文索引涓流（常驻）。
 * 启动即跑 + 每 2 分钟；查询路径不读文件。无快照时不启动解析线程。
 */
export function startSnapshotTextIndex(store: Store, registry?: Registry): void {
    // 每轮一个帐号一批，剩余积压放队尾。上传只发信号，定时补扫负责失败重试和重启恢复。
    const queue = new Set<string>()
    let running = false
    const drain = async () => {
        const uid = queue.values().next().value
        if (!uid) {
            running = false
            return
        }
        queue.delete(uid)
        try {
            const r = await withLibraryWriteScope(() => runAsUser(uid, () => processSnapshotIndexBatch(store)), true)
            if (r.processed)
                console.log(`[snapshot-index] processed=${r.processed} ready=${r.ready} failed=${r.failed}`)
            if (r.processed === SNAPSHOT_INDEX_BATCH && r.ready) queue.add(uid)
        } catch (err) {
            console.error('[snapshot-index] sweep failed:', String(err))
        } finally {
            setImmediate(() => void drain())
        }
    }
    const schedule = (uid: string) => {
        queue.add(uid)
        if (!running) {
            running = true
            setImmediate(() => void drain())
        }
    }
    store.onSnapshotQueued = () => schedule(currentUserId())
    const sweep = () => {
        for (const uid of registry?.listUserIds() ?? ['self']) schedule(uid)
    }
    setImmediate(sweep)
    setInterval(sweep, 120_000)
}

/**
 * D127：每日全实例备份（启动补跑 + 每小时检查）。
 * 失败不抛出：写日志，下一小时重试；备份成功才产生日期目录，latestBackupDay 即「今天已备」。
 */
export function startBackupJob(deps: BackupDeps): void {
    let running = false
    const tick = async (): Promise<void> => {
        if (running) return
        running = true
        try {
            const day = new Date().toISOString().slice(0, 10)
            if (latestBackupDay(deps.dataDir) === day) return
            const r = await runBackup(deps)
            if (r.files.length > 0) {
                console.log(`[backup] ${r.day}: ${r.files.length} db(s), pruned ${r.pruned.length}`)
            }
            if (r.failed.length > 0) {
                console.error('[backup] failed:', JSON.stringify(r.failed))
            }
        } catch (err) {
            console.error('[backup] run failed:', String(err).slice(0, 240))
        } finally {
            running = false
        }
    }
    void tick()
    const t = setInterval(() => void tick(), 60 * 60_000)
    if (typeof t.unref === 'function') t.unref()
}


/**
 * D213：分析日汇总与结算（启动 + 每日一次；幂等可重跑）。
 * D217：云端在日任务后向运营端推送周期聚合；自建整段跳过。
 */
export function startAnalyticsJob(
    store: Store,
    registry?: Registry,
    opts: { ops?: OpsTransport; instanceId?: string; dataDir?: string } = {},
): void {
    if (!analyticsProductCollectionAllowed()) {
        console.log('[analytics] skipped on selfhosted (D217)')
        return
    }
    const kick = (): void => {
        for (const uid of registry ? registry.listUserIds() : ['self']) {
            runAsUser(uid, () => {
                try {
                    const r = runAnalyticsDailyJob(store, { includeOldest: true })
                    trackFeatureDailySnapshot(store)
                    if (r.rolledUp.length > 0 || r.settled > 0) {
                        console.log(`[analytics] settled ${r.settled}, rolled up ${r.rolledUp.length} day(s)`)
                    }
                } catch (err) {
                    console.error('[analytics] daily job failed:', String(err).slice(0, 160))
                }
            })
        }
        if (opts.ops && opts.instanceId && opts.dataDir && registry) {
            void pushAnalyticsRollupToOps({
                store,
                registry,
                dataDir: opts.dataDir,
                instanceId: opts.instanceId,
                ops: opts.ops,
            })
                .then(r => {
                    if (r.skipped) console.log(`[analytics] ops push skipped: ${r.reason}`)
                    else console.log(`[analytics] ops push ok rollupId=${r.ack?.rollupId}`)
                })
                .catch(err => console.error('[analytics] ops push failed:', String(err).slice(0, 200)))
        }
    }
    kick()
    setInterval(kick, 86400_000)
}

/** D245：云端存量书签补报基础网址。自建直接跳过。 */
export function startBaseUrlReportSweep(
    store: Store,
    pipeline: Pipeline,
    registry: Registry | undefined,
    opts: { cloud: boolean; ops?: OpsTransport },
): void {
    if (!opts.cloud || !registry) {
        console.log('[base-url] skipped on selfhosted (D245)')
        return
    }
    let running = false
    const kick = (): void => {
        if (running) return
        running = true
        void sweepBaseUrlReports({
            cloud: true,
            store,
            pipeline,
            ops: opts.ops,
            registry,
        })
            .then(n => {
                if (n > 0) console.log(`[base-url] swept ${n} hosts`)
            })
            .catch(err => console.error('[base-url] sweep failed:', String(err).slice(0, 200)))
            .finally(() => {
                running = false
            })
    }
    kick()
    setInterval(kick, 30 * 60_000)
}

/**
 * 书签图标常驻补扫：启动稍后跑，之后每 30 秒最多 4 个站点。
 * 不挂维护开关。隐私判定与出站守卫在 sweepFavicons 内执行。
 */
export const FAVICON_SWEEP_INTERVAL_MS = 30_000

export function startFaviconSweep(
    store: Store,
    pipeline: Pipeline,
    registry?: Registry,
    guardConfig: FetchGuardConfig = fetchGuardConfigFromEnv(),
): void {
    let running = false
    const sweep = async (): Promise<void> => {
        if (running) return
        running = true
        try {
            const users = registry ? registry.listUserIds() : ['self']
            for (const uid of users) {
                await runAsUser(uid, async () => {
                    try {
                        assertLibraryWriteAllowed(store.db)
                        const filled = await sweepFavicons({ store, pipeline, guardConfig }, FAVICON_SWEEP_BATCH)
                        if (filled > 0) console.log(`[favicon] sweep filled ${filled} hosts`)
                    } catch (err) {
                        console.error('[favicon] sweep failed:', String(err))
                    }
                })
            }
        } finally {
            running = false
        }
    }
    setTimeout(() => void sweep(), 5_000)
    setInterval(() => void sweep(), FAVICON_SWEEP_INTERVAL_MS)
    console.log('[favicon] resident sweep on')
}
