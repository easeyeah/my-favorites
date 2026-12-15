# MCP 接入 · 功能文档

> 状态：✅（产品.md F2.9；关联决策 D64、D66、D65、D61、**D143（书签读写升级）**）｜ 本文档从代码反向整理（2026-12-01，2026-12-11 D143 回写），描述当前真实实现；设计定位见关联决策
> 范围：`apps/server/src/services/materials/mcp.ts`、`apps/server/src/routes/materials.ts`（`POST /mcp` 路由）、`apps/web/src/components/settings/mcp-card.tsx`（`McpCard`）
> 一句话：把书签库与资料库经一个无状态 MCP 端点（`POST /api/v1/mcp`，Streamable HTTP JSON 模式）开放给 Claude / Cursor 等 AI 客户端——六工具（bookmarks_add/search/get + materials_search/get/recent），AI 是收藏库的一等消费者（D64），人逛资料页是次要场景。
> 前置阅读：[11-资料库.md](11-资料库.md)（资料检索语义与入库边界）、[../产品.md](../产品.md) F2.9、[../技术方案.md](../技术方案.md) §5.3 `/mcp` 行、[19-AI模型配置与整理偏好.md](19-AI模型配置与整理偏好.md)（令牌签发）

## 1. 功能概述

### 1.1 用户场景

| 场景 | 用户动作 | 系统结果 |
|---|---|---|
| 让 AI 读自己的收藏 | 在 Claude/Cursor 的 MCP 连接器里粘贴端点 + Bearer 令牌 | AI 可 `materials_search`/`materials_recent` 检索摘要级元数据，`materials_get` 读取已存全文（≤2 万字） |
| 「我最近收藏了什么」 | AI 调 `materials_recent` | 最近入库列表 + 全库类型计数 |
| 「找一下关于 React 的文章」 | AI 调 `materials_search`（关键词/AI 分类路径/类型/标签） | 标题/URL/摘要/标签/分类/识别信号元数据列表，需要全文再 `materials_get` |

### 1.2 入口

| 端 | 入口 | 代码锚点 |
|---|---|---|
| AI 客户端 | `POST /api/v1/mcp`（JSON-RPC 2.0，Bearer 鉴权随 `/api/v1`） | `apps/server/src/routes/materials.ts` `api.post("/mcp")` → `services/materials/mcp.ts` `handleMcpRequest` |
| 管理台 | 能力 →「MCP 接入」分区（`#capabilities/mcp`，D191；旧 `#settings/mcp` 自动跳转）：端点复制 / 六工具说明 / 鉴权说明 / 接入步骤 / 复制配置示例 / 隐私说明一行 | `apps/web/src/components/settings/mcp-card.tsx` `McpCard`（D66 从资料页底部迁入；D143 工具扩为六个） |

### 1.3 功能点清单与状态

| 功能点 | 状态 | 一句话说明 |
|---|---|---|
| Streamable HTTP 单端点 JSON 模式（JSON-RPC 2.0） | ✅ | `application/json` 应答；无状态不派 `Mcp-Session-Id`，客户端每次携带完整请求 |
| `initialize` 协议版本协商 | ✅ | 支持 `2025-03-26` / `2025-06-18`；不受支持的请求回退 `2025-03-26` |
| 通知（无 id）→ 202 空体 | ✅ | `notifications/initialized` 等一切无 id 请求不回 JSON-RPC 应答体 |
| `tools/list` 六工具 | ✅ | bookmarks_add / bookmarks_search / bookmarks_get（D143）+ materials_search / materials_get / materials_recent，各带 `inputSchema` |
| `tools/call` 工具级失败回 `isError` 结果 | ✅ | 不用协议错误——AI 可据文本调整参数重试 |
| 鉴权与管理台登录同源（无独立 API Key） | ✅ | Bearer 令牌即管理台登录态；未设密码的本地部署免鉴权 |
| GET SSE 流 | 🚧 | 端点只注册了 POST；「GET 回 405」是文件头注释与活文档口径，代码未显式处理（§6） |
| 资源（resources）/ 提示（prompts）/ 变更通知（listChanged） | 📋 | 未实现；`capabilities.tools.listChanged` 恒 `false` |

