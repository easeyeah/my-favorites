/**
 * 维护：失效检测后台任务（启动 / 快照 / 软停止，D105）、查重扫描、历史报告、体检 JSON。
 * 检测生命周期归属库里而非连接——切换页签 / 关闭管理台 / 进程重启都不中断。
 */
import type { Hono } from "hono";
import type { RouteContext } from "./context";

export function mountMaintenance(api: Hono, ctx: RouteContext): void {
  const { store, maintenance, linkTasks } = ctx;

  // ---------- F5 维护（死链/查重/周报/体检） ----------
  /**
   * D105 死链检测后台任务：立即返回任务快照，检测在服务端继续跑——
   * 切换页签/关闭管理台/进程重启都不中断（重启后 startResumer 按同一待检判据续跑）。
   * 范围跟随左侧选中目录：body.folderId = 目录子树；缺省 = 全部书签。
   * 已有活动任务时幂等返回同一任务（created=false），不并行开第二路。
   */
  api.post("/maintenance/links/run", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { folderId?: string | null };
    const folderId = body.folderId || null;
    let scopeLabel = "全部书签";
    if (folderId) {
      const f = store.getFolder(folderId);
      if (!f) return c.json({ error: "folder_not_found" }, 404);
      scopeLabel = f.name;
    }
    const r = linkTasks.start(folderId, scopeLabel);
    return c.json({ task: r.task, created: r.created, existing: r.existing }, r.created ? 202 : 200);
  });

  /** D105 任务快照 + 最近检测明细（进度 UI 轮询此端点；不再依赖常连接） */
  api.get("/maintenance/links/status", (c) => c.json(linkTasks.status()));

  /** D105 软停止：在途批次完成后收尾；已检条目与计数保留 */
  api.post("/maintenance/links/stop", (c) => c.json(linkTasks.stop()));

  /**
   * D108：「失效」页摘要——数字一律实时（与下方列表同口径同范围），检测报告只提供「上次何时检了多少」。
   * 曾直接展示报告里的计数：报告是时点快照，书签被归档/删除后数字不变，页面写着
   * 「打不开 63 条——都列在下方」而下方一条都没有。
   */
  api.get("/maintenance/links/summary", (c) => {
    const folderId = c.req.query("folderId") || undefined;
    const report = store.latestReport("link_check");
    const findings = (report?.findings ?? null) as { checked?: number } | null;
    return c.json({
      ...store.countInvalid(folderId),
      lastCheck: report ? { at: report.created_at, checked: findings?.checked ?? 0 } : null,
      // 归档建议同样取实时（两年前收藏且非置顶）——报告快照里的候选在归档后不会消失，再点即全部 404
      archiveCandidates: store.archiveCandidates(),
    });
  });

  api.post("/maintenance/duplicates/run", (c) => c.json(maintenance.runDuplicateScan()));

  api.get("/maintenance/report/latest", (c) => {
    const type = c.req.query("type") ?? "link_check";
    const report = store.latestReport(type);
    if (!report) return c.json({ error: "no_report_yet" }, 404);
    return c.json(report);
  });

  api.get("/maintenance/reports", (c) => c.json(store.listReports(c.req.query("type"))));

  // D21（2026-11-18）：删除公开体检报告 HTML 获客页——该功能服务于官方云 SaaS 的
  // 传播裂变设想，在 D15 自建端形态下无获客目标，且无鉴权暴露统计、误导管理台用户。
  // JSON 数据端点保留（/api/v1/health-report，管理台概览数据源）。云端阶段如需落地页重新设计。
  api.get("/health-report", (c) => c.json(maintenance.healthReport()));
}
