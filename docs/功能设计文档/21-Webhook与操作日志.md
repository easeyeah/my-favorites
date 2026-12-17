# Webhook 与操作日志 · 功能文档

> 状态：✅（产品.md §8.2 第 10/11 项、F6.2「Webhook 出站」行；📋 入站收藏 API 为 D33 另一半，位于路线图 Later，未实现）（关联决策 D33、D58、D62、D67、D83、D85、D109）｜ 本文档从代码反向整理（2026-12-01），描述当前真实实现；设计来龙去脉见关联决策
> 范围：`apps/server/src/services/hooks.ts`、`apps/server/src/routes/settings.ts`（webhooks 段）、`apps/server/src/routes/audit.ts`、`apps/server/src/routes/context.ts`（`onApplied` 钩子）、`apps/server/src/db/store.ts`（hook / audit_log / pruneRetention 段）、`apps/server/src/db/registry.ts`（认证类审计）、`apps/server/src/routes/auth.ts` / `admin.ts` / `nav.ts` / `bookmarks.ts` / `import-export.ts`（审计调用点）、`apps/web/src/pages/settings.tsx`（WebhooksCard / AuditCard）、`apps/web/src/lib/mock.ts`（webhooks 演示分支）
> 一句话：两条「让自建端接入用户自有生态、同时让部署留得下账」的中立管道——出站 Webhook 把收藏/整理/检测事件以 HMAC 签名 POST 送到用户自备的外部工具（隐私命中永不外发），操作审计日志把认证/令牌/配置/发布/系统管理事件落 `audit_log` 供管理台只读回查；两者都只做记录与通知，绝不替代用户决策。
> 前置阅读：[../产品.md](../产品.md) §8.2 第 10/11 项、§13「Webhook 外发」行；[../技术方案.md](../技术方案.md) §5.5（`/settings/webhooks` 与 `/audit` 行）、§8-8、§4.1 `hook` / `audit_log` 行、§9「限速/日志」；[../决策记录.md](../决策记录.md) D33/D58/D83/D85/D109；关联功能文档 [20-隐私保护与出站守卫.md](20-隐私保护与出站守卫.md)（隐私命中永不外发的数据源与守卫共用）、[18-账号鉴权与系统管理.md](18-账号鉴权与系统管理.md)（认证审计与多租户）、[15-失效检测与重复书签.md](15-失效检测与重复书签.md)（`checkup.done` 触发点核实）、[22-后台任务与数据保留.md](22-后台任务与数据保留.md)（`startRetentionPrune` 保 1000 条）、[17-管理台框架与首页.md](17-管理台框架与首页.md)（设置分区框架）

## 1. 功能概述

### 1.1 用户场景

| 场景 | 没有本功能 | 现在 |
|---|---|---|
| 用户想用 NAS 上的 yt-dlp / n8n / Home Assistant 自动消费收藏动作 | 无出口，只能爬数据库 | 订阅 `bookmark.added`，收到签名 POST JSON（URL + 标题 + 目录，可选摘要/标签） |
| 自建端暴露公网被爆破登录 | 只在内存滑窗里限速，重启无痕 | `auth.failed` / `auth.rate_limited` 落库，操作日志可回查来源 IP |
| 管理台改了 AI Key / 偏好 / Webhook / 发布了导航站 | 无痕迹 | `provider.saved` / `settings.changed` / `webhook.saved|removed` / `nav.published|unpublished` 入审计（绝不落 Key/密码） |
| 清空归档这类不可恢复的批量删除 | 无账可查 | `bookmarks.purge_archived` 记录删除条数与释放快照数 |
| 多用户部署查日志 | 只看自己库 | `/audit` 合并主库认证审计 + 本用户库数据审计，按时间倒序分页 |

### 1.2 入口

| 类型 | 位置 | 代码锚点 |
|---|---|---|
| 事件派发 | `dispatchWebhooks(store, event, data)`（fire-and-forget） | `apps/server/src/services/hooks.ts` |
| Hook 管理 | 管理台 `#capabilities/webhooks`「集成与自动化」（D191；旧 `#settings/webhooks` 跳转）；API `GET/POST/DELETE /settings/webhooks`、`POST /settings/webhooks/:id/test` | `routes/settings.ts`、`pages/capabilities.tsx` `WebhooksCard` |
| 审计写入 | `store.audit(kind, detail, source)` / `registry.audit(...)`（认证类落主库） | `db/store.ts`、`db/registry.ts` |
| 审计读取 | `GET /audit?page=&limit=`；管理台 `#settings/audit`「操作日志」分区 | `routes/audit.ts`、`settings.tsx` `AuditCard` |
| 审计清理 | `startRetentionPrune`（启动 + 每日，逐用户库） | `jobs/scheduler.ts`、`db/store.ts` `pruneRetention` |