## 2. 行为规格（按代码实现）

### 2.1 传输与鉴权

- **传输**：单端点 `POST /api/v1/mcp` 收 JSON-RPC 2.0 请求体，以 `application/json` 应答（Streamable HTTP 规范允许的 JSON 模式）；无状态——不派发 `Mcp-Session-Id`，不保存会话，每次请求独立处理（`handleMcpRequest` 首行解析 body）。
- **鉴权**：随 `/api/v1` 既有中间件（`app.ts` 先 `mountSecurity` 再挂业务路由），MCP 无独立鉴权分支：
  | 部署形态 | 行为 | 锚点 |
  |---|---|---|
  | 设置了管理员密码 / 生产语义 | 严格 Bearer 令牌门槛，令牌归属用户即请求上下文（每用户独立 SQLite，AI 只见该用户资料） | `security/security.ts` `mountTokenAuth` |
  | dev 开放模式（无密码、非生产） | 无令牌的本机请求匿名落到 self 主库；携带令牌则建立对应用户上下文，坏令牌 401 不降级 | `security/security.ts` `mountSecurity` 场景二 |
- **可见性边界**：`materials_search`/`materials_recent` 走 `store.listMaterials`（`includePrivate` 未传 → 恒排私密 + 软归档）；`materials_get` 走 `store.getMaterial`（仅 active 且未软归档）。隐私域/私密书签在资料入库层即不存在（入库通道前置拒绝，红线②），MCP 侧不重复判定（`mcp.ts` 模块头注释口径）。已转资料（书签隐藏态）的条目在 MCP 正常可见（资料面实体）。**D143 书签面**：`bookmarks_search` 显式 `includePrivate: false`（私密永不返回——MCP 是外部 AI 面，无 X-MF-Private 通道）；`bookmarks_get` 对私密与不存在同口径返回 not_found（不泄漏存在性），已转资料条目返回可解释提示并给出 `materials_get` 的 id；`bookmarks_add` 只保存 URL（抓取/模型在 `crawlOne`/`processInbox` 汇聚点按既有隐私/敏感规则拒绝），不写 explicit 学习信号（AI 收藏非用户手动意图，D77）。

### 2.2 JSON-RPC 方法分派（`handleMcpRequest`）

| 请求 | 响应 | 说明 |
|---|---|---|
| body 非 JSON / `method` 非字符串 | HTTP 400 `{"jsonrpc":"2.0","id":null,"error":{"code":-32600,...}}` | `invalid request: JSON-RPC 2.0 body required` |
| `id` 缺失或 null（通知） | HTTP 202 空体 | 不回应答体（规范口径）；`notifications/initialized` 即此路径 |
| `initialize` | `result = {protocolVersion, capabilities:{tools:{listChanged:false}}, serverInfo:{name:"my-favorites", version}, instructions}` | `protocolVersion`：请求的版本在 `SUPPORTED_PROTOCOL_VERSIONS` 内则回显，否则回 `FALLBACK_PROTOCOL_VERSION`（`"2025-03-26"`）；`version` 来自 `apps/server/src/version.ts` `SERVER_VERSION`；`instructions` 引导「书签面 bookmarks_* / 资料面 materials_*」；D143 更名 `my-favorites-materials` → `my-favorites` |
| `tools/list` | `result = {tools: TOOLS}` | 六工具，各含 `description` / `inputSchema`（`additionalProperties:false`） |
| `tools/call` | 成功：`result = {content:[{type:"text", text:JSON.stringify(payload, null, 2)}]}`；工具失败：同形状 + `isError:true`，`text` 为人读原因 | 见 §2.3 |
| 其他 method | HTTP 405 `{"error":{"code":-32601,"message":"method not found: …"}}` | JSON-RPC 层未知方法 |

### 2.3 六个工具（`TOOLS` / `callTool`）

