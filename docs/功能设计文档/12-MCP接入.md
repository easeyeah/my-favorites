# MCP 接入 · 功能文档

> 状态：✅（产品.md F2.9；关联决策 D64、D66、D65、D61、D143、D237、**D240**）｜ 本文档从代码反向整理（2026-12-01，2026-12-11 D143 回写，2026-12-19 D237 / D240 回写），描述当前真实实现；设计定位见关联决策
> 范围：`apps/server/src/services/materials/mcp.ts`、`mcp-library.ts`、`apps/server/src/routes/materials.ts`（`POST/GET /mcp` 与待确认删除）、`apps/server/src/routes/auth.ts`（MCP 令牌）、`apps/web/src/components/settings/mcp-card.tsx`（`McpCard`）
> 一句话：把书签库与资料库经一个无状态 MCP 端点（`POST /api/v1/mcp`，Streamable HTTP JSON 模式）开放给 Claude / Cursor 等 AI 客户端——工具面覆盖原生收藏夹的列出、建目录、改、移，删除只出建议；AI 是收藏库的一等消费者（D64）。
> 前置阅读：[11-资料库.md](11-资料库.md)、[../产品.md](../产品.md) F2.9、[../技术方案.md](../技术方案.md) §5.3 `/mcp` 行、[18-账号鉴权与系统管理.md](18-账号鉴权与系统管理.md)

## 1. 功能概述

### 1.1 用户场景

| 场景 | 用户动作 | 系统结果 |
|---|---|---|
| 让 AI 使用收藏夹 | 在「能力 → MCP」签发专用令牌，配进 Claude/Cursor | AI 可列目录、按目录列出书签、检索、改、移、建目录、代为收藏 |
| 「把这条挪到前端」 | AI 调 `bookmarks_move` | 书签移动并写入可撤销版本 |
| 「删掉这个目录」 | AI 调 `folders_remove` | 只生成待确认清单；用户在 MCP 页确认后才删除 |
| 「浏览器收藏夹会不会跟着变」 | AI 调 `library_status` | 报告是否有设备开启双向同步 |
| 「找一下关于 React 的文章」 | AI 调 `materials_search` | 摘要级列表，需要全文再 `materials_get` |

### 1.2 入口

| 端 | 入口 | 代码锚点 |
|---|---|---|
| AI 客户端 | `POST /api/v1/mcp`（JSON-RPC 2.0）；`GET` 回 405 | `routes/materials.ts` → `handleMcpRequest` / `handleMcpGet` |
| 管理台 | 能力 →「MCP 接入」（`#capabilities/mcp`）：端点 / 工具 / 待确认删除 / 签发专用令牌 / 配置示例 | `mcp-card.tsx` `McpCard` |
| 令牌 | `GET/POST/DELETE /api/v1/auth/mcp-token` | `routes/auth.ts` |
| 确认删除 | `GET /mcp/pending-deletes`、`POST .../confirm`、`POST .../dismiss` | 仅登录会话；MCP 令牌 403 |

### 1.3 功能点清单与状态

| 功能点 | 状态 | 一句话说明 |
|---|---|---|
| Streamable HTTP 单端点 JSON 模式 | ✅ | `application/json` 应答；无状态不派 `Mcp-Session-Id` |
| `initialize` 协议版本协商 | ✅ | 支持 `2025-03-26` / `2025-06-18` / `2025-11-25`；不受支持回退 `2025-11-25` |
| 通知（无 id）→ 202 空体 | ✅ | 一切无 id 请求不回 JSON-RPC 应答体 |
| `tools/list` 十七工具 | ✅ | D237 九工具 + D240 列出/改/移/建目录/删除建议 |
| `tools/call` 失败回 `isError` | ✅ | 不用协议错误 |
| 专用 MCP 令牌 | ✅ | 标签 `mcp`、不过期、仅能访问 `/mcp`；登录会话令牌仍可调 MCP |
| 待确认删除 | ✅ | MCP 删除建议写入偏好 `mcp_pending_deletes`；管理台确认后走既有删除内核 |
| GET SSE 流 | ✅ | `GET /api/v1/mcp` 返回 405，`Allow: POST` |
| 资源 / 提示 / listChanged | 📋 | 未实现 |