### 1.3 功能点清单与状态

| 功能点 | 状态 | 一句话说明 |
|---|---|---|
| 三事件出站 Webhook | ✅ | `bookmark.added` / `bookmark.organized` / `checkup.done`（第三者仅测试端点派发，见 §6） |
| HMAC-SHA256 签名 + 时间戳 | ✅ | `X-MF-Signature: sha256=<hex>` + `X-MF-Timestamp`（配 secret 时） |
| meta/full 粒度 | ✅ | full 增摘要 + 标签；两种粒度都不含快照内容（红线④） |
| 隐私命中永不外发 | ✅ | `buildPayload` 出口用 `store.privacyPatterns()` 判定，命中返回 null 跳过投递 |
| SSRF 防护 | ✅ | `guardFetchTarget` 预检（与 crawl/favicon 同一套守卫配置） |
| 失败退避重试 | ✅ | 3 次尝试，间隔 1s、4s；单次 10s 超时（文件头注释「1s/4s/9s」与实现不符，见 §6） |
| Hook CRUD + 测试事件 | ✅ | API 齐全；secret/granularity 仅 API 可配，管理台 UI 只露 url + 事件（§6） |
| 入站收藏 API（D33 另一半） | 📋 | 未做——「产物回流需要入库走 POST /api/v1/bookmarks」目前只是扩展自用的鉴权端点，无第三方文档化入站通道（产品.md §12 路线图 Later） |
| 操作审计日志（audit_log） | ✅ | 认证/令牌/配置/发布/系统管理/数据导出/批量归档清空，20 种 kind（§2.5 表） |
| 审计保留裁剪 | ✅ | 每库保最近 1000 条（`pruneRetention`，启动 + 每日） |
| 管理台操作日志只读视图 | ✅ | 中文徽章 + 完整摘要 + 来源 + 悬停准确时间；25 条/页服务端分页（D83/D85） |
| Hook 投递失败落库可观测 | 🚧 | 失败仅 `console.warn`（「异常全吞」设计），无落库/无 UI——与 D62③ 有差距（§5/§6） |

## 2. 行为规格（按代码实现）

### 2.1 事件与触发点（`HookEvent`，grep `dispatchWebhooks` 全量）

| 事件 | 触发点 | payload data |
|---|---|---|
| `bookmark.added` | `POST /bookmarks` 创建成功后（`routes/bookmarks.ts`） | `{bookmarkId, url, title, bookmark:{title, folder}}`——单条事件，`buildPayload` 出口做隐私拦截 |
| `bookmark.organized` | ① `POST /organize/sessions` `status==='applied'`；② `POST /organize/folder` applied；③ `POST /tidy/sensitive` `marked>0`（均 `routes/organize.ts`）；④ 整理任务应用完成 `deps.organizeTasks.onApplied`（`routes/context.ts`，事件 = 任务内 moved+converted） | `{versionId?, applied}` 或 `{applied}`——聚合事件，不含单条 URL/正文 |
| `checkup.done` | **仅** `POST /settings/webhooks/:id/test` 手动测试派发（`routes/settings.ts`）——生产链路（死链检测 D105 任务）从不派发，15 篇已登记 | 测试 `{test:true, source:'my-favorites'}` |

派发语义：查 `store.enabledHooksForEvent(event)`（enabled=1 且订阅含该事件）→ 逐个组装 payload → 逐个投递；**异步不阻塞主流程**（`void (async…)()`），主请求不等 Webhook 结果（D62：后台非核心）。

### 2.2 payload 组装与粒度（`buildPayload`）