| 工具 | 输入 schema | 行为与返回 | 失败 |
|---|---|---|---|
| `bookmarks_add` | `url`（必填，http(s)）· `title`? · `folder`?（目录名）· `description`? | 与 `POST /bookmarks` 同一创建内核（`pipeline.onBookmarkCreated`）：canonical 查重（命中回 `duplicate:true` 与既有 id）；`folder` 经 `matchCategoryFolderGlobally` 唯一解析，解析不到落收纳盒并在 `note` 说明（不猜）；返回 `{id,title,url,folder_path,inbox,duplicate,note?}`（`inbox` 表达**创建落点**，自动归位可能异步先完成） | 非法 URL → `isError`「invalid_url」 |
| `bookmarks_search` | `q`?（标题/URL/描述）· `folder`?（目录名，唯一解析后含子树）· `status`?（normal/dead/suspect）· `limit`（默认 10，最大 50） | `store.listBookmarks({q,folderIds,status,includePrivate:false,limit})` → `{count, bookmarks:[{id,title,url,folder_path,status,summary,tags,has_full_text,collected_at}]}`；私密永不返回；已转资料隐藏行不返回 | 目录名不存在/歧义 → `isError` + 「可改用 q 检索」 |
| `bookmarks_get` | `id`（必填） | `store.getBookmark` + `getCache` → 详情 + `full_text`（≤2 万字）；私密与不存在同口径 not_found（不泄漏存在性）；已转资料返回提示并给出 `materials_get` 的 id | 不存在/私密/已转资料 → `isError` |
| `materials_search` | `q`（标题/URL/摘要/全文 LIKE）、`type`（enum article/video/image）、`tag`（AI 标签精确匹配）、`category`（AI 分类路径，一级=子树前缀，D65）、`limit`（默认 10，最大 50） | `store.listMaterials` 摘要级查询 → `{count, materials: slimRow[]}`（不含全文，控制 token） | 未知工具 → `isError`「unknown tool: …」 |
| `materials_get` | `id`（必填，search 返回的资料 id） | `store.getMaterial(id)` → `slimRow` + `full_text`（`l2_text`，≤2 万字；无则 null）+ `snapshot_count` | id 不存在/已移出 → `isError`「material not found: …」 |
| `materials_recent` | `limit`（默认 10，最大 50） | `store.listMaterials({limit})` + `store.countMaterials()` → `{counts:{total,article,video,image}, materials: slimRow[]}` | — |

**摘要级行 `slimRow`** 字段：`id`、`type`、`title`、`url`（取 `url_canonical`）、`category`（`"一级/二级"` 或 null）、`tags`（`l1_tags`）、`summary`（`l1_summary`）、`signals`（识别信号，如「图片直链」「哔哩哔哩」）、`has_full_text`（`l2_len > 0`）、`collected_at`（`created_at`）。

`limit` 归一（`callTool` 内 `num`）：非有限数值用默认；`Math.trunc` 后钳到 `[1, max]`。

## 3. 交互设计（设置 → MCP 接入，`McpCard`）

| 区块 | 规格 |
|---|---|
| 定位说明 | 一段 13px 文案：「资料库对 AI 工具开放：Claude、Cursor 等通过 MCP 直接检索收藏、阅读已存全文。AI 是资料库的一等消费者。」 |
| 端点 | `bg-muted` 圆角条展示 `${cfg.serverUrl}/api/v1/mcp` + 复制按钮（`navigator.clipboard`，成功 `toast.ok`，失败 `toast.err`） |
| 可用工具 | 六行列表（`divide-y` 分割）：工具名 code + 一句话职责（bookmarks_search/get/add = 书签检索/读全文/代为收藏；materials_search/get/recent = 资料检索/读全文/最近） |
| 鉴权 | **已登录**：说明「无需单独 API Key——与管理台登录同源」，并警示下方示例已含真实令牌、勿外发；**未登录**：说明需 Bearer 令牌与管理台同源、指路登录后复制示例，另注「服务端未设置密码（纯内网本地使用）时无需鉴权；公网暴露务必设置密码」 |
| 接入步骤 | 三步有序列表（复制配置示例 → 粘贴到客户端连接器/mcpServers → 按是否已登录提示替换令牌）+「复制接入配置示例」按钮 |
| 配置示例 | `JSON.stringify({url: endpoint, headers: 已登录 ? {Authorization: "Bearer <真实令牌>"} : {}}, null, 2)`；复制含令牌时 toast 追加「含令牌，请妥善保管」 |
| 隐私说明 | 一行 11px：「隐私域名与私密书签在资料层不存在，MCP 侧天然零暴露」 |

