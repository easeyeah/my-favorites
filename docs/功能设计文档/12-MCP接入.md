# MCP 接入 · 功能文档

> 状态：✅（产品.md F2.9；关联决策 D64、D66、D65、D61、D143、D237、D240、D250、D251、**D270**）｜ 本文档从代码反向整理（2026-12-01，2026-12-11 D143 回写，2026-12-19 D237 / D240 回写，2026-12-20 D250 / D251 回写，2026-12-23 D270 回写），描述当前真实实现；设计定位见关联决策
> 范围：`apps/server/src/services/materials/mcp.ts`、`mcp-library.ts`、`apps/server/src/routes/materials.ts`（`POST/GET /mcp`）、`apps/server/src/routes/auth.ts`（MCP 令牌）、`apps/web/src/components/settings/mcp-card.tsx`（`McpCard`）、`apps/web/src/components/settings/mcp-guide.tsx`（`McpGuide`）
> 一句话：把书签库与资料库经一个无状态 MCP 端点（`POST /api/v1/mcp`，Streamable HTTP JSON 模式）开放给 Claude / Cursor 等 AI 客户端——工具面覆盖原生收藏夹的列出、建目录、改、移，删除只出建议并在当前对话确认后执行；也可显式转资料并导出资料 Markdown；AI 是收藏库的一等消费者（D64）。
> 前置阅读：[11-资料库.md](11-资料库.md)、[../产品.md](../产品.md) F2.9、[../技术方案.md](../技术方案.md) §5.3 `/mcp` 行、[18-账号鉴权与系统管理.md](18-账号鉴权与系统管理.md)

## 1. 功能概述

### 1.1 用户场景

| 场景 | 用户动作 | 系统结果 |
|---|---|---|
| 让 AI 使用收藏夹 | 在「能力 → MCP」签发专用令牌，配进 Claude/Cursor | AI 可列目录、按目录列出书签、检索、改、移、建目录、代为收藏 |
| 「把这条挪到前端」 | AI 调 `bookmarks_move` | 书签移动并写入可撤销版本 |
| 「删掉这个目录」 | AI 调 `folders_remove`，列出待删内容；用户在对话中确认后 AI 调 `deletes_confirm` | 确认前不删；确认后删除目录及其内容 |
| 「浏览器收藏夹会不会跟着变」 | AI 调 `library_status` | 报告是否有设备开启双向同步 |
| 「找一下关于 React 的文章」 | AI 调 `materials_search` | 摘要级列表，需要全文再 `materials_get` |
| 「把这篇教程转成资料」 | AI 调 `bookmarks_convert` | 走显式转资料内核，失败返回原因 |
| 「把资料导出备份」 | AI 调 `materials_export` | 返回与管理台同源的 Markdown |

### 1.2 入口

| 端 | 入口 | 代码锚点 |
|---|---|---|
| AI 客户端 | `POST /api/v1/mcp`（JSON-RPC 2.0）；`GET` 回 405 | `routes/materials.ts` → `handleMcpRequest` / `handleMcpGet` |
| 管理台 | 能力 →「MCP 接入」（`#capabilities/mcp`）：端点 / 签发专用令牌 / 配置示例 / 介绍入口 | `mcp-card.tsx` `McpCard` |
| 管理台 | MCP 介绍（`#capabilities/mcp-guide`）：能力说明、安全边界与二十二工具 | `mcp-guide.tsx` `McpGuide` |
| 令牌 | `GET/POST/DELETE /api/v1/auth/mcp-token` | `routes/auth.ts` |
| 确认删除 | MCP 工具 `deletes_pending` / `deletes_confirm` / `deletes_dismiss` | 用户在当前对话确认后才执行 |

### 1.3 功能点清单与状态

| 功能点 | 状态 | 一句话说明 |
|---|---|---|
| Streamable HTTP 单端点 JSON 模式 | ✅ | `application/json` 应答；无状态不派 `Mcp-Session-Id` |
| `initialize` 协议版本协商 | ✅ | 支持 `2025-03-26` / `2025-06-18` / `2025-11-25`；不受支持回退 `2025-11-25` |
| 通知（无 id）→ 202 空体 | ✅ | 一切无 id 请求不回 JSON-RPC 应答体 |
| `tools/list` 二十二工具 | ✅ | D237 九工具 + D240 列出/改/移/建目录/删除建议 + D250 对话确认删除 + D251 转资料与导出 |
| `tools/call` 失败回 `isError` | ✅ | 不用协议错误 |
| 专用 MCP 令牌 | ✅ | 标签 `mcp`、不过期、仅能访问 `/mcp`；登录会话令牌仍可调 MCP |
| 待确认删除 | ✅ | MCP 删除建议写入偏好 `mcp_pending_deletes`；用户在对话确认后走既有删除内核 |
| GET SSE 流 | ✅ | `GET /api/v1/mcp` 返回 405，`Allow: POST` |
| 资源 / 提示 / listChanged | 📋 | 未实现 |