- `bookmark.added`：先做**隐私拦截**——`isPrivacyDomain(url, {patterns: store.privacyPatterns()})` 命中返回 `null`，`dispatchWebhooks` 对 null `continue`（该 Hook 不投递，仅本地无痕跳过）——架构级「永不外发」，不依赖调用点自觉。
- `granularity='full'`：追加 `out.summary`（`content_cache.l1_summary`）与 `out.tags`（getCache 出口已解析为数组，直接取用——回归锁：此前对已解析数组二次 `JSON.parse` 崩溃，`dev-security.test.ts` D33 组）。meta（默认）只有 url/title/folder。
- `bookmark.organized` / `checkup.done`：聚合计数事件，data 原样透传（不含单条内容）。
- 两种粒度都**不含快照内容与正文**——红线④（文档头注释明示「full：元数据+正文+分类结果（不含快照内容）」，实现只到摘要/标签）。
- 结构：`{event, ts: ISO时间, data}`；`ts` 同时作为 `X-MF-Timestamp` 头（防重放的弱时间戳——无新鲜度校验实现，见 §6）。

### 2.3 投递（`deliverHook`）

| 步骤 | 行为 |
|---|---|
| 签名 | `secret` 非空时：`X-MF-Signature: sha256=HMAC_SHA256(secret, body)` + `X-MF-Timestamp: payload.ts`；无 secret 则裸 POST（接收方无法验源） |
| SSRF 预检 | `guardFetchTarget(url, fetchGuardConfigFromEnv())`——内网/回环/禁段默认拦截（`selfhosted_strict`），`MF_ALLOW_INTRANET_FETCH=1` 才放行 allowlist 段；拦截返回 `{ok:false, error:'guard_blocked:<reason>'}`，**不进入重试** |
| 重试 | 最多 **3 次尝试**；非 2xx 或异常后等待 `(attempt+1)²×1000` ms 再试——即第 1 次失败等 **1s**、第 2 次失败等 **4s**、第 3 次失败后结束（文件头注释写「1s/4s/9s」，第 3 段不存在，见 §6） |
| 单次超时 | `AbortSignal.timeout(10_000)` |
| 返回 | 成功 `{ok:true, status}`；失败 `{ok:false, status?, error: 前 200 字}` |
| 异常吞噬 | `dispatchWebhooks` 整体 try/catch → `console.warn('[hooks] dispatch failed', …)`；单 Hook 投递失败无逐 Hook 记录——**失败既不落库也不进审计，管理台不可见**（hooks.ts 自我定位「静默失败（Hook 永不影响主流程）」；对 D62③「失败可观测」的评价见 §5） |

注：`enabledHooksForEvent` 出于列表脱敏返回 `secret:null`，`dispatchWebhooks` 对每个 Hook 再 `store.getHook(h.id)` 补读 secret——两次查询是刻意的（列表面不携带凭据）。

### 2.4 Hook 管理 API（`routes/settings.ts`）

| 行为 | 说明 |
|---|---|
| `POST /settings/webhooks` | 校验 `label/url(^https?:\/\/)/events(非空数组)`；`granularity` 仅接受 `'full'`（否则 meta）；`saveHook` 落库后审计 `webhook.saved`（detail = label + 事件列表） |
| secret 语义 | 新建/更新经 `protectKeyForStorage` 加密（D134）；更新时 `secret: undefined` = 保持原值，`null` = 清除——`store.saveHook` 读旧行实现 |
| 列表脱敏 | `store.listHooks()` 返回 `has_secret` 布尔，**永不回 secret 原值** |
| `DELETE /settings/webhooks/:id` | 删行 + 审计 `webhook.removed`；不存在 404 |
| `POST /settings/webhooks/:id/test` | 发一条 `checkup.done` 测试事件（走同一签名/SSRF/重试链路）；目标不可达时 HTTP 200 + `{ok:false, error}`（不抛 500） |
| 事件名校验 | **无白名单**——POST 接受任意字符串事件；未知事件永不触发（派发只查三种已知事件），仅造成死配置 |
| PATCH `/settings/webhooks/:id` | **服务端不存在**；管理台启停开关调用它会 404（§6 第 1 条） |

### 2.5 操作审计日志（D58）

**写入契约（`store.audit`）**：`INSERT INTO audit_log (kind, detail, source, created_at)`；`detail` 截 300 字、`source` 截 100 字（`clientKeyOf`：`MF_TRUST_PROXY=1` 才信 `X-Forwarded-For`，否则 TCP 对端地址）。**红线：detail 是一行人类可读摘要，绝不落密码 / token 原值或摘要 / apiKey**（调用方负责脱敏——登录失败只落用户名与失败类别）。

**kind 全清单（grep `.audit(` 全量）**：

