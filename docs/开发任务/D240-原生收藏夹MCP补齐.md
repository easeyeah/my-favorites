# D240 · 原生收藏夹 MCP 补齐

把书签库 MCP 补齐到浏览器原生收藏夹 MCP 的工具面：按目录列出、建目录、改、移；删除只出建议，由用户在管理台确认。

设计依据：[专题/D240-原生收藏夹MCP补齐](../功能设计文档/专题/D240-原生收藏夹MCP补齐.md)。

## 范围

- 新增 `bookmarks_list`：按目录列出直接子书签，收藏夹顺序，分页。
- 新增 `folders_create` / `folders_update` / `folders_move`。
- 新增 `bookmarks_update` / `bookmarks_move`。
- 新增 `bookmarks_remove` / `folders_remove`：只写入待确认删除清单。
- 管理台 MCP 页展示待确认删除，可确认或取消。
- 上述移动、改名、建目录写入可撤销版本。
- 同步开启后，已确认的变更经既有变更日志写回浏览器。

不在范围：Chrome 旁路、DevTools MCP、去重/失效/导入导出、语义检索。理由见设计稿。

## 验收

1. `tools/list` 含既有九工具 + 本任务新工具。
2. `bookmarks_list` 只返回指定目录的直接非私密书签。
3. `folders_create` 能在指定父目录下建目录，版本历史可撤销空目录。
4. `bookmarks_update` 可改标题和 URL；URL 冲突返回失败。
5. `bookmarks_move` / `folders_move` 生效且可撤销。
6. `bookmarks_remove` / `folders_remove` 不删除数据，只产生待确认项。
7. 管理台确认后才真正删除；取消后清单去掉且数据仍在。
8. MCP 令牌不能调用确认删除接口。
9. 私密书签不能被改、移、列入删除建议。
10. 系统收纳盒不能改名、搬家、删除。
11. 既有检索、收藏、资料工具行为保持不变。

## 实施记录

- 在既有 `POST /api/v1/mcp` 上补齐 `bookmarks_list`、`folders_create` / `update` / `move`、`bookmarks_update` / `move`、`bookmarks_remove` / `folders_remove`。`bookmarks_add` 可传 `folder_id`。
- 移动、改名、建目录、编辑写入 `organize_version`；回滚补上 `rename` / `updateBookmark` / `moveFolder`。
- 删除只写入偏好 `mcp_pending_deletes`。管理台「能力 → MCP」确认后才调用既有删除内核。MCP 令牌访问确认接口返回 403。
- 私密书签不能改、移、列入删除建议；含私密书签的目录不能建议删除。系统收纳盒不能改名、搬家、删除。
- 验证：`pnpm -r typecheck` 通过。`mcp.test.ts` 9 项、`mcp-library-d240.test.ts` 7 项、`mcp-token.test.ts` 2 项通过。`pnpm --filter @mf/web test` 103 项通过。Playwright `web-capture.spec.ts` 3 项通过。`pnpm test` 仍有 D217 留下的 5 项旧分析断言失败，与本次无关。
- 收尾：`pnpm --filter @mf/web build` 后 `docker restart my-favorites-server`。healthz 正常，启动日志无报错，无新迁移（仍为 v44）。界面产物 `index-CUpSlvR6.js` 与容器下发一致。`?mock#capabilities/mcp` 已核对十七工具、待确认删除的取消与确认。真实实例需登录，未伪造令牌调用 MCP。`node scripts/check-public-boundary.mjs` 通过。
