# AGENTS.md — my-favorites 项目规范（AI 会话必读）

> AI 辅助开发项目。任何接手本仓库的 AI 会话先读完本文件再动手。
> 文档入口：[docs/README.md](docs/README.md)。权威现状文档：[`docs/产品.md`](docs/产品.md)（功能与状态）、[`docs/技术方案.md`](docs/技术方案.md)（架构/API/数据模型）、[`docs/决策记录.md`](docs/决策记录.md)（D1–D108，只追加）。**提交信息规范**：[`docs/开发规范/提交与发版规范.md`](docs/开发规范/提交与发版规范.md)（D90，代写提交前必读）。**容器开发与更新规范**：[`docs/开发规范/容器开发与更新规范.md`](docs/开发规范/容器开发与更新规范.md)（D93，功能开发完成后的收尾必读——不更新到容器不算交付）。
> 原型 `docs/原型/`（17 屏 + 流程图）**已冻结，仅作历史参考，其中部分界面已被推翻（侧栏聊天、popup 页签、三档新标签页）**——界面规范以本文件「管理台 UI 设计规范」节为准，改动直接落 `apps/web` 代码并用 `?mock` 演示模式验收。

## 项目一句话

把失控的浏览器书签堆，用 AI 整理成一个每天使用的个人导航主页。**当前交付形态 = MV3 扩展 + 自建 Docker 单容器服务端（SQLite）**；官方云 SaaS 与纯本地扩展为规划形态（D15，勿把预留当已实现）。

## 技术栈（已定，勿更改选型，有异议先提出讨论）

- **TS 全栈 monorepo**：pnpm + turbo；Node ≥22
- 扩展：Manifest V3 + WXT + React 19 + Tailwind v4（options 页是原生 DOM 例外）
- 服务端：Hono（Node）；自建 **node:sqlite 内置驱动**，SQL 集中在仓储层 `apps/server/src/db/store.ts`（ORM 后置到云端引 PostgreSQL 时评估）
- 队列/调度：**现状无框架**——浏览器镜像走 SQLite 表 `pending_browser_ops`，后台任务走 setInterval；📋 云端规划 pgboss/JobQueue 抽象，**不引入 Redis**
- LLM：`packages/ai` 统一出口，OpenAI 兼容协议 + `providers.json` 纯数据注册表（15 预设）；无 BYOK/env LLM 时全线降级规则引擎
- 正文提取：**无 Readability/linkedom 依赖**——扩展注入脚本取 `innerText`（2 万字截断），服务端 guardedFetch + 正则 meta/粗取正文；快照以扩展 `chrome.pageCapture.captureMHTML` 为主通道
- 向量：content_cache.embedding（JSON）+ 内存余弦 + k-means-lite 聚类，无外部向量库

## 仓库结构（实际）

```
apps/extension   # WXT 扩展，6 个 entrypoint：background / popup（单面 D46）/ newtab /
                 #   options（原生 DOM）/ welcome（4 步引导）/ viewer（快照查看器）
                 #   无 sidepanel（D42 删）、从未有 offscreen
apps/server      # Hono API + 静态托管管理台 + 公开导航站 /s/:slug 渲染（云端/自建同代码，env 区分）；内部按层分目录，见下
apps/web         # Web 管理台（React + shadcn/ui；?mock 演示模式在 src/lib/mock.ts）
apps/e2e         # Playwright（加载未打包扩展 + 真服务端）
packages/shared  # 领域模型、zod schema、URL 规范化 v2、分类/隐私/敏感词/站点信号引擎、netscape、widgets
                 #   黄历走子路径 @mf/shared/almanac（不进服务端 bundle）
packages/ai      # providers.json + OpenAI 兼容 llm-client（审核错误识别）
docker/          # Dockerfile（dev/prod 多目标）、compose.dev.yml、compose.full.yml、llm-mock.mjs
```

不存在 `packages/ui`；三端无共享组件包（扩展内 BrandHeader 不发包）。

### 服务端目录分层（D106，2026-11-29 定稿；新文件按下表归位，违反=返工）

```
apps/server/src/
├── index.ts · app.ts · version.ts   # 进程入口 / HTTP 装配根（中间件 → 鉴权 → 逐个挂载路由）/ 版本
├── routes/     # HTTP 薄壳：解析参数、判权限、组响应；按资源一文件，统一签名 mountXxx(api, ctx)
├── services/   # 业务层：pipeline · sync-apply · favicon · hooks · site-analysis · user-export · events
│               #   + organize/ materials/ maintenance/ embedding/ 四个子域
├── views/      # 服务端渲染模板：nav（导航站）· snapshot（快照净化查看器）
├── jobs/       # 后台任务启动器 scheduler（index.ts 逐个拉起的 start*）
├── db/         # 数据层：connection（node:sqlite 连接）· migrate · store（全部 SQL）· registry · tenancy
└── security/   # 认证与凭据：security（鉴权中间件/限速/首启）· auth · password · nav-auth · secret-box · fetch-guard · hash
apps/server/test/<领域>/   # 集成测试（makeEnv 起整套 app）：app bookmarks inbox organize materials sync maintenance security
```

1. **依赖只向下**：`routes → services → db`，`security` 横切；`services` / `db` 不依赖 Hono（`services/materials/mcp.ts` 是协议处理器，唯一例外）。`routes` 不写 SQL、不手写事务——数据访问与多语句事务一律收进 `db/store.ts`（D106 登记的 6 处内联 SQL + 2 处手写事务欠账已于 D107 清零）
2. **加路由**：写进 `routes/` 对应资源文件；新资源 = 新文件 + 在 `app.ts` 挂一行。同前缀里静态段必须先于 `:id` 段注册（`/bookmarks/top` 先于 `/bookmarks/:id`、`/materials/facets` 先于 `/materials/:id`）；各资源前缀互不遮蔽，模块间挂载顺序无关
3. **加后台任务**：启动器写进 `jobs/scheduler.ts`，由 `index.ts` 拉起；任务本体按领域放 `services/`
4. **加测试**：走 `makeEnv()` 的集成测试进 `test/<领域>/`，文件名按它锁住的行为或决策命名；不起 app 的纯单测留在模块旁（`foo.test.ts`）
5. **不回平铺**：`src/` 根目录只允许 `index.ts / app.ts / version.ts`；`db/store.ts`（3426 行）、`services/pipeline.ts`（1473 行）、`db/migrate.ts` 本次未拆——要拆先单独立项评估

## 常用命令

```bash
pnpm install                     # 安装
pnpm dev                         # turbo 全量 dev
docker compose -f docker/docker-compose.dev.yml up   # 服务端必须跑在 Docker 里
docker compose -f docker/docker-compose.dev.yml --profile multi-instance up -d   # 可选第二实例 :3100（完全同形态，仅地址/数据卷不同）
pnpm --filter @mf/extension dev  # 扩展 WXT HMR（连接 http://localhost:3000）
pnpm --filter @mf/web build      # 改 web 必须重新构建（服务端从 web-dist 托管；**构建后真实实例界面立刻更新**）
docker restart my-favorites-server   # 改 server / packages 后必须显式重启收尾（tsx watch 能跟随挂载热重启但不可依赖——D106 实测它会撞上改动中间态；重启保证完整冷启动与迁移应用）
docker compose -f docker/docker-compose.dev.yml up -d --build server   # 依赖 / Dockerfile 变更后重建镜像
pnpm seed                        # 生成边界情况书签集
pnpm test                        # 单元 + 集成
pnpm --filter @mf/e2e test       # Playwright E2E（改扩展后先重新构建）
docker build --target prod -t my-favorites:ci -f docker/Dockerfile .   # 生产冒烟（<300MB / ≤250MB）
```

**功能开发完成的收尾 = 构建 + 更新容器 + 验证生效 + 如实报告**（细则见《容器开发与更新规范》D93）：改 web → `pnpm --filter @mf/web build`；改 server / packages → `docker restart my-favorites-server`；依赖或 Dockerfile 变更 → 重建镜像；改扩展 → 构建并提醒用户在浏览器重新加载。`web build` 与 `restart` 必须成对做完（只做一半 = 新界面配旧服务端的半部署）；跑 E2E 也会触发 web 构建，之后同样要收尾。重启会自动应用待执行的迁移并逐库备份，交付说明须写明实例状态与迁移结果。

## 硬性红线（违反=PR 不通过）

1. **NAS 资源红线**：自建容器运行内存 <300MB、镜像 ≤250MB（node:22-alpine 基线约 235MB，约束为"bundle 级增量，禁止整包 node_modules 进运行层"；server 以 esbuild bundle 交付）；SQLite 单文件；必须支持 ARM64
2. **隐私不可绕过**：隐私域名校验在 `packages/shared` 引擎内部执行（五动作：读正文/上传/调模型/服务端抓取/快照），设备端策略未加载时保守拒绝；任何抓取/AI 调用前强制校验，不是可选步骤
3. **用户数据安全**：删除类操作永不自动执行（AI 只出建议清单）；AI/自动整理采用「直接生效 + 可撤销」（D27），AI 产生的所有移动必须写入 `organize_version` 且撤销入口可达（手工拖拽/逐条 PATCH 是用户直接操作，不写版本——产品.md §10⑫ 已登记此差异）
4. **版权红线**：公开导航站永不展示快照内容，仅站点级元数据+摘要（且仅限 D23 显式发布集合；D30 文章/详情页不进公开投影）
5. **导入不进收纳盒**：`ingest` 直接落映射目录，走两阶段整理；收纳盒只接"以后随手丢"的增量
6. **不更新容器不算交付**：功能开发完成后必须把改动更新到运行中的开发容器并验证生效（web 构建 / 服务端重启 / 依赖变更重建镜像成对做到），再写交付说明；交付说明须如实写明真实实例的状态、执行过的命令与数据库迁移结果。只构建不重启、或声称「未部署」而实例已被更新，一律视为未交付（D93）

## 管理台 UI 设计规范（2026-11-18 定稿 · D39 修订主色，违反=返工重做）