| kind | 触发点 | detail 摘要内容 | 落库 |
|---|---|---|---|
| `auth.login` | `/auth/login` 用户名/旧密码/env 三路成功 | `登录成功：<用户名>（<客户端标识>）` | store（未鉴权上下文 = 主库） |
| `auth.failed` | 登录密码错误 / 停用账号尝试 | `登录失败：<用户名>（<label>）` | store（主库） |
| `auth.rate_limited` | 登录/注册限速触发（内存滑窗 5 次/60s） | `登录被限速：<用户名>` / `注册被限速` | store（主库） |
| `user.registered` | `/auth/register` 成功 | `注册账号 <用户名>` | store |
| `setup.done` | `/admin/setup` 初始化完成 | `管理员密码初始化完成（引导凭据已失效）` | store |
| `token.revoked` | 撤销单令牌 / logout / revoke-others | `撤销令牌「<label>」` / `退出登录（撤销当前令牌）` / `撤销其他登录会话（N 个），保留当前会话` | **registry（主库）** |
| `password.changed` | `/auth/password` | `修改密码（<用户名>）` | **registry（主库）** |
| `system.registration_changed` | `/admin/system` 开关注册（**策略实际变化才记**，D83） | `开放/关闭公开注册` | store（发起管理员库） |
| `user.created` | `/admin/users` 添加 | `管理员创建账号 <用户名>（管理员/普通用户）` | store（发起管理员库） |
| `user.updated` | 角色/停用/恢复/重置密码 | 组合式一句话（角色改为…/停用/恢复使用/重置密码） | store（发起管理员库） |
| `user.exported` | `/admin/users/:id/export` | `管理员导出账号 <用户名> 的数据` | store（发起管理员库） |
| `data.exported` | `/export/user` 自助导出 | `导出当前账号全部数据` | store |
| `provider.saved` | `POST /settings/providers` | `保存 AI 供应商配置：<providerId>（已停用？）`——**绝不落 apiKey** | store |
| `settings.changed` | `PATCH /settings/prefs`（有实际变更项才记） | `更新偏好：通知方式、整理偏好规则、转资料后书签处理`——记改了哪些项不记值 | store |
| `webhook.saved` / `webhook.removed` | Hook 保存/删除 | `保存/删除 Webhook「<label>」（<events>）` | store |
| `nav.published` / `nav.unpublished` | 导航站发布/下线 | `发布导航站 /s/<slug>（公开 N 项）` / `下线导航站 /s/<slug>` | store |
| `bookmarks.dead_archived` | `POST /bookmarks/archive-dead`（归档 >0 才记） | `一键归档 N 条失效书签（范围…；可在「已归档」恢复）` | store |
| `bookmarks.purge_archived` | `POST /bookmarks/purge-archived`（必须 `confirm:true`，D108 事故门） | `清空归档：彻底删除 N 条书签（含 M 份快照记录）` | store |

**主库 / 用户库分布（D67）**：认证类（`token.revoked` / `password.changed` 显式走 `registry.audit`；`auth.*` / `user.registered` / `setup.done` 发生在未鉴权上下文 = 主库）落**主库**——跨用户共享面；数据类（导航站/偏好/供应商/Webhook/导出/归档清空）走 `store.audit` 随**当前用户库**。**出入（18 篇已登记）**：`admin.ts` 四类系统管理事件（registration_changed/user.created/user.updated/user.exported）落**发起管理员自己的库**而非主库——其他管理员不可见。

**D214 归属与分权（v43）**：`audit_log` 新增 `scope`（personal/instance/restricted，存量默认 restricted）、`actor_user_id`、`subject_user_id`、`instance_id`。`store.audit` 缺省写当前请求用户 personal（actor/subject=本人、instance=部署实例）；根级认证事件按结果写 personal（已知账号）或 restricted（匿名失败/未知用户名/旧密码模式失败）；自建管理员操作写主库 instance（actor=管理员、subject=目标用户）；旧记录缺省 restricted。查询先授权过滤再 SQL 统计分页：`GET /audit` 默认 personal 仅本人；`scope=instance|restricted` 仅自建实例管理员（instance 含 restricted）；`GET /audit/:eventId` 同口径；运营员工走根级 `/internal/v1/audit`（服务身份 HMAC、仅 instance/restricted、禁止导出/个人）。个人安全记录归入账号与安全，整理撤销仍走版本历史。

**保留**：`store.pruneRetention()` 删 `audit_log WHERE id <= MAX(id)-1000`（每库保最近 1000 条），由 `startRetentionPrune` 启动 + 每日逐用户执行（22 篇）。

### 2.6 `GET /audit` 合并分页语义（D83）

