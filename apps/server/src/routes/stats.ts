/**
 * 统计与埋点：事件上报 / 汇总、库概览（/stats）。
 */
import type { Hono } from "hono";
import type { RouteContext } from "./context";

export function mountStats(api: Hono, ctx: RouteContext): void {
  const { store } = ctx;

  // ---------- 埋点 ----------
  api.post("/analytics/events", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      events?: Array<{ name: string; props?: unknown }>;
    };
    if (!Array.isArray(body.events)) return c.json({ error: "invalid_request" }, 400);
    const recorded = store.recordEvents(body.events);
    return c.json({ recorded });
  });

  api.get("/analytics/summary", (c) => {
    const names = [
      "bookmark_saved",
      "install",
      "import_completed",
      "stage1_result_viewed",
      "diff_accepted", // 旧确认流事件（D27 前历史数据，仅保留统计）
      "organize_applied", // D27：整理直接生效（替代 diff_accepted）
      "nav_generated",
      "ntp_enabled",
      "inbox_auto_sorted",
      "snapshot_created",
      "weekly_report_clicked",
    ];
    return c.json(Object.fromEntries(names.map((n) => [n, store.countEvents(n)])));
  });

  // ---------- stats ----------
  api.get("/stats", (c) => {
    const counts = store.countBookmarks();
    return c.json({
      ...counts,
      folders: store.listFolders().length,
      navSites: store.navSites().length,
    });
  });
}