## 4. 接口与数据

### 4.1 HTTP API

| 方法 | 路径 | 说明 | 代码锚点 |
|---|---|---|---|
| POST | `/api/v1/mcp` | JSON-RPC 2.0 单端点（§2.2 分派表） | `routes/materials.ts` → `services/materials/mcp.ts` `handleMcpRequest` |

仅此一个端点，无 GET 处理器（§6 第 1 条）。消费的数据来自资料库既有方法：`store.listMaterials` / `countMaterials` / `getMaterial`（[11-资料库.md](11-资料库.md) §4）；D143 书签面来自 `store.listBookmarks`（含 q/folderIds/status）/ `store.getBookmark` / `getCache` / `findByCanonical` / `createBookmark` + `pipeline.onBookmarkCreated`（[16-管理台书签库.md](16-管理台书签库.md) 同源）。

### 4.2 数据模型

不新增表、列、存储键——MCP 是资料库 + 书签库的投影/写入面。数据来源：`material` 表 + JOIN `bookmarks`/`content_cache`（列表详情口径见 [11-资料库.md](11-资料库.md) §4.2）；书签面 = `bookmarks` + `content_cache`（D143）。

### 4.3 核心流程（一次接入的使用时序）

1. 用户在管理台登录（令牌签发与列表见 [19-AI模型配置与整理偏好.md](19-AI模型配置与整理偏好.md)、[18-账号鉴权与系统管理.md](18-账号鉴权与系统管理.md)）→ 设置 →「MCP 接入」复制配置示例（含令牌）。
2. AI 客户端（Claude 自定义连接器 / Cursor mcpServers）配 URL + `Authorization: Bearer <令牌>` → 客户端发 `initialize` 协商版本 → `notifications/initialized`（202）→ `tools/list` 发现六工具。
3. AI 调 `tools/call materials_search`（可叠加 q/type/tag/category）→ `handleMcpRequest` → `callTool` → `store.listMaterials`（鉴权中间件已建立的用户上下文决定查哪个库）→ 摘要级 JSON 文本回包。
4. AI 需要原文 → `tools/call materials_get {id}` → 含 `full_text`（≤2 万字）。
5. **AI 代为收藏（D143）**：`bookmarks_add {url,title?,folder?}` → canonical 查重 → `createBookmark` + `onBookmarkCreated`（webhook/物化/触发）→ 无 folder 时落收纳盒并异步归位；随后 `bookmarks_search` 可见。
6. 工具失败（id 不存在/未知工具/目录歧义）→ `isError:true` 结果，AI 可自行调整参数；协议级错误仅限未知 method（-32601）与非法 body（-32600）。

### 4.4 关键常数

| 常数 | 值 | 位置 | 依据 |
|---|---|---|---|
| `SUPPORTED_PROTOCOL_VERSIONS` | `2025-03-26` / `2025-06-18` | `mcp.ts` | MCP 规范已定稿的两个协议版本 |
| `FALLBACK_PROTOCOL_VERSION` | `2025-03-26` | `mcp.ts` | 协商失败回退 server 支持的最新版 |
| 工具 `limit` 默认 / 上限 | 10 / 50 | `callTool` 内 `num(args.limit, 10, 50)` | 控制 AI 上下文体量 |
| 全文上限 | 2 万字 | `content_cache.l2_text`（捕获/补抓时截断，非 MCP 层） | 成本红线（技术方案 §7.2） |
| 分页默认 | 列表 10 条/页 | `store.listMaterials`（MCP 不传 offset，恒取最新页） | 与资料页同口径 |

