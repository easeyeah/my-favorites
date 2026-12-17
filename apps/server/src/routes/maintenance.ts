/**
 * 维护：失效检测后台任务（启动 / 快照 / 软停止，D105）、重复书签实时视图、历史报告、体检 JSON。
 * 检测生命周期归属库里而非连接——切换页签 / 关闭管理台 / 进程重启都不中断。
 * 报告快照只回答「上次何时检了多少」这类历史事实；可操作的清单与计数一律实时（失效见 links/summary，重复见 duplicates）。
 */
import type { Hono } from 'hono'
import type { RouteContext } from './context'
import { trackFeatureUsed } from '../services/analytics'

/** 已退役的报告类型：旧快照行还躺在存量库里，再被当作现状读取就是缺陷——明确拒绝并指向替代端点 */
const RETIRED_REPORT_TYPES: Record<string, string> = {
    duplicate_scan: '重复书签每次请求实时计算，请改用 GET /maintenance/duplicates',
}

export function mountMaintenance(api: Hono, ctx: RouteContext): void {
    const { store, maintenance, linkTasks } = ctx

    // ---------- F5 维护（死链/查重/周报/体检） ----------
    /**
     * D105 死链检测后台任务：立即返回任务快照，检测在服务端继续跑——
     * 切换页签/关闭管理台/进程重启都不中断（重启后 startResumer 按同一待检判据续跑）。
     * 范围跟随左侧选中目录：body.folderId = 目录子树；缺省 = 全部书签。
     * 已有活动任务时幂等返回同一任务（created=false），不并行开第二路。
     */
    api.post('/maintenance/links/run', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { folderId?: string | null }
        const folderId = body.folderId || null
        let scopeLabel = '全部书签'
        if (folderId) {
            const f = store.getFolder(folderId)
            if (!f) return c.json({ error: 'folder_not_found' }, 404)
            scopeLabel = f.name
        }
        const r = linkTasks.start(folderId, scopeLabel)
        return c.json({ task: r.task, created: r.created, existing: r.existing }, r.created ? 202 : 200)
    })

    /** D105 任务快照 + 最近检测明细（进度 UI 轮询此端点；不再依赖常连接） */
    api.get('/maintenance/links/status', c => c.json(linkTasks.status()))

    /** D105 软停止：在途批次完成后收尾；已检条目与计数保留 */
    api.post('/maintenance/links/stop', c => c.json(linkTasks.stop()))

    /**
     * D108：「失效」页摘要——数字一律实时（与下方列表同口径同范围），检测报告只提供「上次何时检了多少」。
     * 曾直接展示报告里的计数：报告是时点快照，书签被归档/删除后数字不变，页面写着
     * 「打不开 63 条——都列在下方」而下方一条都没有。
     */
    api.get('/maintenance/links/summary', c => {
        const folderId = c.req.query('folderId') || undefined
        const report = store.latestReport('link_check')
        const findings = (report?.findings ?? null) as { checked?: number } | null
        return c.json({
            ...store.countInvalid(folderId),
            lastCheck: report ? { at: report.created_at, checked: findings?.checked ?? 0 } : null,
            // 归档建议同样取实时（两年前收藏且非置顶）——报告快照里的候选在归档后不会消失，再点即全部 404
            archiveCandidates: store.archiveCandidates(),
        })
    })

    /**
     * 重复书签实时视图（D109）：每次请求现算，「重复」页签与「合并全部」共用 store.duplicateSuggestions——
     * 页签列什么、合并就合什么。此前页签读落库的 duplicate_scan 报告快照，而全仓没有任何入口重新生成它：
     * 真实实例的快照停在 12 天前，合并后页签纹丝不动、新进的重复永远不出现。
     * 查重是纯内存计算（全库一次 SELECT + 分组），没有值得缓存的扫描成本，不落快照。
     */
    api.get('/maintenance/duplicates', c => {
        const suggestions = store.duplicateSuggestions()
        return c.json({ groups: suggestions.length, suggestions })
    })

    api.get('/maintenance/report/latest', c => {
        const type = c.req.query('type') ?? 'link_check'
        const retired = RETIRED_REPORT_TYPES[type]
        if (retired) return c.json({ error: 'report_type_retired', hint: retired }, 410)
        const report = store.latestReport(type)
        if (!report) return c.json({ error: 'no_report_yet' }, 404)
        return c.json(report)
    })

    api.get('/maintenance/reports', c => c.json(store.listReports(c.req.query('type'))))

    // D21（2026-11-18）：删除公开体检报告 HTML 获客页——该功能服务于官方云 SaaS 的
    // 传播裂变设想，在 D15 自建端形态下无获客目标，且无鉴权暴露统计、误导管理台用户。
    // JSON 数据端点保留（/api/v1/health-report，管理台概览数据源）。云端阶段如需落地页重新设计。
    api.get('/health-report', c => c.json(maintenance.healthReport()))
}