| 规则 | 实现（`routes/audit.ts`） |
|---|---|
| 参数 | `positiveInt`：`limit` 缺省 25、上限 500；`page` 缺省 1；非法/非正整数回默认 |
| 读取 | 按权限过滤并统计。同库直接按偏移取页，异库二分定位两侧起点，各取至多一页后合并 |
| 标识 | `eventId = "registry:<id>"` / `"user:<id>"`——同一物理 id 不混淆 |
| 排序 | `created_at DESC` → `id DESC` → `eventId` 字典序（稳定排序，同秒事件不抖动） |
| 去重 | **不按内容去重**（D83 推翻 D68）——「重复失败也是有效审计」 |
| 分页 | 服务端切片；请求页越界回最后一页（`page = min(requested, totalPages)`，totalPages ≥1） |
| 响应 | `{events, total, page, pageSize, totalPages}` |
| 鉴权 | 走 `/api/v1` 统一鉴权中间件；只读 |

### 2.7 管理台两个分区（`apps/web/src/pages/settings.tsx`）

**「集成与自动化」`webhooks`（WebhooksCard）**：列表 = 启停 Switch + url（mono）+ 「测试」+ 删除（红）+ 事件徽章行；「添加 Webhook」弹窗只露**接收地址 + 订阅事件**三个胶囊（新增收藏/自动收纳/检测完成），url 校验 `^https?:\/\/`、至少订阅一种；文案「隐私域名永不外发；内网地址默认拦截」。启停开关走 `PATCH /settings/webhooks/:id`（服务端无此路由 → 真实实例 404，§6）；`?mock` 演示分支实现了 PATCH（mock 比真实实现「更正确」，D109 同族危险信号）。表单不露 secret/granularity（API 支持，UI 未做）。

**「操作日志」`audit`（AuditCard，D83/D85）**：只读列表——中文动作徽章（`AUDIT_KINDS` 20 种映射，语义色：登录=绿/失败=红/限速=琥珀/其余中性；**内部动作码只留在徽章 `title` 悬停**；未知 kind 统一「其他操作」）+ 完整 detail 摘要 + 来源（IP，`sm` 以上显示）+ 时间（相对时间，`title` 悬停准确本地时间）；`.data-row` 整行悬停高亮、独立分割线；`NumberedPagination` 每页 25 条服务端分页、按钮 `size="xs"`（D85）；「刷新」回第 1 页；加载失败 `role="alert"` 明确提示 + 重试按钮。尾注「各日志库保留最近 1000 条，不记录密码或令牌内容」。

## 3. 交互设计

| 面 | 交互 | 依据 |
|---|---|---|
| Hook 启停 | Switch 点击即切换（乐观 UI + 重新拉列表）；真实实例当前 404 失败仅 toast | §2.7 / §6 |
| Hook 测试 | 「测试」按钮逐行发起，`testing` 态防重复点击；结果 toast（成功「测试事件已发送」/ 失败带 `error` 原因） | 显式点击结果必可见（D109 教训） |
| Hook 删除 | 直接删除无二次确认（可重建、低危） | WebhooksCard `remove` |
| 审计只读 | 无任何写入口；行内无操作按钮；高亮不代表可点击（无 pointer） | AGENTS.md 表格规范 |
| 审计刷新 | 刷新强制回第 1 页（`setPage(1)` + revision 触发重取） | D83 |
| 失败恢复 | 请求失败展示「操作日志加载失败，请重试」+ 重试按钮，不清空旧数据结构态 | D83「失败明确提示并可重试」 |

## 4. 接口与数据

### 4.1 HTTP API（以 routes/ 实际注册为准）

| 方法 | 路径 | 说明 | 代码锚点 |
|---|---|---|---|
| GET | `/api/v1/settings/webhooks` | 列表（`has_secret` 布尔脱敏） | `routes/settings.ts` |
| POST | `/api/v1/settings/webhooks` | 新建/更新（`id` 可选）；审计 `webhook.saved`；201 | `routes/settings.ts` |
| DELETE | `/api/v1/settings/webhooks/:id` | 删除；审计 `webhook.removed`；404 | `routes/settings.ts` |
| POST | `/api/v1/settings/webhooks/:id/test` | 发测试事件（同步等待投递结果，HTTP 200 + `{ok}`） | `routes/settings.ts` |
| PATCH | `/api/v1/settings/webhooks/:id` | **不存在**（web UI 误调 → 404，§6） | — |
| GET | `/api/v1/audit?scope=&page=&limit=` | D214：personal 仅本人 / instance·restricted 仅自建管理员；先过滤后统计分页 | `routes/audit.ts`（`app.ts` `mountAudit`） |
| GET | `/api/v1/audit/:eventId` | 审计详情（同授权口径） | 同上 |
| GET | `/internal/v1/audit?scope=&page=&limit=` | 运营员工只读实例/受限审计（服务身份签名） | `routes/internal-ops.ts` |