1. **视觉基调 = shadcn 结构 + 品牌靛蓝主色**（D39，母版 `assets/brand/`）：zinc 中性色不动；主色 = 中靛蓝 `#4F46E5`（主按钮/激活页签/选中态），hover 加深 `#4338CA`，焦点环靛蓝；彩色只做两类用途——品牌主色 + 语义标注：失效=红 / 疑似=琥珀 / 正常=绿的小圆点与徽章。品牌色板其余三色（#C7D2FE/#1F2937/#F4F6F9）只用于品牌物料不进控制台；不做品牌渐变、不做彩色头像块、不自创配色
2. **布局**：顶部轻导航（logo 一行、导航页签第二行）+ 居中窄栏 `max-w-[920px]` 随页面自然滚动。禁止全屏侧栏壳、悬浮窗、点阵画布、框中框、页面级内部滚动条（固定高度区可用 `.scroll-slim` 细滚动条）。**页签标题统一口径**：h2 = 页签同款 lucide 图标（size-4）+ `text-lg font-bold`，副标题 `text-[13px]`——与导航站基准一致（PageHeader 用 icon 参数），不得出现无图标/text-xl/串号图标
3. **禁边框分层**：层次靠 shadow 与 `bg-muted` 浅底圆角条；边框仅限功能必需件（输入框 / Sheet·Dialog 浮层 / 上传虚线框 / 模板选择这类选择器）
4. **表格与列表（强制）**：所有数据表格与行式数据列表必须具备整行 hover / focus-within 浅底高亮（复用 `.data-row`，真实 table 数据行有全局兜底），不得遗漏只读行；高亮不代表整行可点击，无动作不加 pointer。**行内及分页按钮统一小号 `size="xs"`（h-7、text-xs，图标约 14px），图标按钮也不得超过 28px；顶部工具栏/弹窗按钮保持原尺寸**，形成层级辨识。分割线必须是独立元素（不挂在圆角行 border 上，与圆角解耦）；行内信息位 ≤4 个
5. **页面结构**：高频路径默认露出；低频/高级操作折叠或收进弹窗/页内栏；设置二级页用 hash 路由 `#settings/<sub>`；说明文案压成一行；主操作按钮无改动时置灰显示「已保存」类状态。注意：**版本历史是书签库右栏互斥面板（不是 hash 二级页）**，导航站发布设置是页内三栏（不是二级页）
6. **首页哲学**：产品自动替用户处理，不给用户派任务——首页=问候 + 自动化承诺条 + 已完成的自动动态（可撤销）+ 内容浏览 + 安静事实行；禁止待办清单（「今日建议」形态已被否）
7. **整理 = 功能点行式列表**（点了就跑，结果区/弹窗化），不做聊天框（D42）；撤销 = 逆放 diff 生成新版本，版本历史面板是唯一安全面
8. **能力模块（现状注意落差）**：注册表 `apps/web/src/lib/modules.ts` 当前只有 **navsite / ai 两个可关开关**（localStorage，core 不可关；收纳盒与整理已并入 core）；仅 navsite 真正门控页签，ai 开关暂无行为门控，**服务端路由不感知模块、无条件全挂载**——「服务端按模块挂路由/定时任务随模块启停」是未完成的模块化切片，勿当成现状写代码或文档
9. **带前缀的显示名走唯一归一函数**：收纳盒显示名必须经 `inboxLabel()`（剥前导 emoji 再补恰好一个，兼容数据层自带「📥 收纳盒」的 D36 命名）——禁止手拼 `📥 ${name}`；回归锁 `apps/e2e/tests/inbox-label.spec.ts`（真实库断言恰一个图标）
10. **迭代方式**：改 `apps/web` 代码 → `?mock` 演示模式（`lib/mock.ts` 网络层拦截）→ 浏览器逐页截图自检（标准：像 shadcn 官方 demo 一样干净）→ 交付；不再走原型评审

## 异步与性能规范（2026-11-21 定稿 · D62，违反=返工）
### 管理表格补充规范（强制）

- 所有管理功能的数据表格及行式数据列表必须支持**页码分页**：统一复用 `NumberedPagination`，显示总条数、当前页/总页数、上一页、可点击页码、下一页；当前页品牌色高亮，大量页码采用首尾 + 当前页窗口 + 省略号，不得只给上下页或以无限滚动/加载更多替代。
- 默认每页 10 条；操作日志等密集只读数据可 25 条。筛选条件变化回第一页，增删后校准合法页码；边界禁用翻页，加载中禁重复请求，页码按钮带 `aria-current="page"`。新功能与改动到的旧管理列表必须遵守，存量未统一的列表应在后续改动时迁移，不得声称已全量改造。
- 所有数据行必须整行悬停/键盘焦点高亮；行内按钮及分页按钮（上一页/页码/下一页）统一用 `size="xs"`（28px、text-xs），顶部/弹窗操作保持原尺寸，独立分割线不与圆角行耦合。


1. **判据一句话**：某任务慢了或失败了，用户当次操作的目的是否仍达成？仍达成=非核心（装饰：图标/封面；增强：摘要/向量化；后台：探测/清扫/回填），不达成=核心（列表/详情/编辑/收藏落库/同步收敛/鉴权）。非核心任务**不得阻塞核心路径**
2. **非核心任务三件套，缺一即返工**：① 异步——不 await 在核心请求路径里，触发即返回（进度可查或结果可迟到）；② 限流——全局并发闸（前端参照 `lib/favicon.ts` 信号量 ≤2，服务端出站抓取同理），禁止「每行一发」无上限并发——HTTP/1.1 每源仅 6 连接，装饰洪水会饿死数据请求（D60 真凶）；③ 失败可观测——禁止静默 catch（D40/D57 教训），失败原因落库（fail_reason/负缓存/状态表）或挂兜底定时器，自动类动作保留可撤销
3. **豁免**：用户显式发起且有进度反馈的长任务（AI 整理、死链探测）允许同步等待，但必须可中止（参照 `/maintenance/links/run/stream` SSE 进度流模式，断开即停）
4. **出站抓取必带整体预算**：多候选串行链（favicon.ico→首页→link）必须设单次解析总 deadline（参照 D60 favicon 12s），不允许多个 15s 级超时无上限串联；一律 guardedFetch + 隐私判定前置（红线②不因异步豁免）
5. **排障顺序**：用户报「XX 慢」先看 `docker logs my-favorites-server` 每请求耗时分布（Hono logger 自带 ms）——服务端快而体感慢 = 查浏览器侧连接占用/渲染，别优化错层

## 根因修复规范（2026-11-29 定稿 · D102，违反=返工）

> 缘起：同一轮交付连续出现三类补丁式修复——横切原则只装一个入口（D98 落点门槛漏了规则路径）、针对具体站点打特判（GitHub README 直取通道被用户否决）、一刀切常数挡死大页（500KB 抓取预算把显式转资料全部堵死）。用户拍板：**一定要从根源解决，反补丁思维提升为项目管理约束。**

1. **禁止场景特判，只改核心引擎**：修复不得针对具体站点、URL 形态、页面类型写专属通道或兜底。写特判前必须回答「第 10001 个网站遇到同样问题怎么办」——答不上来就是补丁。正确姿势 = 抽象回引擎参数或能力（案例：README 直取通道撤净 → `crawlBudget` 抓取预算按语境分级）。
2. **原则必须装在汇聚点**：任何横切原则（新目录门槛 / 本地目录优先 / 转资料书签去留 / 隐私前置）不得只装在一个入口。发现一个入口需要补丁 = 信号，必须全链路盘点同类触点并把实现收口到共享单点，让未来新增入口自动继承（案例：D98→D99 落点解析收口 shared folder-match、D100 判定内核收口 material-judge、D101 锚点收口 anchorConvertedBookmark）。
3. **修复前三问**（动手前自检，答案写进交付说明）：① 这是通例还是个例？个例背后必有通例；② 修完后全部同类入口行为是否一致？不一致 = 补丁；③ 原则放在哪个汇聚点才能被未来入口自动继承？
4. **常数即决策**：魔法常数（抓取预算 500KB / 置信闸 0.85 / 判定摘要 1200 字）都是产品与资源决策——必须命名导出（`crawlBudget`、`MATERIAL_JUDGE_CONFIDENCE`）、写明依据、需要语境差异时分级而不是复制粘贴多份。
5. **失败必须可解释**：面向用户的操作失败，响应契约必须带结构化原因（error/hint 字段），前端映射为人话文案与下一步动作；禁止裸状态码 + 通用文案（案例：转资料「HTTP 400」吞掉真实失败原因）。
6. **被否决的方案当场撤净**：不留「反正有用就留着」的特判死代码（案例：README 通道、文字按钮方案）。

## 提交与版本

- Conventional Commits 强约束（D90：type/scope 受控、标题 ≤72、破坏性改动写 BREAKING CHANGE），本地 husky 与 CI 双层校验
- **提交信息规范（D90，细则 [`docs/开发规范/提交与发版规范.md`](docs/开发规范/提交与发版规范.md)，违反=返工）**：
  - 标题 `type(scope): 摘要`：type 取 11 种受控值（feat/fix/refactor/perf/test/docs/build/ci/chore/revert/style）、scope 取 12 个受控值（server/extension/web/shared/ai/e2e/docs/ci/docker/deps/release/repo，可省略）；摘要写结果与动机、≤72 字符（含前缀）、不加句号、D 编号放尾部
  - 正文三段（动机 / 关键实现 2–5 条 / 验证与影响）；破坏性改动必须写 `BREAKING CHANGE:` 页脚（DB 迁移、API·配置不兼容、扩展权限变更）
  - 一个提交一件事：跨端功能按端拆 2–3 条（同一 D 编号），禁止「功能 + 全仓格式化 + 依赖升级 + 文档」混提，禁止跨切片大合流（无法单独 revert、对不上 changeset）
  - 门禁：本地 `husky commit-msg` 拦格式；CI 全范围校验（PR 比 `merge-base origin/<base>`，push 比 `before..after`，多提交一并查）
- **changeset（`@changesets/cli`，版本与 CHANGELOG 单一来源）**：
  - 功能合入随提交附 changeset：`pnpm changeset` 选包与升级级别、写变更说明，生成 `.changeset/*.md` 一并提交；`.changeset/config.json` 与 md 必须入库（发版输入，不是本地产物）
  - CI 门禁 `pnpm check:changeset`（`scripts/check-changeset.mjs`）：PR 触达 `apps/*/src`、`apps/extension/entrypoints`、`packages/*/src`、包清单或 `docker/` 时必须新增 changeset；纯文档/测试/CI 改动放行。发版 PR 用提交信息 `[skip changeset]` 声明
  - 发版：`pnpm run version`（消费全部 md，升 `package.json` 版本并生成各包 `CHANGELOG.md`）→ 提交 → 按规范打 tag `<app>-vX.Y.Z`（CI 监听 `server-v*` / `extension-v*` / `web-v*`）
  - 服务端版本号单一来源 = `apps/server/package.json`（`src/version.ts` 构建期内联，`MF_VERSION` env 可覆盖）；`@mf/e2e` 不参与发版（config `ignore`）