## 5. 异步、性能与红线

- **读写面（D143）**：五读工具全是同步 SQLite 查询（LIKE 检索、单行详情、计数），毫秒级直返；唯一写工具 `bookmarks_add` 也是同步落库（canonical 查重 + `createBookmark`），其抓取/归位触发异步执行（D62，不阻塞工具响应）。不涉及 MCP 层出站抓取与模型调用。
- **D64 检索降本口径**：search/recent 只回摘要级（不带 `l2_text`），全文必须按 id 单条 `materials_get`/`bookmarks_get`——避免一次检索拖回 N 份 2 万字正文。
- **红线②（隐私）**：MCP 本身不触发任何五动作（不抓取、不送模型、不上传）；隐私域/私密书签从不进 `material` 表，`listMaterials` 另恒排 `is_private=1`（软归档亦排除）；书签面 `bookmarks_search` 显式排除私密、`bookmarks_get` 对私密 not_found——「在资料层不存在 + 书签面显式排除」是隔离口径。`bookmarks_add` 命中隐私/敏感时只保存 URL，后续抓取/模型在 `crawlOne`/`processInbox` 汇聚点被拒。
- **红线③**：MCP 无删除/移动/改私密等破坏性写动作；唯一写 = 创建收藏（与管理台「添加书签」同内核），不触碰删除类语义。
- **租户隔离**：令牌归属用户 → `Store.db` 按上下文解析数据文件；AI 客户端只见所配账号的资料库。

## 6. 已知差异与限制

**代码盘点发现（未登记 §10）**

1. **「GET SSE 回 405」与代码不符**：`mcp.ts` 模块头注释、产品.md F2.9 与技术方案 §5.3 均写「GET SSE 流不支持 → 405」，但路由只注册了 `api.post("/mcp")`，未注册 GET 处理器；Hono（4.13）对 method 不匹配走默认 `notFoundHandler` → 实际 GET `/api/v1/mcp` 返回 **404**。JSON-RPC 层的未知 method 405（`rpcError(..., 405)`）属实。
2. **活文档陈述与代码出入**：技术方案 §5.3 `/mcp` 行写「materials_search（q/type/tag，摘要级）」——代码另支持 `category`（AI 分类路径，D65 交付时补入工具 schema，活文档未回写）。
3. **`materials_get` 不复核私密**：依赖「私密永不入库」的入库不变量（`getMaterial` 返回行含 `is_private` 字段但 MCP 不检查；`materials_search`/`materials_recent` 走 `listMaterials` 恒排私密，不受此影响）。资料入库五条通道全部前置拒绝私密/隐私域，正常数据下无暴露面；若未来出现「收藏后改私密」之类新通道未排除，此假设即失效——当前 `store.updateBookmark` 允许对隐藏行改 `is_private`，改后该资料仍可被 `materials_get` 按 id 读到（管理台路由 `GET /materials/:id` 有 `X-MF-Private` 校验，MCP 侧没有；与 [11-资料库.md](11-资料库.md) §6 第 5 条同源）。
4. **工具返回为纯文本 JSON**：`content[0].text` 是 `JSON.stringify` 字符串而非 MCP 结构化 content——主流客户端可读，但不走 `structuredContent` 通道（规范允许，属实现取舍）。
5. **D143 书签面新边界**：① `bookmarks_add` 返回的 `inbox` 是**创建落点**而非当前目录（自动归位可能在响应前完成，读当前态会竞态）；② `bookmarks_add` 不写 explicit 学习信号（AI 收藏非用户手动意图，D77）；③ `bookmarks_search` 的 `q` 是元数据匹配（标题/URL/描述），不扫正文——正文检索仍走 `materials_search`；④ MCP 无 UI 消费方，`?mock` 不拦截 MCP（演示模式不走 AI 客户端）。

**限制（设计口径，非缺陷）**