### 4.2 数据模型

| 存储 | 字段 | 说明 |
|---|---|---|
| 表 `hook`（迁移 v8） | `id` PK、`label`、`url`、`events`（JSON 数组）、`secret`（TEXT，**D134 起密文落库** `v1:` AES-256-GCM，存量明文兼容）、`granularity`（默认 meta）、`enabled`（默认 1）、`created_at` | 出站 Webhook 配置 |
| 表 `audit_log`（迁移 v9） | `id` AUTOINCREMENT、`kind`、`detail`（≤300 字摘要）、`source`（≤100 字客户端标识）、`created_at` | 认证/令牌/配置/发布/系统管理/数据操作；主库与用户库各一份 |
| 外发头 | `X-MF-Signature: sha256=<hex>`、`X-MF-Timestamp`（= payload.ts） | HMAC-SHA256(secret, body) |
| 消息名/存储键 | 不适用（无扩展端参与；`?mock` 演示数据在 `apps/web/src/lib/mock.ts` `db.webhooks`） | — |

### 4.3 核心流程（调用链）

**收藏触发 Hook**：`POST /bookmarks` → `store.createBookmark` → `dispatchWebhooks(store,'bookmark.added',{bookmarkId,url,title,bookmark})`（不 await）→ `enabledHooksForEvent` → 逐 Hook `buildPayload`（隐私命中 → null 跳过）→ `getHook` 补读 secret → `deliverHook`（签名 → guardFetchTarget 预检 → 最多 3 次尝试）。

**整理任务触发 Hook**：任务应用阶段提交完成 → `OrganizeTaskService.onApplied` 回调（`routes/context.ts` 装配）→ `dispatchWebhooks(store,'bookmark.organized',{applied: moved+converted})`。回调运行在任务所属用户上下文内（store 解析到该用户库）。

**审计查询**：AuditCard 挂载/翻页/刷新 → `GET /audit?page=N&limit=25` → registry（主库）+ 用户库（异库时）分别定位页起点 → 合并排序 → 服务端切片 → 徽章/摘要/来源/时间渲染。

### 4.4 关键常数

| 常数 | 值 | 位置 | 依据 |
|---|---|---|---|
| Hook 尝试次数 | 3 | `services/hooks.ts` `deliverHook` | 失败退避 ×3（D33） |
| 重试间隔 | 1000ms、4000ms（`(attempt+1)²×1000`，第 3 次失败后不再等待） | `services/hooks.ts` | 指数退避；文件头注释「1s/4s/9s」与实现不符（§6） |
| 单次投递超时 | 10,000 ms（`AbortSignal.timeout`） | `services/hooks.ts` | D62④ 单次预算 |
| 审计 detail 截断 | 300 字符；source 100 字符 | `db/store.ts` `audit` | 一行摘要契约 |
| `/audit` limit | 默认 25、上限 500 | `routes/audit.ts` | 每库至多一页参与合并，裁剪前也能翻到末页 |
| 审计保留 | 每库最近 1000 条（`id <= MAX(id)-1000` 删除） | `db/store.ts` `pruneRetention` | NAS SQLite 增长治理（D58） |
| 登录限速（审计来源） | 内存滑窗 5 次/60s/key | `security/security.ts` | D24；落 `auth.rate_limited` |

## 5. 异步、性能与红线