- DB 迁移只前进不回滚（`apps/server/src/db/migrate.ts`，当前 v22）；自建端仅在有待应用迁移前自动 VACUUM 备份（无定时备份）
- **功能变更必须回写活文档**：改 `docs/产品.md` / `docs/技术方案.md`（不再递增文档版本号）；新决策追加 `docs/决策记录.md` 下一编号；半成品标 🚧 并登记进产品.md「已知实现差异」一节（D48）

## 本地测试（Docker 优先）

服务端一律在本地 Docker 运行（开发环境即自建端形态）。LLM 三档切换只改 `LLM_BASE_URL`：`llm-mock`（默认，CI 稳定）→ 本机 Ollama → 真实端点。测试四层：shared/ai 单测 / server API 集成（vitest）/ Playwright E2E（加载未打包扩展）/ 镜像冒烟。走查以「真实数据 + 真机/浏览器截图」为准——静默 catch 曾让 /bookmarks/top 与 popup suggest 两处功能长期失效（D40、产品.md §10①）。

## 当前进度（详细来龙去脉见 docs/决策记录.md）

- [x] 已交付基线：导入双通道、收纳盒两阶段流水线、整理 act+undo 与版本内核、导航站（4 模板/显式发布集合/密码）、管理台四页签+设置八分区、迁移 v1–v8 与迁移前备份、Docker 冒烟、AGPL-3.0、GitHub 远端（easeyeah/my-favorites）
- [x] 安全可信基础（D14–D25）：隐私五动作引擎、SSRF 出站守卫、令牌摘要/首启 setup/限速、BYOK Key 加密、保守 URL 键、统一事务内核、可见性边界
- [x] 原型评审与品牌（D26–D39）：管理台重写、品牌靛蓝、功能点化整理、树形书签管理、单站点导航站、?mock 演示模式
- [x] 原型驱动补齐与后续修订（D29–D45）：onboarding 四步、右键三菜单+快捷键+页内轻提示、收纳盒状态机、D33 出站 Hook、快照查看器、整理偏好；D40 新标签页极简（废弃三档）；D41 页脚小组件（IP/天气/黄历，出厂全关）；D42 AI 聊天下线；D43 敏感内容旁路；D44 受控镜像删除；D45 浏览器重排
- [x] 2026-11-20：D46 popup 单面化（取消 ptabs，歧义条目内内联）、D47 原始 favicon 抓取端点、扩展透明底图标、**D48 文档治理（活文档+归档，本文档同步重写）**
- [x] **收藏夹双向直接同步（D49，2026-11-20）**：用户「太复杂没法用」→ D44/D45 补丁形态收敛为单一总开关「与浏览器收藏夹同步」（默认关）；开启即全量对齐 + 10min/事件双向收敛（增删改移序全同步、冲突后发生效、/sync/apply 幂等落库带发起设备防回环、基线快照即合并点）+ 大规模删除保险丝；退役四入口（导入/反向同步/重排/同步删除开关），manifest 补 alarms 权限。server 161（新增 6）+ E2E 22（新增双向同步全链路，揪出 alarms 权限缺失与 UI 覆写竞态并修）
- [x] **动作即同步（D50，2026-11-20）**：用户「有动作就触发，没人等 10 分钟」——服务端 ChangeHub + /events/stream SSE 门铃（只推『有事发生』、1s 合并、20s 心跳）+ Store.onRecorded 钩子；扩展 fetch 流式消费 3s 防抖触发 tick，兜底告警 10min→1min、书签事件防抖 45s→8s；任一侧动作秒级收敛。server 164（+3）+ E2E 23 过 1 跳（新增零手动收敛真机用例 9.6s）+ 真实服务端冒烟 1.5s
- [x] **收纳盒同步豁免与重复壳自愈（D51，2026-11-21）**：用户实机 3 个重复「📥 收纳盒」——D49 引擎读侧跳过收纳盒子树但写侧（放置）没豁免，每轮新建同名壳。修复：inboxFolderId 全链路豁免 + mergeDuplicateInboxFolders 存量自愈（align/tick 自动跑）；E2E 24 过 1 跳（新增回归）
- [x] **书签编辑补全 + 行右键菜单（D52，2026-11-21）**：PATCH 补 url（canonical 重算/撞库 409/正文缓存作废/进日志）+ description；同步引擎库侧改 URL 浏览器节点跟随；管理台详情内联编辑表单（标题/URL/备注）+ 列表行右键菜单（七项动作全复用）；原生收藏夹右键平台不可定制已实锤并写入约束。server 167(+3) + E2E 25(+1)
- [x] **同步基线竞态修复（D53，2026-11-21）**：用户「浏览器删了库没删」——tick 结尾重扫覆盖基线吞掉运行窗口期的删除；改基线为增量维护（引擎动作登记 base）+ treesDiffer catch-up 补轮，align 同修；E2E 新增零手动删除收敛用例（5.5s）
- [x] **收纳盒归位去向可见（D54，2026-11-21）**：用户「不知道 AI 把书签分到哪」——归位历史一直在记但 web 从不消费：placed JOIN folders 带 folder_name；popup 归位行显示 →「目录」；web 收纳盒视图新增「最近自动归位」区（去向+理由+时间+撤销直达版本历史）；附带修正 D53 基线语义（本轮成功推送并入基线，防「新增→删除」序列丢删除）。server 167 + E2E 26 过 1 跳 + ?mock 自检
- [x] **虚拟顶层穿透修复（D55，2026-11-21）**：用户书签栏凭空多出重复目录——walkBrowser 把 Edge 第一层虚拟节点（收藏夹栏/链接）当真实文件夹入路径，双侧建「收藏夹栏/xxx」重复树（库侧 81 目录，已拆除合并、书签零丢失）。shared 固化虚拟名集合（仅第一层判定），walk 第一层无条件穿透，prune 清虚拟名空壳；E2E 双侧断言禁现虚拟根目录（headless 树结构与真实浏览器不同是盲区根源）
- [x] **浏览器删目录同步（D56，2026-11-21）**：用户「删了目录管理台没同步」——真机复现定位嵌套目录父残留（仅空目录可删+父→子顺序）与保险丝误伤目录级删除。新增 store.deleteFolderTree 子优先树删 + /sync/apply folder.deleteTree；引擎对最顶层被删目录发树删、目录级独立保险丝、基线剪枝。E2E 小/嵌套/大目录 3 例 + 服务端 3 例；E2E 30 过 1 跳、server 170
- [x] **收纳盒自动分类兜底（D57，2026-11-21）**：用户「丢进收纳盒不自动分类」——分类逻辑正常，真缺陷是即时 flush 静默失败且无兜底（UI 承诺的每小时清扫不存在）。新增独立 mf-inbox-sweep alarm（1min）+ maybeSweepInbox（/inbox/count 门控）+ 启动补扫；popup 文案改「丢入即触发，最迟 1 分钟兜底」。E2E 即时 2s + 兜底 alarm 分类卡 pending 条目 1min 双路径；E2E 32 过 1 跳、server 170
- [x] **操作审计日志（D58，2026-11-21）**：用户「用户操作是否有日志跟踪」——变更有账（changes/organize_version/inbox_state）但认证安全事件零持久化（登录失败/限速只在内存滑窗）、配置变更无痕迹、三张增长表只增不减。迁移 v9 audit_log（认证三态/setup/令牌撤销/供应商·偏好·Webhook/发布下线；红线=绝不落密码与令牌）+ GET /audit + 设置页「操作日志」只读分区（9 分区）+ startRetentionPrune 保留裁剪（changes 14d/events 90d/idempotency 7d/audit 1000 条，常驻不依赖调度开关）。server 177(+7)；changes 表是同步游标不是审计，两种需求不可混用
- [x] **收纳盒视图工具栏定制（D59，2026-11-21）**：用户「进入收纳盒时把右上角标签改成那段说明，收纳盒没有失效/重复这些功能」——全部/失效/重复/已归档 chips 对收纳盒语义不成立（盒内只有待归位增量、只移动不删除）。改（apps/web library.tsx，纯前端零 API）：inboxView 时右上角筛选组整组替换为「说明 + AI 归位」操作区，列表上方独立说明块移除，selectFolder 进收纳盒时重置 statusFilter 防残留态无处取消。原则：**控件只在语义成立的上下文出现**。?mock 双视图自检 + inbox-label E2E
- [x] **favicon 回填并发闸（D60，2026-11-21）**：用户「管理台切换目录加载书签很慢」——服务端列表 0–22ms 无辜，真凶=缺图书签（1817/2119）每行挂载即发 /favicon（单个 2–23s），HTTP/1.1 每源 6 连接被图标洪水占满，下次切目录的 /bookmarks 在浏览器排队数秒。修：web lib/favicon.ts 全局并发闸 ≤2 在途（装饰资源涓流）+ server resolveFavicon 整体 12s 预算（原串行候选链最坏 ~90s）。教训：**每行一发的回填模式必须过并发闸，否则饿死数据请求**。Playwright 真服务端实测切目录 36ms + server 177 全绿
- [x] **资料库（D61，2026-11-21）**：用户调研语雀/Notion/flomo 等 API 后拍板「资料沉淀本体自建，笔记应用降级为导出适配器」——shared classifyMaterialKind 三级识别（文章仅已存全文≥200 字显性化/视频仅元数据不下载本体/图片主图落盘）+ 迁移 v10 material（bookmark_id UNIQUE 覆盖式 upsert，正文摘要引用 content_cache 不复制）+ og:image 扩展捕获封面（server_fetch 隐私判定前置，落 DATA_DIR/materials/）+ 管理台第五页签「资料」卡片流（类型筛选/全文检索/详情阅读/导出 Markdown/移出=软删不复活书签不动）+ 启动一次性存量回灌（纯本地零网络）。隐私域/私密/回环（127.0.0.1 属内置隐私域）永不入库——测试注 coverFetcher 缝不放宽红线。语义：入库是内容识别非书签移动，不写 organize_version。shared 96/server 187(+10)/E2E 36 过 1 跳(+3) + ?mock 自检
- [x] **异步与性能规范（D62，2026-11-21）**：四条规范定稿入上文专节（核心路径同步直返；非核心任务异步+并发闸+失败可观测三件套；出站串行链整体 deadline；隐私/Guard 不因异步豁免）——该节此前误标 D61，编号让位资料库后补登决策记录
- [x] **capture 摘要兜底补扫（D63，2026-11-21）**：修正 D62 盘点误判——async 模式 maybeSummarize 本就 `void run()` 不阻塞收藏响应，真缺口=无兜底（fire-and-forget 遇重启永久丢失、llm_unavailable 永不重试、call_model 拒绝不留痕）。修：bookmarksMissingSummary + backfillSummaries（≤5 条涓流、无 LLM 零开销）+ startSummaryBackfill 常驻（启动+30min，仿 D58 不挂可选开关）+ 隐私拒绝落 privacy_call_model_denied。教训：**「await 了内部 void run 的函数」≠阻塞，判读阻塞先看被调方当前模式是否同步执行**。server 192(+5) 全绿 + 真实容器端到端（抹 L1→重启→kicked 1→DeepSeek 找回）
- [x] **资料库消费面重定位（D64，2026-11-21）**：用户拍板「资料页列表即可不做阅读效果、分类标签一定要做好、最终价值是经 MCP 供 AI 工具调用」。三件：① 资料页行式列表（砍卡片流/阅读浮层/封面流），行 = 标题+已存全文+📸 / 分类标签行（目录徽章主色语义 + AI 标签 ≤5）+ 行内操作；类型 chips 带计数。② **MCP 端点 `POST /api/v1/mcp`**（Streamable HTTP JSON 模式，JSON-RPC initialize/notifications/tools.list/tools.call，无状态；三工具 materials_search 摘要级 / materials_get 含全文 / materials_recent 带计数；鉴权随 /api/v1 bearer）——AI 客户端（Claude/Cursor 自定义连接器）配地址+令牌即用。③ listMaterials 增 tag/folderId（逗号分隔子树 IN）筛选。后续增强：**左侧双维度分面面板**——「分类」树（目录体系、子树聚合计数、无资料分支剪枝）+「AI 标签」频次榜（json_each 展开 l1_tags），点选即筛选、四维正交叠加；GET /materials/facets 分面统计（json_valid 防御坏 JSON）。教训：**AI 是一等消费者时，元数据完备+行式列表优先于阅读体验；分类的「厉害感」靠目录+AI 标签两层外显；标签无层级不造假树——树给真层级的目录维度，频次榜给平铺的标签维度**。server 200(+8)/E2E 36 过 1 跳 + 真库端到端（全文 4552 字返回）+ 截图自检
- [x] **资料库自有 AI 分类体系（D65，2026-11-21）**：用户「不用书签的分类，但可以参考书签的分类」——资料分类按内容语义自组织，不沿用浏览器目录；左树呈现方式参考书签库（层级缩进+计数+点选）。迁移 v11 material.category（两级路径随摘要同一次 LLM 调用产出，零额外成本）+ backfillCategories 涓流回灌存量（startCategoryBackfill 启动+30min，单条失败不阻塞缺失即下轮重进候选）+ 左栏「分类」树（两层聚合+未分类兜底）替代目录树 + 行徽章/MCP/导出全部换 category 维度 + category 子树筛选（一级前缀匹配）。设计判断：**书签目录服务于浏览器心智，资料分类按内容语义自组织——AI prompt 给推荐一级清单但允许自拟更贴切短语（自组织优于硬枚举）**。server 200(+1)/E2E 36 过 1 跳 + 真库回灌实测（DeepSeek 产出「技术开发/算法与数据结构」等）+ 截图自检
- [x] **资料页简化：只保留分类维度（D66，2026-11-21）**：用户「分类和标签放在一起还是感觉太复杂了，就保留分类吧」——左栏标签榜/行上标签徽章/标签筛选全部移除，UI 剩余维度 = 分类（AI 两级树）+ 类型 chips + 关键词检索；标签退回数据层（仍生成、仍进 MCP tag 参数与导出，供 AI 检索；生成端复用引导保留防爆炸）。教训：**维度给谁用要想清楚——标签对 AI 是检索面（MCP 参数），对人则是噪音源；双维度并存只该出现在 AI 侧**。server 200/E2E 36 过 1 跳 + 真库截图（左栏仅分类树）
- [x] **标签/分类确定性 emoji 图标（2026-11-21）**：用户「给标签加个图标视觉更好」——lib/tag-emoji.ts 关键词规则优先 + 稳定哈希兜底（同一标签恒定同一图标）；展示层职责不进数据（tags/category 原值与 MCP 消费不受影响）；应用位 = 左栏分类树/行上分类徽章
- [x] **MCP 介绍页迁移（2026-11-21）**：用户反馈资料页底部 MCP 提示行「太碍眼」——移入设置页新增「MCP 接入」分区（子导航项，端点复制/三工具说明/接入步骤/复制配置示例/隐私说明一行），资料页回归纯内容。教训：**功能提示不该占据浏览面——入口引导放设置分区，浏览面保持内容**
- [x] **收纳盒空态历史可见性修复（2026-11-21）**：用户「历史记录又看不到了」——D54「最近自动归位」区嵌在书签列表容器（items 三元 else 分支）内，盒清空（pending=0/placed=5）时整块随 EmptyState 消失。修：历史区提升为列表容器兄弟块 + 盒空文案语义化（「收纳盒是空的——增量已全部归位，记录见下方可撤销」）。教训：**功能块要审容器祖先的「列表非空」类隐性门槛；自动化功能清空输入态后要再走查一遍**
- [x] **管理台入口补齐（2026-11-21）**：用户反馈 options（书签配置页）无管理台入口。三处：options 连接分区「打开管理台」按钮 / popup「更多」折叠区链接 / welcome 第 4 步次级按钮，深链 `serverUrl/#overview`；options-ui E2E 补断言
- [x] **双服务形态：连接收敛插件 + 云端用户名账号（D67，2026-11-21）**：用户拍板「本地部署与云服务两种方式，连接配置应在插件设置页而非管理台」。三端分工重划——插件 options「服务」分区 = 连接与账号唯一入口（形态双卡 自建/官方云 + 状态行 + 自建地址/密码 + 云用户名/密码/注册）；管理台「连接与安全」退役 →「账号与安全」（改密码 + 令牌列表/撤销 UI 补齐 §10⑥ + 退出）；登录页按 healthz deployMode 自适应。服务端 `DEPLOY_MODE=self|cloud`：cloud = 用户名注册/登录（/auth/register + 双模式 login）+ /auth/password + /auth/me + healthz 上报；**多租户隔离 = 每用户独立 SQLite 文件**（DATA_DIR/users/<id>/）+ AsyncLocalStorage 上下文 + Store db 解析器（仓储层 SQL 零改写，自建恒主库行为不变）；registry.ts 集中跨用户共享面（users/令牌/部署级设置/认证审计/public_slugs）落主库，迁移 v12；SSE 按 user 过滤、后台任务逐用户库、/s/:slug 经 slug 索引路由属主库。教训：**「连接」是发起方（扩展）的配置，「身份与凭据」才是托管面（管理台）的配置；SQLite 多租户用文件边界优于全仓储加 owner 过滤**。server 208（200 回归零改动 + 8 云形态）/E2E 36 过 1 跳/真容器 cloud 端到端/?mock 与 options 双面板截图自检
- [x] **统一登录：自托管=官方云同一套账号（D68，2026-11-22）**：用户拍板「共用一个登录功能，唯一区别是服务器地址；自托管也支持多用户，不需要两套部署」。服务端：注册/用户名登录解除 cloud 门控（全部署开放，MF_REGISTER_OPEN 可关）；setup 门槛=生产+无管理员+无注册用户（注册即解除）；**owner 自动 provisioning**（旧单管理员部署启动时自动配 username=admin/旧管理员密码的账号，统一表单直接登录既有数据；只建一次不覆盖）；旧 {password} 无用户名登录保留兼容；owner 改密双写 users+admin_password_hash；dev 开放模式补「有令牌建上下文」中间件（曾漏=隔离失效）；healthz deployMode 恒 unified；DEPLOY_MODE 退役。客户端：web 登录页恒用户名表单（留空=旧密码兼容/演示模式），扩展 options 双面板合并统一账号表单。教训：**两套部署的本质成本是概念分叉渗进每层；兼容钥匙=旧路径保留+owner 身份绑定既有数据，而非迁移**。server 214 全绿/E2E 35 过 1 跳/真机 3000 admin 登录见 2116 条原数据+自托管注册隔离
- [x] **统一部署 + 系统管理（D73，2026-11-22）**：用户复盘后再次拍板「云服务与 NAS 没有功能区别，登录/部署都不要两套，最终差异只是自己部署或直接使用云服务」——推翻 D69 登录页分治，管理台恒为「服务端地址+用户名密码+按开关显示注册」单页；首个账号/既有 owner 为 admin，迁移 v13 users.role/disabled_at；管理员专属「系统管理」分区：开放注册持久化开关、添加用户、角色调整、停用/恢复（保留数据+撤令牌）、重置密码（撤全部令牌）、按用户完整 JSON 导出（不含任何凭据）；普通用户另有自己的 /export/user 完整导出。compose 第二实例改纯 multi-instance 副本，MF_FORM 不再改变 SSRF。新测试还揪出 dev 坏令牌降级 owner 越权并修复（无令牌才允许本机匿名）。server 227 全绿 + 完整 Playwright E2E 44 过 1 跳（含系统管理真浏览器：注册开关/添加/停用恢复/导出/普通用户无权；最终扩展与系统管理冒烟再 2 过）+ ?mock 与统一登录截图自检
- [x] **书签多选批量操作条顶替状态 chips（D74，2026-11-23）**：用户「多选后工具栏放到状态筛选的位置，列表不要往下挪；多选时状态筛选没有意义」——checked.size>0 时顶行筛选胶囊整组替换为批量操作胶囊（已选/全选本页/移动/归档/删除/取消），原列表上方那条移除；同日追加与搜索框同高 h-9、按钮 h-7（主操作尺寸跟表单控件走，只读 chips 维持小号），列表 y 不变；D59「控件只在语义成立的上下文出现」再实例。web typecheck/build + batch-toolbar E2E 位移断言 + edit-ui/inbox-label 回归 + 截图自检
- [x] **同步基线目录全量登记（D75，2026-11-23）**：用户「浏览器删了『开发』『视频』目录，管理台没同步」——『视频』已收敛，『开发』永久残留：根因=基线只增量登记引擎自建目录与书签，**对齐后用户新建目录 / resortFolder 补建目录从不入 base.folders**，删除 diff 看不见。修：tick 基线目录=旧基线∪开局 walk（保留旧项使保险丝/失败下轮续检出）+ resortFolder 带 base + 被删目录路径反查兜底 + **剪枝从推送时移到树删成功回执时**（失败不丢删除）+ noop 出基线免空重试。教训：增量基线必须覆盖检测依赖的全部实体类型；D56 三例都在对齐前建目录从未暴露此洞。新增 D75 E2E（回退核心修复验证确实红）+ 同步全组 8 过 + D73 目录删除回归 + typecheck/build 绿
- [x] **整理归类 prompt 补目录语义上下文（D76，2026-11-23）**：用户「Sill/Tomaco 是远程控制软件，分到在线工具合适吗」——不合适（原生远控客户端≠浏览器直开的 Web 应用）。根因=organize prompt 只给扁平目录名+标题/URL，LLM 凭名字字面猜语义。修：prompt 给「目录完整路径：代表书签」（folderSampleTitles 每目录置顶→新入库 3 条，排除归档，空目录标注）+ 归纳指引；category 契约不变（目录名=路径末段）。不硬编码分类规则（样本比规则新鲜，D65 同源）。数据侧用户拍板新建 E08 远程控制移入两条（写 organize_version 可撤销）。教训：LLM 消费用户目录体系要给「内容证据」非仅「名字标签」。organize-prompt-context 2 例 + server 229 全绿 + 真实 DeepSeek 端到端（RustDesk 探针→E08，700ms 自清理）
- [x] **分类自检（D77，2026-11-23）**：用户「有没有办法自动处理，而不是我拿着问题来找你」——D76 只管未来归位，已归位的错了仍要人发现。pipeline.reviewPlacement：摘要生成即复核（fire-and-forget）+ 常驻 patrol（启动+30min ≤10 条/轮，D63 模式）；资格=inbox_state placed（assign/PATCH 改目录/sync move 三处清状态→**手动意图神圣**）；目录样本+摘要/标签+当前目录为证据，仅现有目录且置信≥0.85 才移动（D27 直接生效+auto_review 版本可撤销+去向刷新 D54）；reviewed_at 一次性防振荡（迁移 v14），失败不标记下轮重试，私密不送模型，永不新建目录，无 LLM 零开销。零新 UI。教训：自动化闭环=处理+自检+去向可查+可撤销；自动的边界是用户意图。classification-review 11 例 + server 240 全绿 + 真实库首轮 patrol 复核 12 条存量零误移动（Sill/Tomaco 过期 reason 自愈）
- [x] **收纳盒入口双向收敛（D78，2026-11-23）**：用户「收纳盒浏览器和管理台依然不同步」——D51 豁免区三处缺口：pull 跳过移入盒（管理台入盒浏览器不跟随）、推送基线 diff 把入盒判删（**数据丢失洞**）、/inbox/map 把再投递的已归位条目弹回。修：convergeInboxEntries（tick+align，按库盒名单收敛节点进投递口，ensureInboxSlot 防重复壳，历史分叉自愈）+ 删除候选核验节点真消失 + /inbox/map 再投递=移回盒 pending 重分类（废弹回镜像）+ pending 清 reviewed_at。D51 语义更新：盒内条目不进普通目录但投递口必须可见。教训：读侧豁免必须配写侧收敛，豁免区没有收敛主人就是分叉区。D78 E2E + 同步/收纳盒全组 11 过 + server 241 绿
- [x] **同步全链路评审加固（D79，2026-11-23）**：用户「同步问题常发，代码还是架构问题？完整评估自主迭代」。写路径×收敛矩阵枚举 9 处缺口全修：P0 move 载荷 url 字段错致游标永久卡死（+逐条隔离可观测）/ 盒内删除僵尸复活（ifInbox 守卫取消）；P1 create 绑定忽略浏览器目录 / 重开 align 复活关闭期删除（先 tick 后 align）/ 多端改名建重复目录（fMap 反查）/ 收敛 limit=100 饥饿（分页）；P2 folderDeletes 误删同名（映射优先）/ D72 收敛 O(身份总数)→O(盒内)；回归揪出 ensurePath 悬空父根目录重复。架构结论：核心模型健全不重写，病灶=豁免区无收敛主人+三写者交接面+层间隐式契约；已知限制登记（reparent/同名/重复节点/14d 游标）；逃生门=关再开同步全量收敛。sync-hardening 4 例 + D79 E2E 2 例 + 受影响 spec 14 过 + server 245 绿
- [x] **安装引导导入通道归一（D88，2026-11-23）**：用户要求对 welcome 四步引导做全量评审与修订。评审揪出五类缺陷并全修：**① 目录层级全丢（P0）**——页内自抄展平按「path 是否为空」判虚拟根，而 path 在书签栏一层仍为 `[]`，逐层命中同一条件 ⇒ 所有书签 `folderPath` 恒为 `[]`（推荐通道导入后目录结构整体丢失，与「完整保留目录结构」文案矛盾）；改复用此前**无人引用的事实死代码** `lib/import.ts`（D55 只跳第一层虚拟根，第 2 层同名目录如「链接」保留）。**② 超限字段炸整批（P0）**——无截断时一条 >512 字符标题或 >16 层目录让该批 100 条整体 400；抽 `normalizeIngestItem`（200/256/16）+ `normalizeFolderPath`（剥文件通道自带「书签栏」虚拟根）。**③ addedAt 丢失**——`dateAdded` 与 Netscape `addedAt` 取得到却没上行；补透传（毫秒兼容秒级）。**④ 进度不可信**——`privacy` 死字段 + `skipped_invalid` 未计入 ⇒ 到不了 100%，「✅ 隐私筛查」首批返回前就打勾；改按 `imported+skipped+invalid` 计、状态行由 phase 驱动。**⑤ 失败无退路**——补「重试 / 返回上一步 / 打开扩展设置」，重试复用同批条目 + 同一幂等键（服务端回放已确认批次不重复导入）；零条空态留在第 1 步；整理失败如实说「书签已导入、整理未完成」+ 再试一次；第 3 步指标改 `organize.applied` 口径；第 4 步补 D49/D50 同步入口一行。验收：extension typecheck 绿 + 单测 56（新增 `import.test.ts` 9 例）/ 新增 `onboarding-import.spec.ts` **回退核心修复验证确实红（父目录不存在）→ 恢复后绿** / popup-import·import-fix 回归绿。教训：**同一件事有两份实现时，没人引用那份不腐化、被复制进页面的才会——先查现成实现再写；导入边界值必须客户端先截断，否则一条脏数据放大成整批失败；进度分母要覆盖服务端全部终态**。见决策记录 D88、技术方案 §8-3。复核补丁 R8（同日）：Aha 页不再被目录预览阻塞（D62）· 第 4 步跳转先开页再关页 · `source` state 化 · `busyRef` 同帧互斥 · 整理重试单飞且可见 · 未知 action 不再渲染空行