## 2. 行为规格（按代码实现）

### 2.1 传输与鉴权

- **传输**：`POST /api/v1/mcp` 收 JSON-RPC 2.0，以 `application/json` 应答。`GET` 返回 405。
- **鉴权**：随 `/api/v1` 中间件。登录会话令牌与 MCP 令牌都可调用 MCP。MCP 令牌访问其他 `/api/v1` 路径（含待确认删除）返回 403 `mcp_token_scope`。
- **可见性**：私密书签永不返回，也不能被 MCP 改、移、列入删除建议。含私密书签的目录不能建议删除。`folders_list` 计数排除私密。

### 2.2 JSON-RPC 方法分派

| 请求 | 响应 | 说明 |
|---|---|---|
| body 非 JSON / `method` 非字符串 | HTTP 400 | `invalid request` |
| `id` 缺失或 null | HTTP 202 空体 | 通知 |
| `initialize` | 协议版本 + tools 能力 + `serverInfo.name=my-favorites` | 未知版本回退 `2025-11-25` |
| `tools/list` | 十七工具 | 各带 `inputSchema` |
| `tools/call` | 成功 JSON 文本；失败 `isError:true` | 见 §2.3 |
| 其他 method | HTTP 405 / -32601 | 未知方法 |

### 2.3 工具

| 工具 | 输入 | 行为与返回 |
|---|---|---|
| `library_status` | 无 | `{bookmarks, folders, materials, browser_sync:{enabled, devices, note}}` |
| `folders_list` | 无 | `{count, folders:[{id,name,path,parent_id,is_inbox,direct_count,total_count}]}` |
| `bookmarks_list` | `folder_id` 或唯一 `folder`；`limit`/`offset` | 指定目录直接子书签，收藏夹顺序，默认 50、最大 200 |
| `bookmarks_recent` | `limit`? | 按 `added_at` 倒序的非私密书签摘要 + `total` |
| `bookmarks_search` | `q`? `folder`? `status`? `limit`? | 元数据检索，不含正文 |
| `bookmarks_get` | `id` | 详情 + 已存全文；私密 not_found |
| `bookmarks_add` | `url` 必填；`folder` / `folder_id` 可空 | 与 `POST /bookmarks` 同一创建内核 |
| `bookmarks_update` | `id`；`title`/`url`/`description` | 改标题、URL、备注；URL 冲突失败；写可撤销版本 |
| `bookmarks_move` | `id` 或 `ids`；目标目录 | 批量移动内核；写可撤销版本 |
| `bookmarks_remove` | `id` 或 `ids` | 只入待确认清单，`deleted:false` |
| `folders_create` | `name`；父目录可空 | 建目录；写可撤销版本 |
| `folders_update` | 目录 + 新 `name` | 重命名；收纳盒拒绝；写可撤销版本 |
| `folders_move` | 目录 + 新父目录（`parent_id:null` 为根级） | 搬家；收纳盒拒绝；写可撤销版本 |
| `folders_remove` | 目录 | 只入待确认清单；收纳盒与含私密子树拒绝 |
| `materials_search` | `q`/`type`/`tag`/`category`/`limit` | 资料摘要级 |
| `materials_get` | `id` | 资料详情 + 全文 |
| `materials_recent` | `limit`? | 最近资料 + 类型计数 |

检索类 `limit` 默认 10、最大 50。写工具走既有权益写闸 `mcp.bookmarks_add`。

删除确认后调用 `deleteBookmark` / `deleteFolderTree`。同步开启时经既有变更日志写回浏览器。

## 3. 交互设计（能力 → MCP 接入）

| 区块 | 规格 |
|---|---|
| 定位说明 | 说明 AI 可查看目录、列出、改、移、收藏、阅读全文；删除须本页确认；浏览器收藏夹是否跟着变取决于双向同步 |
| 端点 | `${cfg.serverUrl}/api/v1/mcp` + 复制 |
| 可用工具 | 十七行列表 |
| 待确认删除 | 行式列表：标题、类型/路径、确认删除、取消；默认每页 10 条页码分页 |
| 鉴权 | 已登录可签发 / 重新签发 / 撤销 MCP 令牌；原值只在签发后显示一次。未登录指路先登录 |
| 接入步骤 | 签发令牌 → 复制配置 → 粘贴到客户端 |
| 配置示例 | 仅在刚签发后带 MCP 令牌；不再写入当前登录会话令牌 |
| 隐私说明 | 私密书签 MCP 侧零暴露 |