## 2. 行为规格（按代码实现）

### 2.1 传输与鉴权

- **传输**：`POST /api/v1/mcp` 收 JSON-RPC 2.0，以 `application/json` 应答。`GET` 返回 405。
- **鉴权**：随 `/api/v1` 中间件。登录会话令牌与 MCP 令牌都可调用 MCP。MCP 令牌访问其他 `/api/v1` 路径返回 403 `mcp_token_scope`。
- **可见性**：私密书签永不返回，也不能被 MCP 改、移、列入删除建议。含私密书签的目录不能建议删除。`folders_list` 计数排除私密。

### 2.2 JSON-RPC 方法分派

| 请求 | 响应 | 说明 |
|---|---|---|
| body 非 JSON / `method` 非字符串 | HTTP 400 | `invalid request` |
| `id` 缺失或 null | HTTP 202 空体 | 通知 |
| `initialize` | 协议版本 + tools 能力 + `serverInfo.name=Favark` | 未知版本回退 `2025-11-25` |
| `tools/list` | 二十二工具 | 各带 `inputSchema` |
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
| `deletes_pending` | 无 | 当前待确认删除清单 |
| `deletes_confirm` | `id` 或 `ids` | 用户在当前对话确认后才应调用；执行既有删除内核 |
| `deletes_dismiss` | `id` 或 `ids` | 取消建议，数据不动 |
| `materials_search` | `q`/`type`/`tag`/`category`/`limit` | 资料摘要级 |
| `materials_get` | `id` | 资料详情 + 全文 |
| `materials_recent` | `limit`? | 最近资料 + 类型计数 |
| `bookmarks_convert` | `id` 或 `ids` | 显式转资料，单次最多 10 条；失败带原因 |
| `materials_export` | `id`/`ids` 或筛选 + `limit`/`offset` | Markdown 文本；单次最多 20 条；批量导出遵守 kbexport |

检索类 `limit` 默认 10、最大 50。写工具走既有权益写闸 `mcp.bookmarks_add`。`deletes_pending` 为只读。

删除确认后调用 `deleteBookmark` / `deleteFolderTree`。同步开启时经既有变更日志写回浏览器。

## 3. 交互设计（能力 → MCP 接入）

| 区块 | 规格 |
|---|---|
| 定位说明 | 说明 AI 可通过 MCP 使用收藏夹；删除须在 AI 对话中确认；浏览器收藏夹是否跟着变取决于双向同步。提供「查看 MCP 介绍」 |
| 端点 | `${cfg.serverUrl}/api/v1/mcp` + 复制 |
| 鉴权 | 已登录可签发 / 重新签发 / 撤销 MCP 令牌；原值只在签发后显示一次。未登录指路先登录 |
| 接入步骤 | 签发令牌 → 复制配置 → 粘贴到客户端 |
| 配置示例 | 仅在刚签发后带 MCP 令牌；不再写入当前登录会话令牌 |
| 隐私说明 | 私密书签 MCP 侧零暴露 |
| 介绍页 | `#capabilities/mcp-guide` 不进能力左栏；打开时仍高亮「MCP 接入」。按组说明能力与安全边界，并列出二十二工具。可返回接入页 |

账号页「登录会话」列表排除 `label=mcp` 的令牌。「撤销其他会话」保留 MCP 令牌。

