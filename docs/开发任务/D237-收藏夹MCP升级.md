# D237 · 收藏夹 MCP 升级

把现有 `POST /api/v1/mcp` 升级成可供 Claude / Cursor 使用的收藏夹 MCP。AI 能看到目录树、最近书签和浏览器同步是否开启；接入使用专用长期令牌；协议与传输补齐到当前客户端常用口径。写操作仍只允许新增收藏。

设计依据：[专题/D237-收藏夹MCP升级](../功能设计文档/专题/D237-收藏夹MCP升级.md)。

## 范围

- 新增工具：`folders_list`、`bookmarks_recent`、`library_status`。
- 协议协商加入 `2025-11-25`，不受支持时回退到服务端最新版本。
- `GET /api/v1/mcp` 明确返回 405。
- 签发、查看状态、撤销专用 MCP 令牌：不过期、仅能访问 MCP 端点；登录会话令牌继续可用于 MCP，保持旧配置可用。
- 「撤销其他会话」不撤销 MCP 令牌；账号会话列表不把 MCP 令牌当成登录会话。
- 管理台「能力 → MCP」改为签发专用令牌并复制接入配置；列出新工具。
- 私密书签继续永不进入 MCP。删除、移动、改标题不进 MCP。

不在范围：语义检索、OAuth、stdio 本地包、直接操作 `chrome.bookmarks` 的旁路 MCP、MCP 内整理/删除。理由见设计稿。

## 验收

1. `tools/list` 含原六工具 + `folders_list` / `bookmarks_recent` / `library_status`。
2. `folders_list` 返回目录路径、收纳盒标记与不含私密的计数。
3. `bookmarks_recent` 按收藏时间返回非私密书签摘要。
4. `library_status` 报告书签/目录/资料计数，以及是否有设备开启双向同步。
5. `initialize` 接受 `2025-11-25`；未知版本回退 `2025-11-25`。
6. 已鉴权的 `GET /api/v1/mcp` 返回 405。
7. 登录后可签发 MCP 令牌；该令牌能调 MCP，不能调 `/bookmarks` 等其他 API。
8. 重新签发会使旧 MCP 令牌失效；撤销后立即 401。
9. 登录会话令牌仍可调用 MCP。
10. 撤销其他会话后 MCP 令牌仍有效。
11. 管理台 MCP 页可签发令牌、复制配置，并不再把当前登录令牌写进示例。
12. 既有 `bookmarks_add` / `search` / `get` 与资料三工具行为保持不变。

## 实施记录

2026-12-19

- 在既有 `POST /api/v1/mcp` 上增加 `folders_list`、`bookmarks_recent`、`library_status`；协议协商加入 `2025-11-25`，未知版本回退到该版本；`GET /api/v1/mcp` 返回 405。
- 专用 MCP 令牌复用 `tokens` 表：标签 `mcp`、不过期、仅能访问 `/mcp`。管理台「能力 → MCP」签发 / 重新签发 / 撤销；配置示例只在刚签发后带该令牌。账号会话列表排除 MCP 令牌，「撤销其他会话」保留它。登录会话令牌仍可调用 MCP。
- `?mock` 演示态按已进入管理台处理，可签发演示令牌。
- 验证：`pnpm -r typecheck` 通过。`apps/server/test/materials/mcp.test.ts` 9 项、`apps/server/test/security/mcp-token.test.ts` 2 项通过。`pnpm test` 仍有 D217 留下的 5 项旧分析断言失败，与本次无关。Playwright `web-capture.spec.ts` 3 项通过，含新三工具。`?mock#capabilities/mcp` 已在浏览器走完签发、重新签发、撤销；账号页会话列表未把 MCP 令牌当成登录会话。
- 容器：`pnpm --filter @mf/web build` 与 `docker restart my-favorites-server` 已成对完成。healthz 正常，进程为刚启动，启动日志无报错、无迁移。界面产物 `index-BI6lCcBq.js` 与实例下发一致。未登录访问 `/api/v1/mcp` 与 `/api/v1/auth/mcp-token` 均为 401。未在真实实例上用管理员密码登录签发令牌。
- 请刷新管理台页面。
