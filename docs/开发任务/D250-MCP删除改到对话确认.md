# D250 · MCP 删除改到对话确认

MCP 删除仍须用户确认，确认改在 Agent 对话里完成。管理台「能力 → MCP」去掉待确认删除。AI 不能在用户确认前直接删库。

设计依据：[专题/D250-MCP删除改到对话确认](../功能设计文档/专题/D250-MCP删除改到对话确认.md)。

## 范围

- `bookmarks_remove` / `folders_remove` 仍只写入待确认清单。
- 新增 `deletes_pending` / `deletes_confirm` / `deletes_dismiss`。
- 用户在当前对话明确确认后，Agent 才调用 `deletes_confirm`。
- 管理台 MCP 页去掉待确认删除列表、确认和取消。
- 撤掉仅给管理台用的 `/mcp/pending-deletes` 路由。
- 存量待确认项保留，可在对话里继续确认或取消。

不在范围：管理台书签库亲手删除的二次确认、无确认直接删除、Chrome 旁路、stdio 包。

## 验收

1. `tools/list` 含既有十七工具 + `deletes_pending` / `deletes_confirm` / `deletes_dismiss`。
2. `bookmarks_remove` / `folders_remove` 后数据仍在。
3. 未确认前 `deletes_pending` 能列出待确认项。
4. `deletes_confirm` 后才真正删除；同步开启时写回浏览器。
5. `deletes_dismiss` 后清单去掉且数据仍在。
6. 管理台 MCP 页不再出现待确认删除。
7. `/mcp/pending-deletes` 不再提供。
8. 私密书签、含私密子树、系统收纳盒仍不能删。
9. MCP 令牌仍不能访问 `/mcp` 以外的 `/api/v1` 路径。

## 实施记录

2026-12-20

- MCP 新增 `deletes_pending` / `deletes_confirm` / `deletes_dismiss`。`bookmarks_remove` / `folders_remove` 仍只入待确认清单。工具说明和 `initialize.instructions` 写明：未得到用户本轮明确确认，禁止调用 `deletes_confirm`。
- 管理台 MCP 页去掉待确认删除。撤掉 `/api/v1/mcp/pending-deletes`。演示态同步去掉。
- 验证：`pnpm -r typecheck` 通过。`mcp.test.ts` 9 项、`mcp-library-d240.test.ts` 7 项、`mcp-token.test.ts` 2 项通过。`pnpm --filter @mf/web test` 103 项通过。`pnpm test` 仍有 D217 留下的 5 项旧分析断言失败，与本次无关。`?mock#capabilities/mcp` 已核对二十工具、无待确认删除区块、文案改为对话确认。
- 容器：`pnpm --filter @mf/web build` 与 `docker restart my-favorites-server` 已成对完成。`127.0.0.1:3000/healthz` 正常，进程为刚启动，启动日志无报错、无迁移。界面产物 `index-W93kF5Cn.js` 与实例下发一致。真实实例 `tools/list` 返回 20 个工具。第二实例未运行。
- 请刷新管理台。Cursor 若仍只看到旧工具，重新加载 my-favorites MCP。