账号页「登录会话」列表排除 `label=mcp` 的令牌。「撤销其他会话」保留 MCP 令牌。

## 4. 接口与数据

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/mcp` | JSON-RPC |
| GET | `/api/v1/mcp` | 405 |
| GET | `/api/v1/mcp/pending-deletes` | 待确认删除清单 |
| POST | `/api/v1/mcp/pending-deletes/:id/confirm` | 确认后真正删除 |
| POST | `/api/v1/mcp/pending-deletes/:id/dismiss` | 取消建议，数据不动 |
| GET/POST/DELETE | `/api/v1/auth/mcp-token` | 查看状态 / 签发（轮换） / 撤销 |

不新增表。待确认删除存在偏好键 `mcp_pending_deletes`，上限 100 条。MCP 令牌写入既有 `tokens`，`label='mcp'`，`expires_at` 为空。

版本动作新增可撤销类型：`rename`、`updateBookmark`、`moveFolder`。`createFolder` 与书签 `move` 复用既有回滚。

## 5. 异步、性能与红线

- 读工具同步 SQLite；写工具同步落库，抓取/归位异步。
- 私密永不进 MCP。
- 删除永不自动执行：MCP 只出建议，确认入口在管理台。
- AI 产生的移动、改名、建目录、编辑写入 `organize_version`，版本历史可撤销。
- 系统收纳盒不可改名、搬家、删除。
- MCP 令牌不能签发新令牌，也不能确认删除或调用管理台其他 API。

## 6. 已知差异与限制

1. `materials_get` 仍依赖「私密永不入库」的入库不变量。
2. 工具返回仍是纯文本 JSON。
3. `bookmarks_search` 的 `q` 不扫正文。
4. `?mock` 进入管理台后可演示签发 MCP 令牌与待确认删除，不模拟真实 MCP 协议。
5. 无语义检索、OAuth、stdio 包。
6. 不提供直接写 `chrome.bookmarks` 的旁路；浏览器侧变化依赖双向同步。

## 7. 测试与验收

| 文件 | 覆盖 |
|---|---|
| `apps/server/test/materials/mcp.test.ts` | 协议协商、GET 405、十七工具、资料检索与目录/最近/状态 |
| `apps/server/test/materials/mcp-library-d240.test.ts` | 按目录列出、建改移撤销、删除建议/确认/取消、私密与收纳盒 |
| `apps/server/test/security/mcp-token.test.ts` | 签发、范围限制、轮换、MCP 令牌不能确认删除 |
| `apps/server/test/inbox/web-capture-d143.test.ts` | 既有书签读写 |
| `apps/e2e/tests/web-capture.spec.ts` | add → search，并调用 folders_list / bookmarks_list / bookmarks_recent / library_status |

## 8. 关键决策索引

| D 编号 | 一句话结论 |
|---|---|
| D64 | MCP 是资料库对 AI 的一等出口 |
| D143 | MCP 升级为书签读写 |
| D237 | 收藏夹 MCP：目录/最近/同步状态、协议与 GET 405、专用长期令牌 |
| D240 | 补齐原生收藏夹工具面；删除须管理台确认 |

## 9. 代码地图

| 文件 | 职责 |
|---|---|
| `apps/server/src/services/materials/mcp.ts` | 工具清单、协议、GET 405 |
| `apps/server/src/services/materials/mcp-library.ts` | D240 列出/写工具与待确认删除 |
| `apps/server/src/routes/materials.ts` | `/mcp` 与待确认删除路由 |
| `apps/server/src/services/organize/organize.ts` | `rename` / `updateBookmark` / `moveFolder` 回滚 |
| `apps/server/src/routes/auth.ts` | MCP 令牌签发 |
| `apps/server/src/security/security.ts` | MCP 令牌范围闸 |
| `apps/server/src/db/registry.ts` | `MCP_TOKEN_LABEL` 与轮换 |
| `apps/web/src/components/settings/mcp-card.tsx` | 管理台接入页与待确认删除 |