- **D62 异步**：`dispatchWebhooks` fire-and-forget，主请求（收藏落库/整理提交）不等投递；Hook 永不影响主流程（整体吞错防 unhandled rejection）。**但按 D62③「失败可观测」衡量是半成品**：投递失败与派发异常只有 `console.warn`，无落库、无审计、无重试队列、无 UI——用户无法发现「Hook 一直没送到」（§6 第 5 条）。对照同类：favicon/crawl 失败落 `fail_reason`、删除失败落台账——Hook 是唯一无持久失败痕迹的出站面。
- **红线②（隐私永不外发）**：`buildPayload` 出口用与隐私引擎同源的 `store.privacyPatterns()` 判定（`isPrivacyDomain`），命中返回 null 不投递；出站前再过 `guardFetchTarget` SSRF 预检（与 crawl/favicon/死链共用 `fetchGuardConfigFromEnv`）。私密书签不在拦截条件里——私密位是可见性概念，Hook 订阅者本就是用户自配端点；隐私域才是「不外发」红线面。
- **红线④**：payload 不含快照内容；full 粒度只到摘要/标签。
- **审计红线**：`detail` 绝不落密码/token 原值或摘要/apiKey（`provider.saved` 只落 providerId、`settings.changed` 只落变更项名、登录失败只落用户名+类别）。
- **性能**：审计查询按页合并，最多 1000 行参与内存排序，保留 1000 条 + 每日裁剪保证规模有界；Hook 逐 Hook 串行投递（无并发洪水）。

## 6. 已知差异与限制

1. **启停开关在真实实例不可用（代码盘点发现，未登记 §10）**：`WebhooksCard` 启停 Switch 调 `PATCH /settings/webhooks/:id`，服务端只注册了 GET/POST/DELETE + `:id/test`——PATCH 恒 404；`?mock` 演示分支实现了 PATCH，属于「mock 比真实实现更正确」（D109 教训同族）。启停目前只能通过 POST 带 `id` + `enabled` 全量更新实现，UI 未接。
2. **`checkup.done` 从不派发**：生产链路（D105 死链检测任务完成）无调用点，唯一来源是 `POST /settings/webhooks/:id/test`——订阅该事件的 Hook 只会收到测试事件（15 篇已登记）。
3. **hooks.ts 文件头注释「失败退避重试 ×3（1s/4s/9s）」与实现不符**：3 次尝试只有 2 段等待（1s、4s），「9s」不存在。
4. **`X-MF-Timestamp` 只是透传时间戳**：无接收方可校验的新鲜度窗口/重放防护实现，「时间戳防重放」是文件头注释的说法，代码只有签名 + 时间戳头。
5. **Hook 投递失败不可观测**：无逐 Hook 落库/审计/重试队列（§5）；产品与 D62③ 口径下应视为 🚧。
6. ~~**hook.secret 明文落库**~~ **已修复（D134）**：`saveHook` 走 `protectKeyForStorage`（与 Provider Key 同一 AES-256-GCM 加密层；生产无 MF_SECRET_KEY → 400 明确指引），投递/测试端点 `keyForUse` 内存解密；存量明文兼容读取、下次保存升级密文。回归 `hook-secret-encryption.test.ts`（密文落库 / 签名用原文 / 存量兼容 / 生产拒绝）。
7. **granularity / secret 无管理台 UI**：仅 API 可配；web 添加弹窗与行内都不露（产品.md §8.2 第 10 项未提，功能面窄于 API）。
8. **事件名无白名单校验**：POST 接受任意事件字符串，未知事件永不触发（死配置无提示）。
9. **系统管理四类审计落发起管理员自己的库**（18 篇已登记）：`admin.ts` 用 `store.audit` 而非 `registry.audit`，多管理员部署互不可见。
10. **入站收藏 API 未做（📋）**：D33 另一半；Webhook 产物回流目前只能借扩展自用的 `POST /api/v1/bookmarks`（鉴权随 /api/v1 bearer），无第三方文档化通道（产品.md §12 Later）。
11. **`/tidy/sensitive` 的 organized 事件计数语义**：`applied = marked`（标私密条数），与「移动」语义不同但共用同一事件——订阅方无法区分来源动作。
12. **技术方案 §8-8 描述口径**：以本节代码事实为准（触发点、重试间隔、粒度字段如上）。

## 7. 测试与验收

