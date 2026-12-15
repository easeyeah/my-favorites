# 任务 A · 统一检索与结果直达

> 已归档 · 2026-12-15。以下指令和状态仅记录当时的工作。接手开发请先看[当前任务](../../../开发任务/README.md)。

2026-12-15 · 已完成开发与隔离验收（D175、D176）。与[体验计划 A 卡](书签体验开发计划.md#a--统一检索与结果直达)及其通用约束、统一验收一起执行。G、B 已验收。只做 A，一次交付。本文中的接口、路由参数与测试规模是建议实现，可复用等价能力。

## 用户怎样验收

按 ⌘K 或 Ctrl+K，输入「从零构建」。即使书签已转资料，按 Enter 也能直接读到那篇资料。只记得快照里的一句话时，能看见命中片段，并打开包含这句话的那次快照。只记得目录名时，可以直接定位目录。全程无需先猜内容在哪个页签。

## 开工前

先读 AGENTS.md、功能实现规范、容器开发与更新规范、功能文档 05、11、13、16、17、20、22。检查 git status、目标文件差异、迁移和决策记录末尾。保留其他 AI 的未提交改动。先记录基线和失败用例，再直接实现。缺口以现有代码和测试为准。

| 入口 | 已核对的现状与接手位置 |
|---|---|
| 全局搜索 | `apps/web/src/components/command-palette.tsx` 目前取旧搜索前 8 条，尾项跳 `#bookmarks?q=…`。完整结果需要独立分页，保留书签批量管理入口。检查 `components/layout.tsx` 窄屏入口。 |
| 书签搜索 | `apps/web/src/lib/use-bookmark-list.ts` 与 `pages/library.tsx` 依赖纯书签结果。保留 D172 的选择范围和写入前复核，混合结果不进入批量工具栏。 |
| 资料与目录 | `pages/materials.tsx` 已有 category 参数和 openMaterialView。新增按 ID 打开能力，目标不在第一页也能打开。目录按 ID 展开祖先并选中，避免同名误跳。 |
| 现有接口 | `apps/server/src/routes/bookmarks.ts` 的 /search 关键词上限 50，语义上限 20。扩展新标签页也在调用。保留响应形状，不能拿截断结果拼全量。 |
| 字面量搜索 | `apps/server/src/db/store/bookmarks.ts` 的 search 会删除 % 和 _，可能留下匹配全库的模式。补字面量回归，共享转义或等价匹配逻辑，空查询不返回全库。 |
| 快照 | `routes/snapshots.ts` 与 `views/snapshot.ts` 已有 MHTML 查看流程。提取逻辑可下沉至公共服务，保留安全查看器，索引不保存原始 HTML。 |

## 同一次交付的实施顺序

1. **先锁定契约和样本。** 建议新增受现有账号鉴权保护的 `GET /api/v1/search/unified?q=…&page=1&pageSize=10`，支持语义开关。结果含稳定 ID、类型、标题、命中字段、纯文本片段、主目标及其他可用目标的类型与 ID。响应含去重后总数、页码、实际模式、索引进度与失败状态。保留旧 /search。不得扩大公开站、MCP 或匿名权限。
2. **统一可见范围与排序。** 汇集书签标题、URL、备注、已存正文与摘要、资料标题与内容、目录路径和可读快照。先按当前用户、私密开关和各资源生命周期过滤，再按关联 ID 合并、排序、计数、分页。精确标题、前缀、部分标题、路径、正文依次优先，其余字段明确固定顺位。时间和稳定 ID 处理同分。不同账号、同名目录、同标题不同来源不能误合并。已转资料以资料为主目标，保留有权限的关联入口。多份快照必须保留实际命中的快照 ID。
3. **本地索引。** 复用已有文本，缺失的快照正文走受限后台解析，支持存量回填、重启续跑、失败原因和重试。新增、替换、删除、隐私清理、转资料与撤销后都要验证。写回前复核用户、源版本和可见状态，防旧任务复活已删除内容。索引滞后时读侧仍按实时权限过滤。禁执行脚本、联网补抓、在查询中逐个读文件。按 D62 设置有依据的并发和资源预算。迁移只追加，测旧库升级和备份。
4. **前端直达。** 复用现有命令面板、键盘操作、页面跳转、网址打开和语义开关。每行展示来源、命中依据及片段。完整结果使用 NumberedPagination，默认 10 条。保留书签原网址直达，资料打开阅读详情，目录定位树节点，快照经现有鉴权查看器打开。目标消失或失权时清空旧内容并提示重搜。保留原页返回路径。语义增强不丢其他来源的关键词命中，无模型时准确标明降级。同步维护 mock。
5. **切换和异常。** 使用 D174 的 usePrivateVisible。关键词、页码、账户、私密范围或语义模式变化后，旧响应不能覆盖新状态。关闭私密时立即移除旧片段、计数、目标和已打开的敏感详情，覆盖同页和跨标签页。不得在日志、地址参数或错误中暴露凭据、快照正文。零结果、加载、失败、离线、索引未完成均应有清晰反馈，不能误报无结果。

## 必须交付的证据

| 验收组 | 最低证据 |
|---|---|
| 找回与直达 | 每个字段独有合成短语。断言命中字段、片段、目标 ID 和点击后的真实对象。资料移除、撤销转资料、多版快照、同名目录、第一页之外的目标全部覆盖。 |
| 排序与分页 | 至少 23 个同分来源跨 3 页，含多字段和多快照命中。断言总数、顺序、无重复和漏项。中英文、空白、%、_、反斜杠均有断言。 |
| 隐私 | 两个账号、无凭据、公开站和 MCP 各测边界。私密开关关闭时故意延迟旧响应，核对完整 JSON、界面和总数。多标签页关闭私密后内容不得重现。 |
| 索引 | 用合成 MHTML 验证现有编码、损坏文件与脚本不执行。覆盖后台索引中断、重试、删除与晚到写回。确认关键词查询不触发出站或快照扫描。 |
| 体验 | Edge 验证快捷键、方向键、Enter、Esc、分页、返回、快速改词、离线和无模型。提供 320/390/768/1360px 脱敏截图，验证无横向溢出。 |
| 性能与兼容 | 同一合成库前后对照，建议 5000 书签、500 资料、100 份快照。写明文件总量、环境、冷启动、索引耗时、查询次数与 p50/p95、数据库增量、容器峰值内存和镜像体积。按仓库 NAS 红线验收。复测旧 /search、扩展新标签页、D172 批量操作和 D174 隐私同步。 |

## 收尾

- 服务端集成用 makeEnv，Edge 用隔离 fixture、临时浏览器目录和单 worker。禁止向真实收藏库、真实浏览器收藏夹写测试数据，禁止向外部模型发送用户内容。不得通过关闭隐私校验让用例通过。
- 执行 pnpm -r typecheck、pnpm test、git diff --check。先构建当前源码的 server、web，涉及扩展再构建 extension。运行新增统一检索 E2E，核对现有 library-query-scope、materials、material-convert、snapshot-probe、organize-version-detail 等相关用例，补缺失的旧搜索回归。不得使用旧 dist 作为证据。
- 按 D93 成对完成构建、开发容器更新、健康检查及资源文件比对。报告真实迁移与备份、未运行的用例和原因。更新活文档、编号篇、changeset，新增决策用下一个可用编号。只交付 A，不顺带改新标签页布局或其他任务，不提交、推送、发版。
- 最后按体验计划的交付回执逐项附证据，列出实际改动文件和复验命令。没有验证的项目明确标出。

## D176 交付回执

2026-12-15。接手 D175 未提交的本地实现，未执行 Git 提交、推送和发版。真实开发库只执行正常升级和只读核验。功能数据来自 makeEnv 临时库、Edge 临时配置和隔离 fixture。

### 复现、根因和处理

| 复现场景 | 处理位置与结果 |
|---|---|
| 域名禁读后查看返回 403，搜索仍暴露正文与数量 | `db/store/search.ts` 的 snapshotScope 统一筛选。查看、下载和索引使用 shared 同一策略，即使显示私密书签也不授予快照权限 |
| 文件清理失败后回填复活，普通删除后派生正文仍在 | v38 触发器覆盖删除、替换、待删和转私密。回填只接受有主记录的快照，提交复核当前账号库、写入闸、源代际及权限。保留原文件既有生命周期 |
| 修改关键词立刻按 Enter 跳到旧结果 | CommandPalette 按请求范围隔离数据，防抖期间不打开旧对象，关闭时取消请求。初始清空在首帧前完成 |
| 搜完整目录路径为空 | folderPathMap 先计算路径，再把命中目录 ID 用于书签候选和定位。按 ID 展开祖先，列表刷新不重复定位 |
| 恢复书签仍打开资料，同一书签多版快照只有一个入口 | 以 materialized_at 和有效资料共同判定，恢复后可从附加入口继续阅读。快照按实际命中时间和 ID 区分。原网址点击前重新查询 |
| 回填阻塞、合法大文件跳过、失败没有恢复入口 | 单线程后台解析、每批五份、上传与索引共用 20 MiB，最多保留前十万字符。失败原因按安全分类返回，支持重新排队 |
| Edge 新快照无法上传 | 扩展共用 saveAsMHTML 和 Blob 字节读取。实测过一次临时文件消失，回调内立即读取，仅该类错误在再次检查隐私和标签页后重拍一次 |

### 验收证据

- `pnpm -r typecheck`、`pnpm test`、`git diff --check` 通过。Shared 168、AI 8、扩展 202、Server 814、Web 85，共 1277 项，Turbo 复用了未变化包的结果。Server 统一检索 13 项，包括跨库、匿名、MCP、公开站、编码、20 MiB、重试、晚到写回和 23 个同分对象跨三页的稳定顺序。
- `pnpm --filter @mf/e2e test tests/unified-search.spec.ts --repeat-each=2` 两轮共 12 次通过。真实 fixture 验证资料阅读、原网址、同名目录、指定快照版本、离线、无模型和重试。延迟响应和页外私密详情通过拦截合成响应验证跨标签页撤权。
- `pnpm --filter @mf/e2e test tests/extension.spec.ts -g 'newtab|D176' --repeat-each=3` 三轮共 9 次通过。Edge 扩展使用隔离服务下发的隐私规则，实际捕获由测试提供的中文页，验证上传、检索和查看。
- `pnpm --filter @mf/e2e test tests/library-query-scope.spec.ts tests/materials.spec.ts tests/material-convert.spec.ts tests/snapshot-probe.spec.ts tests/organize-version-detail.spec.ts` 12 项通过，1 项跳过。旧探针默认要求显式开启外网且仅为占位断言。本次未跑外网站点矩阵、全仓 E2E 或真实外部模型。
- Edge `?mock` 截图 A176-320、390、768、1360 随会话交付。页面 scrollWidth 分别等于 320、390、768、1360，面板宽度依次为 320、390、576、576，无横向溢出。

### 性能与部署

在 macOS、Node 24.22.2 上用相同生成规则分别创建临时库，5000 书签、500 资料、100 个 MHTML 共 2022300 字节。每次轮询 Probe、needle、Probe427、absent，共 40 次本地 app.request。计时不含灌数。每组仅一次采样，耗时包含系统负载波动。

| 指标 | 接手时 D175 | D176 |
|---|---:|---:|
| 临时 app 冷初始化 | 24.85 ms | 56.38 ms |
| 100 份索引完成 | 45.58 ms | 1012.37 ms |
| 平均 SQL prepare 次数，含中间件 | 9.075 | 9.075 |
| p50 / p95 | 8.12 / 22.05 ms | 6.89 / 25.18 ms |
| 索引正文带来的数据库页增量 | 2027520 B | 2027520 B |

后台索引总耗时增加。原实现同步占用请求线程，新实现每批创建独立线程并复核权限，索引进行中可以响应查询。本组 p95 略有上升，未据此认定整体加速。页增量不含迁移元数据和原始文件。

- 执行 `pnpm --filter @mf/server build`、`pnpm --filter @mf/extension build`、`pnpm --filter @mf/web build`、`docker restart my-favorites-server`、`docker compose -f docker/docker-compose.dev.yml up -d --build server`。最后一次 Web 调整已再次构建、重启并逐文件比对首页及全部 assets。开发实例 /healthz 正常。用户日常浏览器的扩展仍需重新加载。
- 开发容器挂载源码时自动完成主库和 59 个用户库的 v37→v38 升级。逐库只读确认版本，60 份迁移前备份均为 v37 且 PRAGMA quick_check 返回 ok。
- 生产镜像命令为 `docker build --target prod -t my-favorites:d176-smoke -f docker/Dockerfile .`。测试镜像使用隔离数据卷、关闭外部网络，内存取 cgroup memory.peak，包含容器内的 HTTP 压测客户端。
- ARM64 生产镜像 243060623 字节，峰值内存 206041088 字节，均在 NAS 预算内。从启动命令到首次健康响应 617 ms，首次检索时 4 份已完成、96 份仍在处理。启动后 1557 ms 观测到 100 份均可检索。40 次容器内 HTTP 请求 p50 为 9.05 ms，p95 为 27.77 ms。接手前未保存相同负载的生产容器峰值，不能作该项前后比较。

### A 工作区文件

含接手时已有的未提交实现与本次修改，不含工具个人目录。旧 GET /search 仍供扩展与批量管理使用。新增的管理端接口、权限和版本见技术方案、决策 D176 和 changeset。

- `.changeset` 下的 `unified-search-d175.md`、`unified-search-web.md`、`snapshot-edge.md`
- `.` 下的 `AGENTS.md`
- `apps/e2e/tests` 下的 `extension.spec.ts`、`unified-search.spec.ts`
- `apps/extension/entrypoints` 下的 `background.ts`
- `apps/server` 下的 `package.json`
- `apps/server/src` 下的 `app.ts`、`index.ts`
- `apps/server/src/db` 下的 `migrate.ts`、`store.ts`
- `apps/server/src/db/store` 下的 `bookmarks.ts`、`materials.ts`、`nav.ts`、`privacy.ts`、`search.ts`
- `apps/server/src/jobs` 下的 `scheduler.ts`
- `apps/server/src/routes` 下的 `search.ts`、`snapshots.ts`
- `apps/server/src/services/search` 下的 `mhtml-text.ts`、`rank.ts`、`snapshot-index.ts`、`unified-search.ts`
- `apps/server/src/views` 下的 `snapshot.ts`
- `apps/server/test/search` 下的 `unified-search.test.ts`
- `apps/web/src/components` 下的 `command-palette.tsx`、`layout.tsx`
- `apps/web/src/lib/api` 下的 `resources.ts`、`types.ts`
- `apps/web/src/lib/mock/handlers` 下的 `bookmarks.ts`
- `apps/web/src/pages` 下的 `library.tsx`、`materials.tsx`
- `docker` 下的 `Dockerfile`
- `docs` 下的 `书签体验开发计划.md`、`产品.md`、`任务A-统一检索与结果直达.md`、`决策记录.md`、`技术方案.md`
- `docs/功能设计文档` 下的 `05-页面快照.md`、`11-资料库.md`、`13-内容摘要与语义向量.md`、`16-管理台书签库.md`、`17-管理台框架与首页.md`、`20-隐私保护与出站守卫.md`、`22-后台任务与数据保留.md`
- `packages/shared/src/domains/content` 下的 `search-like.ts`
- `packages/shared/src` 下的 `index.ts`
- `packages/shared/src/testing` 下的 `search-like.test.ts`