- [x] **书签目录右键管理 + 目录级重整理 + 内容页转资料 + 正常角标（D89，2026-11-24）**：用户四条需求（目录右键 / 目录内 AI 重整理 / 内容页自动转资料且**提取失败要建议丢弃** / **正常书签左上角角标更简洁**）。设计文档 `docs/功能设计文档/书签目录右键管理与内容转资料.md` 先落地，再按文档实现并 review。**A 目录右键**：沿用 D52 手写浮层（零新依赖），真实目录七项（打开/新建子目录/重命名/移动到…复用 D81 弹窗/AI 重新整理此目录/提取资料/删除目录…），收纳盒行仅「打开 / AI 归位」；删除全目录可删 + 二次确认（文案给出连带书签数，服务端仍 D73 树删）；开合计入 D82 blocked。**B 目录重整理** `POST /organize/folder`：`folderSubtreeIds` + `listBookmarks({folderIds})` 子树范围、**目标限定子树内**、AI 新目录经 `createFolder.parentFolderId` 挂在该目录下（apply 同父 find-or-create + 继承 parent.root），复用 session/apply/rollback 与 D76 上下文，版本可整批撤销；永不跨出子树/不删除。**C 内容转资料** `GET /materials/scan/stream`（SSE）：串行抓取 ≤1、逐条 item、断流即停、单次 30（1–60，done 回 remaining）；视频/图片直接物化，文章候选 `crawlOne({skipMaterialize:true})` 补抓后按批判定内容型页面（≤10 条/次，前 400 字；无 LLM 按 ≥800 字兜底），否 → not_content（书签不动）；**抓取失败 → done.failed → UI「建议丢弃」（默认全选，归档推荐 / 删除二次确认，永不自动删除）**；隐私/私密跳过且永不抓取。**D 正常角标**：移除行尾「正常」文字，favicon 左上角绿点；失效/疑似/已归档徽章不变。设计判断：目录级操作必须就地；抓取成功≠资料（否则工具页灌满资料库）；失败≠该删但值得被看见；状态噪音收敛到异常侧。验收：server 300 全绿（`dir-organize-scan.test.ts` 6 例）/ web typecheck+build / ?mock 截图走查（菜单/重整理/扫描进度与丢清单/删除确认/绿点）。**复核整改（同日 code review）**：P1 目录级 `ensureFolder`/apply 深层同名目录重复创建（改按子树任意深度复用现有目录）+ 补回归；P2 死 `sessionId`/`subtreeIds.includes` O(n²)/归档排除回归；P3 D83→D89 注释、`pathOf` 环守卫、扫描停止态文案与 remaining 估算、`moveFolderTo` 拦 mock error、SSE 抽 `lib/sse.ts` 共用、`folderIds` 截断 warn。整改后 server 302 全绿。见决策记录 D89、技术方案 §5.3/§5.4/§8-6h
- [x] **智能分类分级路由第一阶段 + 扩展 Readability 前置（D97，2026-11-29）**：五层提案经真实库留一法验证后修订落地——bge-m3 原型匹配**不做默认主链路**（验证 top1 55.8%），重定位为「margin 直出（≥0.05 → 25% 覆盖 @93% 精度，organize_version 可撤销）+ top-3 候选缩圈注入 LLM prompt」；置信度用 margin（top1−top2）不用绝对相似度；资料判定维持 D96 独立正交；成员 <5 小目录不过闸。迁移 v20（bookmark_embedding sha256 指纹 + folder_prototype 质心）；embed-proto.ts 涓流（隐私「调模型」前后双校验、并发闸、失败落库）；收纳盒归位接入（规则未命中后直出短事务 meta inbox_proto + protoCandidates 注入 stage-2 prompt）；整理任务 triage 候选注入；scripts/calibrate-prototypes.mjs 进仓库（真实库副本复现验证数字逐点吻合）；EMBED_BASE_URL/MODEL/KEY 独立三变量，未配置整层静默跳过（真实实例现处休眠态）。前置：扩展端 Readability 主干提取（@mozilla/readability 经未列出脚本 files 注入 + DOM 属性回传——MV3 隔离世界禁 eval；主干 <200 字/抛错/受限页面回退旧 innerText 口径）。验证：server 396（+7 集成，揪出 embeddingCandidates 真列名 bug）/ extension 99（+5）/ E2E 9 例绿；58 库 v19→v20 迁移逐库备份，healthz 正常。未验证：真实供应商直出精度（启用后必跑校准）。详见设计文档《智能分类分级路由设计》交付记录、决策记录 D97
- [x] **收纳盒规则归位复用编号前缀目录（D98，2026-11-29）**：用户收藏 GeZi-downloader 后被自动新建顶级「开发」而非进「B 开发」——规则路径（inbox 阶段一）github.com→「开发」域映射 0.85 过 0.8 闸后 `ensureCategoryFolder` 精确名匹配失败即静默 `createFolder`，D97 原型与 D76 LLM 两阶段根本没参与（规则命中即短路）；D71「宁可问不悄悄长目录」门槛只装在 LLM 路径，历史 143 条 inbox_rule 归位的目标目录已被用户删掉 141 条。修：shared `stripFolderCodePrefix`（只剥「单字母+可选数字」编号前缀，「AI 工具」语义前缀不剥）+ server `resolveCategoryFolder`（精确名→顶级剥前缀唯一匹配，歧义不猜）规则/LLM 两路共用，D71 门槛视归一化命中为现有目录（0.65 亦归位）；无匹配时规则路径仍兜底建目录（域映射 0.85 本过 0.8 新建闸，无 LLM 部署靠它兑现 D57 零手动）。shared 98/server 396（+4，回退验证 2 条确实红）/E2E 全套 80 过 1 跳 + 容器重启部署（真实实例凭据不在手，归位效果待用户下次收藏验证）。教训：**同一条原则只装一个入口，另一个入口定义系统的实际行为；规则词汇与用户词汇的接缝要写成确定性归一规则，不是 prompt 一句话**
- [x] **落点解析统一：本地已有目录优先横切全部自动归位（D99，2026-11-29）**：用户拍板「不管哪种匹配方式，最后都应有统一处理，本地已有目录一定优先」。盘点 8 处落点决策点：收纳盒规则/LLM（D98 已统一）、原型直出（SQL JOIN 天然只指已有目录，查证免防护）、popup suggest（只精确名）、域名偏好缓存（存规则类目原词——系统词汇回流建议/prompt）、整理任务规则模式（同名精确无前缀层）、AI 同名兜底（无前缀层）、旧 A3 ensureFolder（三个分支精确→建）。统一层 shared `folder-match.ts`（matchFolderExact / matchFolderByCodePrefix / matchCategoryFolderGlobally，只答「有无现成落点」，新建门槛仍归各路径）；suggest 与 bumpDomain 改记落点目录名（用户词汇）；规则模式三级梯子（子树精确→子树前缀→全库精确→全库顶级前缀，歧义保留）；AI 兜底第二层（漏答才兜底不变）；ensureFolder 三分支加前缀层 + move no-op/标签改按目录 id 与实际落点名（顺修「已在同名非目标目录漏判/已在对目录误报」）。shared 103（+5）/server 400（+4）/E2E 全套回归/无迁移容器重启。教训：**横切原则不能只当单点补丁——每个落点决策点各自的匹配写法就是原则的漏洞清单；词汇接缝必须收口到 shared 才可能统一（Pipeline 私有方法别的服务够不着）；记忆类存储的词汇要跟消费方对齐**
- [x] **资料内容判定重写 + 显式即入库（D100，2026-11-29）**：用户问 GeZi/Easydict 仓库页能否转资料——现行 boolean 二分判仓库页 entry 永无入口且判定实现三处漂移，用户拍板「资料内容判定要重写」并定三轴：边界不扩（不新增 README/文档站类型）/显式即入库/自动照旧。实现：material-judge.ts 判定内核收口（两段结构化 prompt：形态识别→按形态判据，输出 kind+理由码；scanOne/judgeAndMaterialize 薄壳化，整理任务 judgeSystem 复用 JUDGE_CRITERIA）；迁移 v21 content_cache.page_kind_reason（「为什么没转」可查）；POST /materials/convert 显式即入库（meta.user_forced、不写判定缓存防意图污染、dismissed 不复活、正文不足如实失败）；web 行右键/详情「转资料」+ 理由码文案。server 417（+14）/shared 103/web build/E2E 回归/v21 上真实实例。设计文档《资料内容判定重写》。**同日补记：materialized 行补齐「移出」并一步完成（资料软删+书签同事务回原目录，废止 D91 的 409 两步约束；收纳盒来源落「未整理」兜底）；行内按钮保持全站统一纯图标风格（文字按钮方案被用户否决）**。教训：**boolean 判定把产品定义压扁了——形态识别+理由码让每个拒绝可解释；显式跳过判定但绝不写判定缓存（意图不能冒充模型结论）；同一判据三处各写一遍改一漏二（收口教训第三次出现）**
- [x] **转资料后书签处理全局策略（D101，2026-11-29）**：用户问「转资料后书签怎么还在」并拍板「默认移除 + 全局设置可保留」——盘点发现五条入库通道的书签去留各自为政（候选/任务隐藏，显式/扫描/捕获保留）。实现：store 全局策略 material_bookmark_policy（remove 默认/keep）+ 共享锚点 anchorConvertedBookmark 单点隐藏（系统盒 + 浏览器节点移除 + 去向可见），convertToMaterial/FromTask 内联块收口接闸；pipeline hideBookmarkAfterMaterialize 统一显式/扫描/判定物化路径（在途候选由候选路径统一隐藏避免双写，显式终结候选 converted_explicitly）；keep 下 material_convert 版本不写；设置页「资料库」分区切换（/settings/prefs + 审计 + mock）。server 421（+3 策略用例）/web build/E2E 回归/容器重启。**同日补记：抓取预算按语境分级 crawlBudget（background 500KB/25s 不变；explicit 5MB/45s 显式转资料放宽——500KB 一刀切把 GitHub 仓库页等现代大页全部挡死）；convert 失败响应带 hint 原因码；我提出的 GitHub README 特判通道被用户否决当场撤净（「应该解决抽象的核心问题，不是针对具体站点打补丁」）**。教训：**同一动作多通道的语义差异用户当天就会撞见；策略闸放汇聚点单点而非各调用点判断；显式意图与在途候选竞争同一副作用时显式优先终结候选**
- [x] **根因修复规范立项（D102，2026-11-29）**：本轮 D98→D101 连续四例补丁式修复被用户识别并否决（原则单入口 / 站点特判 / 一刀切常数 / 失败吞原因），用户拍板「从根源解决，提升到项目管理规范」——AGENTS.md 新增「根因修复规范」专节六条（禁场景特判只改核心引擎 / 原则装汇聚点 / 修复前三问 / 常数即决策 / 失败可解释 / 被否决方案当场撤净），每条挂本轮真实案例，后续修复类交付按此验收
- [x] **合并重复与重复页签同源（D103，2026-11-29）**：用户报「重复页签 7 组，点合并全部弹了提示但没有任何反应」——只读查真实库定位：报告源 `duplicateGroups()`（窗口 10000）报 7 组，执行源 `planMergeDuplicates` 自抄分组且 `listBookmarks({limit:500})` 只扫最新 500 条（2112 条库中窗口内 0 组）→ 计划空 → 弹「没有需要合并的重复书签」。按 D102 修复前三问收口：执行侧不再自抄分组，直接消费 `store.duplicateGroups()`（分组口径/私密过滤/扫描窗口与报告单一来源，附带把私密书签排除从提交期冲突兜底提前到计划期）；新增回归用例（542 条库、重复对在最新 500 条之外，报告 1 组→合并 1→报告归零，回退验证确实红）。server 424 全绿 + tsc 零错 + 容器重启部署。教训：**「报告 X、执行 Y」成对功能必须消费同一实现；截断窗口这类常数由判定实现持有唯一口径，不在调用点悄悄决定（D92 在整理任务修过同族病，合并路径漏网）**
- [x] **扫描窗口常数全部废除（D104，2026-11-29）**：用户拍板「这些限制统统去掉，非常影响用户体验」——D103 修窗口不一致是半程，终点是没有窗口。`duplicateGroups()` 直查 SQL 无 LIMIT（报告/体检/合并三处消费共同受益）；`listBookmarks` 增 `limit:"all"`；整理全库/目录级的 `MAX_SCOPE(500)` 截断删除；配套补被截断掩盖的工程债——LLM 分类按 `LLM_CLASSIFY_BATCH=40` 串行分批（否则大库一把梭单调用必爆）、D43 隔离预算只计二分定位调用（分批后正常调用不再烧预算）、预算耗尽条目经 `unprocessed` 如实计入失败（静默消失→可数）。涓流/清单类窗口（死链 20/轮、归档建议 50、清扫 10/轮）审查后保留——那是「每次做一点」的设计，不是「承诺全量却缩水」。server 428 过（新增 D104 回归 3 例：万条之外重复组合得掉/第 521 条仍归位/90 条=3 次调用）。**部署补记（同日）**：失效检测任务化（D105）落地后已联合重启，58 库 v22 迁移完成，本条「重启暂缓」解除。教训：**说不出依据的窗口就是潜伏的 UX 缺陷；去掉截断必须同时补上被它掩盖的工程债；多会话并行时 restart 以工作树为单位评估，不能只看自己改的文件**
- [x] **失效检测后台任务化 + 目录级范围（D105，2026-11-29）**：用户三问——「检测能不能做成后台服务？一切换页面状态就没了又要重跑」「为什么每次只有 20 条？我明明选的是全部书签」「点击左侧哪个目录就针对哪个目录检测」。双根因：旧 `/maintenance/links/run/stream` 把检测生命周期绑在 SSE 连接上（断开即停，CheckupSection 只在失效 chips 分支挂载，切页即卸载断连）；「全部书签」是虚构选项（web 硬编码 `?limit=20` + 服务端 `min(limit,50)` 封顶）。修：迁移 v22 `link_check_task`（每库单活动任务，进度真相在库里）——`POST /maintenance/links/run`（folderId=目录子树/缺省全库，202 即返）+ `GET /status`（快照+最近明细，web 2s 轮询）+ `POST /stop`（软停，部分进度保留），SSE 端点与 20/50 上限撤净；待检判据 = 范围内 `last_checked_at < started_at`（`pendingLinkCheckBatch` 单点），进程重启 `startResumer` 续跑、stopping 遗留收尾；单条内核收口 `probeBookmark`（调度涓流与后台任务共用，隐私判定/复活检测/streak 一致）；并发闸 3/批 25/批间 150ms，涓流调度 `isBusy` 避让；隐私域书签计 skipped 落 `last_fail_reason`（可解释 + 待检判据天然排除防空转）。web：检测按钮跟随左侧选中目录（`检测「目录名」`/`检测全部书签`），进度面板吃服务端快照，运行→终态迁移亲眼观察到才 toast；`?mock` 改内存任务惰性推进。语义裁决：新任务=「重新检测」全量重检，判据只服务同一任务行的重启续跑不跨任务继承（测试误预期被真实计数 12/12 纠正）。验证：server 430 全绿（links-task.test 6 例含 26 条超旧上限全检回退锁 + 重启续跑）/ E2E m2m3 改任务契约 / web build / ?mock 走查（切资料页 4s 回来进度仍在 12/36、目录级 0/16、停止 6/16 摘要+toast）/ 容器重启 58 库 v22 逐库迁移（联合部署兑现 D104 暂缓的重启）。D104「死链 20/轮保留」清单项中被用户点名的交互路径上限就此废除（涓流调度 30/轮按 D62 涓流设计保留）。教训：**「断开即停」的 SSE 只适合可丢弃的进度展示，用户会离开页面的长任务生命周期必须归属库里；进度真相放库让切页/关浏览器/进程重启三种中断免费获得韧性；范围选项必须端到端核对——UI 写着「全部」链路中途被常数截断比不提供更糟**
- [x] **服务端目录分层（D106，2026-11-29）**：用户「src 目录结构太不优雅，分析并重新整理」。现状 36 个源文件 + 41 个测试平铺一层，`app.ts` 是 2567 行的 `buildApp` 闭包（约 110 条路由内联），`maintenance.ts` 一文件三职。改为分层目录 routes / services / views / jobs / db / security（规则见上文「服务端目录分层」，新文件按表归位）：`app.ts` 按资源拆成 routes/ 19 个模块 + context（处理器按行号原样切出、零改写，app.ts 收敛为 156 行装配根），`maintenance.ts` 一拆为三（探测内核 link-probe / 服务 / jobs/scheduler）；测试迁到 `apps/server/test/` 按领域分 8 个目录（38 个集成测试，文件名不变），3 个纯单测留在模块旁。**不选按领域垂直切片**：`db/store.ts`（3426 行）与 `services/pipeline.ts`（1473 行）是跨域大对象，切片后边界只在目录名上——这两者与 `db/migrate.ts` 本次不拆，要拆先单独立项。验证：tsc 零错 / server 41 文件 430 用例全绿 / **路由表等价证明**（重构前后 `buildApp` 各 129 条业务路由多重集合相同、中间件序列一致、4 对可能重叠路由相对顺序不变）/ 生产 bundle 构建 / 全套 E2E 84 过 1 跳（快照探针门控）/ 真实实例重启后 36 个只读探针覆盖全部路由模块；无迁移、无依赖变更。已知欠账：routes 内现存 6 处内联 SQL（import-export / nav / snapshots）与 materials、snapshots 两处手写事务，新增一律走 store（欠账已于 D107 清零）。教训：**拆「先注册先匹配」的路由表，测试全绿不够——顺序变了被别的模式截胡这类回归只有结构性比对能兜住；集成测试为主的代码库，测试按行为域归档而不是按模块；在运行中的 bind mount 容器上原地重构，`tsx watch` 会撞上中间状态（本次两次各约 50 秒不可用后自愈）——「watch 对 bind mount 失效」与实测不符，但收尾仍按规范手动 restart**
- [x] **令牌死行保留裁剪 + D106 欠账清零（D107，2026-11-29）**：真实实例 tokens 表 8 天累积 958 行已撤销死行——D58 每日裁剪漏了这张表。registry.pruneDeadTokens（死行窗口 30 天 = TOKEN_DEAD_RETENTION_DAYS，与令牌默认 TTL 同口径；未撤销且未过期含永不过期令牌永不受影响）挂进 startRetentionPrune（主库一次执行）；同批兑现 D106 欠账：routes 内 6 处内联 SQL + 2 处手写事务全部收进 store（insertImportedFolder/insertImportedBookmark/deleteNavSiteRow/insertSnapshot/getSnapshotWithBookmark/dismissMaterialEntry/restoreMaterialEntry），封面文件删除移出事务（fs 失败不再把已完成的移出回滚成 500）；cosine 收口 proto-classify 对称实现、删除无引用 navClearCookieHeader。server 431 全绿（新增裁剪回归 4 断言）。教训：增长治理按「行生命周期」盘点，不按「表是否增长」
- [x] **产品.md §10 已知差异清理批（D108，2026-11-29）**：用户指示自主排障，§10 清单六项当晚清偿——popup 即时建议 404 修复 + 源码契约锁（真实环境缓存命中态首次可用）/ 快照查看走统一下载层 + mock 演示分支（下载类失败带服务端错误码）/ 通知 card 档三端砍除（读侧存量降级 toast）/ 周报正名体检（埋点键不变）/ /crawl/run 死端点下线（红线断言迁移 materials/convert）/ web 死代码清理（PageHeader 实为活代码，盘点更正）。E2E 隔离收尾：转发式阻断代理（:3011 仅拒 :3000，SW 请求 context.route 拦不住 #1090）15 处上下文挂接，全套 84 过 1 跳不变、运行窗口真实实例 401 = 0。全仓 typecheck 5/5，server 431 / extension 100 / shared 103 全绿，新 bundle 冒烟 11 过，容器重启探针通过。web/extension 产物已重建——**扩展需浏览器重新加载**。教训：差异清单要定期清偿；契约锁补跨端单测盲区；git add 必须精确文件列表（本夜两次夹带返工）
- [ ] **资料库后手（D61 延伸）**：视频作者/时长元数据捕获；/crawl/run 补管理台入口或清理；笔记应用导出适配器（Notion 优先，Obsidian 目录落盘次之）
- [ ] **站点化信号与入口补齐**：L1 摘要补齐后投影重建抽检（三类准确率 ≥90%）+ 为已有后端补管理台 UI（当前 F4.7 后端完整但零入口）
- [ ] **模块化切片**：服务端按模块条件挂路由、定时任务随模块启停、AI 关闭时归位降级规则引擎
- [x] **已知差异清理（D108 大部完成）**：popup suggest 404 / 通知 card 砍档 / "周报"正名 / /crawl/run 死端点 / 快照 mock 分支 / 死代码——均已清偿（产品.md §10 各条已标记）；剩余：清扫默认策略（§10⑧，待决策）、provider BaseURL 核实与 Anthropic 适配（§10⑨⑩，需真实出站验证）；令牌管理 UI 已由 D67 完成无需再清
- [x] **同步架构评审整改三批次（D81，2026-11-23）**：用户提交《同步架构评审-v0.1》要求按评审优化迭代并对照验证。三批次全落地——**一（不漏不假成功）**：pull 失败事件持久重试队列（应用成功或已入队才推进游标）+ 保险丝挂起删除持久队列（确认后仍能执行）+ 浏览器写成功才更新基线 + SyncInfo 状态机 options 可见 + E2E 隔离（5 spec 切 fixture 3008/3009，不再污染真实库）；**二（补齐目标能力）**：迁移 v15 folder_identity + folders.root 根映射 + folder.create/move（空目录与 reparent 双向同步）+ PATCH /folders parentId + 管理台订阅 /events/stream 实时刷新（编辑守卫/?mock 短路）+ 目录树搬家 UI；**三（长期一致性）**：/sync/snapshot 读事务水位 + pull 带 minAvailableId/generation 四类过期判定 → reset_required → recover（先保留本地意图再按库重建，游标取开局水位）+ opId 回执幂等 + baseRevision 冲突返回现值 + 统一浏览器写入执行器 + 已同步设备停发镜像 ops（mirrorGuard 时间窗退役）+ bookmark.update url 语义（消灭孤儿与 align 复活）。P2：resortFolder 分页/非 http 节点 unbind 出基线。揪出 options sendMessage 带回调返回 undefined 致状态刷新读旧值（刷新移入回调）+ fixture 无 LLM 暴露 processInbox 早退跳过 D70 资料分流既有 bug（buildScanJobs 两路径共用）。server 259（+14）/E2E folder-structure-sync 3 例（目录结构矩阵/保险丝闭环/changes 清空故障注入恢复）+ 隔离 5 spec 回归。详见技术方案 §6/§6d、决策记录 D81。**复核整改（对照《同步整改复核清单-D81》R01–R07，不新增编号）**：7 项缺口修复——推送改持久出站队列（lib/sync-plan.ts 契约：opId 终身不变、发送前落盘、成功/终态才出队、失败复用原 opId）；书签基线仅成功回执后推进、目录以每轮 /folders 派生库态（含 rev）为确认依据；绑定既有书签以移动后最终记录为准、目标目录身份优先；moveFolder 父与根同一移动+跨根更新子树 root（v16 folders.rev）；回执带实体+修订、createBookmark 载荷带 content_revision、改标题+移目录合并提交、baseRevision 固定绑定生成时+修订单调；recover 全量保留本地意图、失败不清队列；setFavoritesSync 有基线只 tick 不再二次 fresh（避免清空未决出站操作）；tick/recover 共用删除计划+保险丝。另修故障注入代理 content-length/keep-alive、options 开启文案。验收：服务端 269/扩展契约 23/E2E 复核 7 全绿，修复前对照服务端 10/10、E2E 6/7 确实失败。详见复核清单 §4 交付记录
- [x] **管理台书签实时更新（D82，2026-11-23）**：用户提交《管理台书签实时更新》设计文档（docs/功能设计文档/，已交付）要求按文档开发并自主 review 迭代。D81 SSE 裸链路之上补齐完整交互与恢复闭环，三层守卫——**调度层** `lib/live-refresh.ts` useLiveRefresh：dirty 代数（请求前消费、期间新通知必补轮）+ 在途单批 + 阻塞补轮（编辑/弹窗/右键菜单保留 dirty、关闭即刷）+ 防抖 300ms/最大等待 1s + 前台/网络恢复校准 + 断线 30s 兜底 + 失败退避重试与安静提示；**连接层** events.ts：首连/重连均补刷 + useStreamStatus 可观测 + 401/403 退避 30s + ?mock 模拟门铃（mf:mock-change + __mfMockSimulate）；**页面层** library.tsx：后台无闪烁刷新（保留旧列表与多页窗口、单页上限 1000 顺序分页）+ 目录被删回退最近存活祖先（联合视图剔除失效目录）+ 搜索/失效/重复/联合各自校准 + 竞态双闸 epoch/abort 与 listGen（追加加载代数失效重取 ≤3 轮）+ 编辑草稿保护（外部删除禁保存可复制/外部修改显式覆盖确认，**存在性校验独立订阅不受阻塞**）+ 多选清理 + 滚动锚点 + closeDetail 统一清理编辑态。实测服务端提交→呈现 0.6–1.2s（P95≤2s）、4 连增合并 1 次列表请求。E2E live-refresh.spec 5 例 + edit-ui/batch-toolbar/inbox-label/materials 回归共 11 全绿 + ?mock 四场景自检。review 揪出 6 处自主修复（联合回退优先级/联合失效分支/冲突检查困在阻塞批次/同视图竞态/追加静默丢弃/editing 残留永久阻塞）。详见技术方案 §8 6e、决策记录 D82
- [x] **目录整理任务（D92，2026-11-24）**：用户先定稿设计文档《书签目录自动整理重设计》（docs/功能设计文档/），再要求按文档开发。起因=用户「整理很难用，什么都没处理、没有处理过程」「只依据现有目录、不建新目录，不够智能」「内容页应归到资料分类」。把「同步请求 + 一句 toast」重做成持久任务（迁移 v18：organize_task / organize_task_item / material.category_revision+category_source / organize_version.task_id+task_batch）——**内容先行**：先按标题/网址/摘要归纳主题（首轮不给旧目录名）→ 合并同义 → 最后才与旧目录做语义映射（按稳定目录 ID 复用，否则新建，最多两层）；**双路分流**：网站/工具入口留书签，文章/教程等内容页在「本轮正文证据 + 资料分类 + 软移出」同事务成立后转入资料库自有分类；范围全量快照（不再截前 500 条）、await 前基线、每批 ≤30 短事务、以真实写入回执计数、停止提交屏障、整次撤销（资料保留、既有分类回旧值、不覆盖后续改动）、重启按租约接管、单账号一个执行槽（旧 `/organize/folder`、`/organize/sessions` 共用准入）。管理台：选中目录后标题旁「整理此目录」（右键同入口）+ 任务详情对话框（阶段/计数/最近完成/结果页签/目录与资料分类变化/停止/继续/撤销）+ 目录树底部常驻进度与「整理记录」+ 资料分类直达 `#materials?category=`。**随同修正旧内核四处缺口**：私密条目与私密目录样本不再进模型、修订基线在 await 前采集、模型故障不再空 catch、rollback 按真实回执计数并保护被用户改名/搬家的 AI 目录。验收：server 360（新增 organize-task.test.ts 24 例）/ shared 96 / ai 7 / 扩展 94 / 各端 typecheck 与 web 构建绿；完整 Playwright 82 过 1 跳（当时含新增 organize-task.spec.ts 3 例，真实服务端 + Edge；完整套件跑完后补充第 4 例（全库重分类结果口径）并单独复验 4/4；最终构建产物另复验 23 例通过）；?mock 真实浏览器逐场景截图走查。**未做/未验证**：全库重分类仍是同步流程（只修正了结果口径，未任务化）；真实模型分类准确率未评估（提示词只经脚本化替身做契约测试）；映射提示词最多带 200 个现有目录，其余靠同名确定性复用；生产镜像冒烟未跑。**部署补记（同日 23:04）**：交付时漏了 `docker restart`、只重建了 web 产物（挂载进容器，构建即生效）→ 真实实例成了「新界面 + 旧服务端」，用户实机点整理报「任务未能创建：HTTP 404」；补重启后加载新代码，58 库 v17→v18（每库留 pre-migrate 备份）、完整性检查通过，未对真实收藏执行整理。教训：**凡是用户据此判断「有没有干活」的数字，都要有一条等式或不变量盯着**（测试先抓出 5 个计数/状态缺陷）；进程级静态并发闸会被一次悬挂调用卡死所有账号，重启接管必须让新实例不被旧实例拖住；**开发容器运行期间 `pnpm --filter @mf/web build` = 把前端单方面部署到真实实例，构建后必须接着重启服务端（哪怕只是为了跑 E2E）**。详见技术方案 §8 6j、决策记录 D92、设计文档文首「交付记录」
- [x] **目录整理落点放开到库内任意目录（D94，2026-11-25）**：用户实机整理「C 硬件」，「辣品导购平台」被归到「C 硬件 / 购物导购」——「所有目录都可以是目标，不一定非要在当前父级目录」。查真实任务记录：模型认对了主题（计划理由就是「辣品优惠券导购平台」），是 D92 把书签落点限定在来源子树内，模型只能在那下面建子目录。改：**来源与落点分开**——来源仍是所选目录及子目录，目标是库内任意目录（收纳盒与「私人收藏」及其后代除外）；与来源主题无关的内容优先归到库内其他现有目录，没有合适目录且无关的新建**顶级目录**（继承来源目录的浏览器根），属于来源子方向的才建在其下（最多两层）。安全阀：单次新建顶级目录 ≤8 个（超出的保留原位并说明）、模型漏答落点按名称词元兜底；规则模式同名目录取库内任意目录（来源内优先、其次全库唯一、歧义保留）。结果呈现：`moved_outside`「其中 N 条归入了这个目录之外」+ 目录变化带 `outside`「目录外」标记与完整路径。验收：server 366（整理任务 30 例，新增 5 例）+ typecheck + 管理台相关 E2E 12 例；按 D93 规范收尾（构建 → E2E → 重启容器 → 验证，无迁移）。教训：**限定范围的安全约束要分清「来源」和「落点」，捆在一起会让正确的判断得不到正确的执行；用户报「分类明显不对」先看任务记录里模型给的理由，这次是规则问题不是模型问题**。详见决策记录 D94、设计文档文首「修订：落点范围」
- [x] **目录整理粒度控制：新目录至少 3 条同类才建（D95，2026-11-25）**：用户再测「C 硬件」——「分类太细了，基本上一个目录一个网址」「硬件目录下的购物导购是什么意思」。只读查真实库：第二次任务 7 条移动新建 7 个目录、每个 1 条（含顶级「3D建模平台」）；辣品仍在第一次整理建出的「C 硬件 / 购物导购」——模型选中、同名兜底、被判「已在合适位置」三条路径都能造成。C01–C05 等编号前缀不是整理功能加的（`imported`，随 2026-11-17 首次导入的数据而来）。改：① 成组门槛 `MIN_NEW_FOLDER_ITEMS = 3`——新目录直接承接不足 3 条不建（二级回流一级；一级只保住一个子目录时连子目录一起撤销，保住两个及以上留作归组目录），复用现有目录不受限，排在顶级数量闸与总数上限之前；② 归纳/合并提示词要求小主题并入更宽主题；③ 来源目录里自动整理建的、不足 3 条的小目录不进落点候选，其余带 `aiCreated:true`；模型明确回答「不复用」时同名兜底不再覆盖，落点兜底只看用户自己的目录名；④ 原因码 `too_few_to_group` + 摘要「N 条同类太少，未单独建目录」，演示桩同步；⑤ **追问补规则**（「明显不适合当前目录的会不会移到别的大分类」——初版「同类太少不建目录」会让它留在原地）：与来源无关、同类太少的主题不留原地，归入映射输出的 `fallbackId`（最接近的顶级大类，不得指回来源目录或其子树；原因 `fallback_category`），来源内的子方向仍保留原位，大类无效时保留原位。验收：server 375（整理任务 39 例，新增 9 例；退回旧逻辑四条关键用例确实红）+ 各端 typecheck + E2E organize-task 5 例与管理台回归 + ?mock 截图；按 D93 收尾（构建 → 重启 → 验证，无迁移）。顺带修了测试替身合并阶段解析形状错误（长期抛错被容错吞掉、没有用例真正走到主题合并）。**未验证**：真实模型在新规则下的效果。**未做**：真实库里两次任务未撤销、10 个 1 条书签的自动整理目录仍在，清理须由用户在「整理记录」倒序撤销；编号前缀属用户命名，未改。教训：**「不让它建目录」≠「让它留在放错的地方」，收紧粒度时要复查被收紧的条目去了哪里；粒度这类「建不建」的问题要写成确定性规则，提示词只能引导；兜底要分清「用户建的 / 系统放错的」「没答 / 答了不复用」——善意兜底会把上一次的错误原样复制并显示成「已在合适位置」**。详见决策记录 D95、设计文档文首「修订：粒度控制」

## 技术核对遗留项

- providers.json：**MiniMax / 小米 MiMo / 腾讯 TokenHub 的 baseUrl 当前为 null（TODO_VERIFY）**，添加时不预填——2026-11-18 曾核实填入、后又退回待核实，以文件为准；腾讯疑似订阅型网关倾向移出；Anthropic 预设 apiStyle=anthropic 但 llm-client 对话未适配其协议（拉模型列表已兼容），选用前需补适配
- captureMHTML 兼容性探针清单（`docs/归档/开发工作/A4-3-pageCapture探针.md`，真实 Chrome/Edge 矩阵回填；E2E 探针 RUN_REAL_PROBE=1）
- 浏览器平台约束（写扩展必须遵守）：书签栏文件夹原生下拉不可定制、文件夹无角标 API——收纳盒文件夹只做投递口，管理入口 = 工具栏图标角标 → popup；contextMenus 支持 page/link 右键但不支持 bookmark 树右键（书签的自定义右键只能在管理台页面内做，D52 行右键菜单即此定位）