- 无 `resources` / `prompts` / `tools/list_changed` 通知；无会话（无状态是刻意取舍：客户端每次携带完整请求，服务端零会话状态）。
- 检索 = LIKE 模糊匹配（与资料页同引擎），无语义向量检索；资料库语义检索是 📋 后手（[11-资料库.md](11-资料库.md) §1.3）。

## 7. 测试与验收

| 文件 | 用例 | 覆盖 |
|---|---|---|
| `apps/server/test/materials/mcp.test.ts` | 7 | `initialize` 回显受支持版本 + 不受支持回退 `2025-03-26` + serverInfo（D143 更名 `my-favorites`）；通知 202 空体与未知方法 -32601/405；`tools/list` 六工具齐全带 inputSchema；`materials_search` 关键词/type/tag 精确筛选/category 一级子树前缀（含未命中 0 条）；`materials_get` 返回已存全文 + 不存在 id 回 `isError`；`materials_recent` counts 与列表；未知工具回 `isError` 而非协议错误 |
| `apps/server/test/inbox/web-capture-d143.test.ts` | 5（MCP 组） | `bookmarks_add` 目录名归一解析 + 查重；无目录/解析不到 → 收纳盒并自动归位；`bookmarks_search` 关键词 + 目录子树 + 私密永不返回；`bookmarks_get` 全文 / 私密 not_found / 已转资料提示 materials_get；敏感 URL add 成功但归位流水线 privacy_hold 且不抓取 |
| `apps/e2e/tests/web-capture.spec.ts` | 1（第 3 例） | 真服务端 MCP add → search 闭环 + 重复查重 + PWA 静态面（manifest/sw/icon） |

测试以 `makeEnv(null, true)`（syncAi）起整套 app 后直接请求 `/api/v1/mcp`，预置文章（L1 摘要 + 标签 + 分类）与视频各一条，只测消费面（入库链路由 [11-资料库.md](11-资料库.md) §7 锁定）。未覆盖：鉴权形态矩阵（dev 开放模式匿名 / 坏令牌 401，由安全测试域覆盖）、GET 方法行为（§6 第 1 条，无测试）。

## 8. 关键决策索引

| D 编号 | 一句话结论 |
|---|---|
| D61 | 资料库自建为目的地；对外出口首发 Markdown（人）——MCP 是其后的 AI 出口 |
| D64 | 资料管理的最终价值 = 经 MCP 供 AI 工具调用；AI 是一等消费者，人是次要观众（行式列表 + 本端点） |
| D65 | 资料自有两级分类；`materials_search` 的 `category` 参数（一级含子树）与工具 schema 随此补入 |
| D66 | UI 只留分类维度；MCP 介绍页从资料页底部迁入设置「MCP 接入」分区——浏览面保持纯内容，入口引导放设置 |
| D143 | MCP 从资料只读升级为书签读写（bookmarks_add/search/get）：AI 可代为收藏并按内容归位；私密永不返回；创建与 `POST /bookmarks` 共用单点内核 |

## 9. 代码地图

| 文件 | 职责 |
|---|---|
| `apps/server/src/services/materials/mcp.ts` | `TOOLS` / `callTool` / `slimRow` / `rpcResult` / `rpcError` / `handleMcpRequest`（JSON-RPC 分派与协议协商） |
| `apps/server/src/routes/materials.ts` | `api.post("/mcp")` 路由注册（鉴权由 `/api/v1` 中间件前置） |
| `apps/server/src/version.ts` | `SERVER_VERSION`（`serverInfo.version`） |
| `apps/server/src/security/security.ts` | `mountSecurity` / `mountTokenAuth`（Bearer 门槛与 dev 开放模式） |
| `apps/web/src/pages/capabilities.tsx` | `McpCard`（`#capabilities/mcp`：端点/工具/鉴权/步骤/配置示例/隐私说明） |
| `apps/server/src/db/store.ts` | `listMaterials` / `countMaterials` / `getMaterial`（MCP 消费的只读查询） |