| 测试 | 覇盖 |
|---|---|
| `apps/server/test/security/dev-security.test.ts`「D33 集成 Hook payload」 | full 粒度 `l1_tags` 不再二次 `JSON.parse`（回归锁）；无缓存书签 tags=null 不抛错 |
| `apps/server/test/security/audit.test.ts` | 登录失败/成功入审计且 detail 无密码原文；限速入审计；撤销令牌（列表 ID 与 logout 两路）；**分页不遗漏 >500 条、同时间同内容不误去重**（D83）；注册策略未变化不重复记日志；供应商/偏好变更入审计；导航站发布/下线入审计；`GET /audit` 只读与 limit 上限；`pruneRetention` 保 1000 条；D107 死令牌裁剪回归 |
| `apps/e2e/tests/audit.spec.ts` | `?mock` 中文徽章 + 原始动作码零渲染；25/页分页（53 条 → 3 页、边界禁用）；行悬停高亮断言；注入 500 失败 → alert + 重试恢复；「刷新」回第 1 页；未知 kind →「其他操作」 |
| `apps/web/src/lib/mock.ts` | webhooks/audit 演示分支（`?mock` 走查与 audit.spec 演示段数据源） |
| **缺口** | `deliverHook` 签名/退避/guard_blocked、`dispatchWebhooks` 触发点（bookmarks/organize/context 三处）、`PATCH` 404 缺口均无自动化测试（grep hook|deliverHook 无命中用例） |

## 8. 关键决策索引

| D 编号 | 一句话结论 |
|---|---|
| D33 | 「集成 Hook」：出站 Webhook + 入站收藏 API（自建端生态）；硬护栏 = 隐私永不外发、不内置下载器模板、SSRF 防护；**入站一半未做（📋）** |
| D58 | audit_log 表（认证/令牌/配置/发布四类）+ 增长表保留裁剪；此前登录失败/限速只在内存滑窗 |
| D62 | 异步与性能规范：Hook 派发属后台非核心（异步不阻塞）；③失败可观测——Hook 是当前主要欠账面 |
| D67 | 双形态统一：认证类审计落主库（跨用户共享面），数据类随用户库 |
| D83 | 操作日志分页与可读性：25 条服务端分页、中文徽章、不按内容去重、失败可重试、注册开关无变化不记 |
| D85 | 管理表格交互规范：NumberedPagination、`.data-row` 行高亮、size="xs" 行内/分页按钮 |
| D108 | `bookmarks.purge_archived` 补 `confirm:true` 门槛 + 审计（裸调用清空 63 条归档事故） |
| D109 | 「报告 X、执行 Y」必须同一次求值；webhook PATCH 的 mock-only 实现是同族危险信号（本文档盘点发现） |

## 9. 代码地图

| 文件 | 职责 |
|---|---|
| `apps/server/src/services/hooks.ts` | `HookEvent`、`buildPayload`（隐私拦截 + 粒度）、`deliverHook`（签名/SSRF/退避）、`dispatchWebhooks`（fire-and-forget 派发） |
| `apps/server/src/routes/settings.ts` | webhooks CRUD + `:id/test`（同文件还有 providers/prefs 的审计写入） |
| `apps/server/src/routes/bookmarks.ts` | `bookmark.added` 派发；`archive-dead` / `purge-archived` 审计 |
| `apps/server/src/routes/organize.ts` | 三处 `bookmark.organized` 派发（sessions / folder / tidy-sensitive） |
| `apps/server/src/routes/context.ts` | `deps.organizeTasks.onApplied` → `bookmark.organized` 派发装配 |
| `apps/server/src/routes/audit.ts` | `GET /audit` 合并排序分页（D83） |
| `apps/server/src/routes/auth.ts` | `auth.*` / `user.registered` 审计；`token.revoked` / `password.changed`（registry） |
| `apps/server/src/routes/admin.ts` | `setup.done` / `system.registration_changed` / `user.created|updated|exported` 审计 |
| `apps/server/src/routes/nav.ts` | `nav.published` / `nav.unpublished` 审计 |
| `apps/server/src/routes/import-export.ts` | `data.exported` 审计 |
| `apps/server/src/db/store.ts` | `hook` 表方法（`listHooks`/`saveHook`/`deleteHook`/`getHook`/`enabledHooksForEvent`）、`audit` / `listAudit`、`pruneRetention`（audit 保 1000 条） |
| `apps/server/src/db/registry.ts` | 认证类审计落主库（`audit` / `listAudit`） |
| `apps/server/src/jobs/scheduler.ts` | `startRetentionPrune`（启动 + 每日，逐用户库裁剪） |
| `apps/web/src/pages/settings.tsx` | `WebhooksCard`（CRUD + 测试 + 启停）与 `AuditCard`（只读日志视图）、`AUDIT_KINDS` 徽章映射 |
| `apps/web/src/lib/mock.ts` | webhooks/audit 的 `?mock` 演示分支（含服务端不存在的 PATCH） |
| `apps/e2e/tests/audit.spec.ts` | 操作日志中文徽章/分页/失败重试/刷新回首页真浏览器用例 |