## 4. 接口与数据

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/v1/mcp` | JSON-RPC |
| GET | `/api/v1/mcp` | 405 |
| GET/POST/DELETE | `/api/v1/auth/mcp-token` | 查看状态 / 签发（轮换） / 撤销 |

不新增表。待确认删除存在偏好键 `mcp_pending_deletes`，上限 100 条。MCP 令牌写入既有 `tokens`，`label='mcp'`，`expires_at` 为空。

版本动作新增可撤销类型：`rename`、`updateBookmark`、`moveFolder`。`createFolder` 与书签 `move` 复用既有回滚。

## 5. 异步、性能与红线

- 读工具同步 SQLite；写工具同步落库，抓取/归位异步。
- 私密永不进 MCP。
- 删除永不自动执行：MCP 只出建议，用户在当前对话确认后才执行。
- AI 产生的移动、改名、建目录、编辑写入 `organize_version`，版本历史可撤销。
- 系统收纳盒不可改名、搬家、删除。
- MCP 令牌不能签发新令牌，也不能调用管理台其他 API。未得到用户本轮明确确认，禁止调用 `deletes_confirm`。

## 6. 已知差异与限制

1. `materials_get` 仍依赖「私密永不入库」的入库不变量。
2. 工具返回仍是纯文本 JSON。
3. `bookmarks_search` 的 `q` 不扫正文。
4. `?mock` 进入管理台后可演示签发 MCP 令牌，不模拟真实 MCP 协议。
5. 无语义检索、OAuth、stdio 包。
6. 不提供直接写 `chrome.bookmarks` 的旁路；浏览器侧变化依赖双向同步。
7. 服务端无法验证用户是否在聊天里确认，确认闸靠两步工具和客户端遵守说明。

## 7. 测试与验收

| 文件 | 覆盖 |
|---|---|
| `apps/server/test/materials/mcp.test.ts` | 协议协商、GET 405、二十二工具、资料检索与目录/最近/状态 |
| `apps/server/test/materials/mcp-convert-export-d251.test.ts` | 显式转资料、幂等、私密拒绝、Markdown 导出、kbexport 批量闸 |
| `apps/server/test/materials/mcp-library-d240.test.ts` | 按目录列出、建改移撤销、删除建议/对话确认/取消、私密与收纳盒 |
| `apps/server/test/security/mcp-token.test.ts` | 签发、范围限制、轮换、MCP 令牌可列待确认删除、不能访问其他 API |
| `apps/server/test/inbox/web-capture-d143.test.ts` | 既有书签读写 |
| `apps/e2e/tests/web-capture.spec.ts` | add → search，并调用 folders_list / bookmarks_list / bookmarks_recent / library_status |
| `apps/web/src/components/settings/mcp-card.test.tsx` | 接入页不列工具；介绍页列出二十二工具并写明删除与私密边界 |
| `apps/web/src/lib/mcp-guide.test.ts` | 介绍页工具名与服务端二十二工具对齐 |
| `apps/web/src/pages/capabilities-nav.test.tsx` | MCP 介绍深链不进左栏，仍高亮 MCP 接入 |

## 8. 关键决策索引

| D 编号 | 一句话结论 |
|---|---|
| D64 | MCP 是资料库对 AI 的一等出口 |
| D143 | MCP 升级为书签读写 |
| D237 | 收藏夹 MCP：目录/最近/同步状态、协议与 GET 405、专用长期令牌 |
| D240 | 补齐原生收藏夹工具面；删除只出建议 |
| D250 | 删除确认改到当前对话；管理台不再确认 |
| D251 | MCP 显式转资料与资料 Markdown 导出 |
| D270 | 接入页去掉工具列表；工具说明改到管理台 MCP 介绍页 |

## 9. 代码地图

| 文件 | 职责 |
|---|---|
| `apps/server/src/services/materials/mcp.ts` | 工具清单、协议、GET 405、D251 转资料与导出 |
| `apps/server/src/services/materials/mcp-library.ts` | D240 列出/写工具与 D250 对话确认删除 |
| `apps/server/src/routes/materials.ts` | `/mcp` 路由 |
| `apps/server/src/services/organize/organize.ts` | `rename` / `updateBookmark` / `moveFolder` 回滚 |
| `apps/server/src/routes/auth.ts` | MCP 令牌签发 |
| `apps/server/src/security/security.ts` | MCP 令牌范围闸 |
| `apps/server/src/db/registry.ts` | `MCP_TOKEN_LABEL` 与轮换 |
| `apps/web/src/components/settings/mcp-card.tsx` | 管理台接入页 |
| `apps/web/src/components/settings/mcp-guide.tsx` | 管理台 MCP 介绍页 |
| `apps/web/src/lib/mcp-guide.ts` | 介绍页工具分组与深链常量 |
