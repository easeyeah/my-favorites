# AGENTS.md — my-favorites 项目规范（AI 会话必读）

> AI 辅助开发项目。任何接手本仓库的 AI 会话先读完本文件再动手。

## 接手与交付文档

1. 从[文档地图](docs/README.md)进入。按用户本次指令和[当前任务](docs/开发任务/README.md)确认范围。功能开发、验收、排障前先读[功能索引](docs/功能设计文档/README.md)对应编号篇（D114）。归档中的派工指令、待办与门禁仅供追溯，不自动执行。
2. 新任务在 `docs/开发任务/` 命名为 `Dxxx-主题.md`（尚无决策号时可用功能名）并登记。范围、验收条件、实施记录、返工和复验写在同一份任务书。设计定稿后、开工前必读[功能实现规范](docs/开发规范/功能实现规范.md)（D112）。按用户已确定的范围一次交付。专题设计稿落在 `docs/功能设计文档/专题/Dxxx-主题.md`。
3. 功能收尾必读[容器开发与更新规范](docs/开发规范/容器开发与更新规范.md)（D93）。以代码和实测更新[产品](docs/产品.md)、[技术方案](docs/技术方案.md)及对应功能篇。新决策只追加到[决策记录](docs/决策记录.md)。代写提交前必读[提交与发版规范](docs/开发规范/提交与发版规范.md)（D90）。
4. 验收结束后把任务书和证据一起移至 `docs/归档/开发任务/YYYY-MM-主题/`（正文默认 `任务.md`，截图进 `assets/`），同步更新两侧索引并检查相对链接。未决事项进入[待解决问题](docs/开发任务/待解决问题.md)，保留证据、影响与复验条件。范围内未完成的功能不能靠归档宣告交付。不要把每轮开发日志追加到本文件。

> 原型 `docs/原型/`（17 屏 + 流程图）**已冻结，仅作历史参考，其中部分界面已被推翻（侧栏聊天、popup 页签、三档新标签页）**——界面规范以本文件「管理台 UI 设计规范」节为准，改动直接落 `apps/web` 代码并用 `?mock` 演示模式验收。

## 项目一句话

把失控的浏览器书签堆，用 AI 整理成一个每天使用的个人导航主页。**当前交付形态 = MV3 扩展 + 自建 Docker 单容器服务端（SQLite）**；官方云 SaaS 与纯本地扩展为规划形态（D15，勿把预留当已实现）。

## 开源核心与私有运营（D215）

先按[分仓规范](docs/功能设计文档/专题/D215-开源核心与私有运营分仓.md)判断归属。此仓是公开核心，所有变更按可公开发布处理。

- 扩展、Web、服务端、通用引擎、部署策略、权益执行、公开协议和模拟器都在此仓。自建与官方云共用主线、同一核心镜像和同一扩展。默认自建开发，云端差异通过部署策略、能力和权益接口处理。
- 品牌官网与用户文档在平级独立 Git 仓 `my-favorites-website`。订单、支付、内部计价规则、权益账本、员工控制台、运营服务、正式云编排和真实联调在平级独立 Git 仓 `my-favorites-ops`。禁止在公开仓创建运营分支副本、嵌套私有目录、子模块、跨仓依赖或软链接。跨仓任务分别读取各仓 AGENTS.md、检查 Git 根目录，分别测试、提交和发布。
- 公开 CI 只使用虚构测试身份和回环模拟器。真实密钥、用户数据、备份与日志不得提交到任一仓库。提交前执行 `node scripts/check-public-boundary.mjs`，Husky 与 CI 使用 `--index` 校验快照。
- 新增资源消耗点同步验证自建离线、云端正常与超额、托管到期、运营不可用和查看导出。协议变更先兼容旧客户端，再升级调用方。

## 技术栈（已定，勿更改选型，有异议先提出讨论）

- **TS 全栈 monorepo**：pnpm + turbo；Node ≥22.13（D151 写入闸使用 `DatabaseSync.function`；当前 Docker 镜像基线 Node 24）
- 扩展：Manifest V3 + WXT + React 19 + Tailwind v4（options 页是原生 DOM 例外）
- 服务端：Hono（Node）；自建 **node:sqlite 内置驱动**，SQL 集中在仓储层 `apps/server/src/db/store.ts`（ORM 后置到云端引 PostgreSQL 时评估）
- 队列/调度：**现状无框架**——浏览器镜像走 SQLite 表 `pending_browser_ops`，后台任务走 setInterval；📋 云端规划 pgboss/JobQueue 抽象，**不引入 Redis**
- LLM：`packages/ai` 统一出口，OpenAI 兼容协议 + `providers.json` 纯数据注册表（15 预设）；无 BYOK/env LLM 时全线降级规则引擎
- 正文提取：D97 起扩展端 `@mozilla/readability` 为主干提取（未列出脚本 files 注入 + DOM 属性回传），主干 <200 字/抛错/受限页回退旧 `innerText` 口径（2 万字截断），服务端 guardedFetch + 正则 meta/粗取正文；快照以扩展 `chrome.pageCapture.saveAsMHTML` 为主通道（2026-12-01 回写，旧「无 Readability 依赖」陈述已过时）
- 向量：`bookmark_embedding`（D97，JSON，向量来自本机 embedding 服务）+ `content_cache.embedding` 语义搜索 + 内存余弦 + k-means-lite 聚类；D97 目录原型分类 + D124 敏感内容语义第二道闸（双质心 margin，只读已有向量），无外部向量库

## 仓库结构（实际）

```
apps/extension   # WXT 扩展，入口包括 background / popup（单面 D46）/
                 #   welcome（连接引导）/ viewer（快照查看器）/ capture-extractor（正文提取）
                 #   无 sidepanel（D42 删）、从未有 offscreen
apps/server      # Hono API + 静态托管管理台 + 公开导航站 /s/:slug 渲染（云端/自建同代码，env 区分）；内部按层分目录，见下
apps/web         # Web 管理台（React + shadcn/ui；?mock 演示模式在 src/lib/mock.ts）
apps/e2e         # Playwright（加载未打包扩展 + 真服务端）
packages/shared  # 领域模型、zod schema、URL 规范化 v2、分类/隐私/敏感词/站点信号引擎、netscape
packages/ai      # providers.json + OpenAI 兼容 llm-client（审核错误识别）
docker/          # Dockerfile（dev/prod 多目标）、compose.dev.yml、compose.full.yml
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
├── db/         # 数据层：connection（node:sqlite 连接）· migrate · store（全部 SQL；D130 起 partial-class——store.ts 类壳+签名接口，store/ 12 领域方法组+rows）· registry · tenancy
└── security/   # 认证与凭据：security（鉴权中间件/限速/首启）· auth · password · nav-auth · secret-box · fetch-guard · hash
apps/server/test/<领域>/   # 集成测试（makeEnv 起整套 app）：app bookmarks inbox organize materials sync maintenance security
```

1. **依赖只向下**：`routes → services → db`，`security` 横切；`services` / `db` 不依赖 Hono（`services/materials/mcp.ts` 是协议处理器，唯一例外）。`routes` 不写 SQL、不手写事务——数据访问与多语句事务一律收进 `db/store.ts`（D106 登记的 6 处内联 SQL + 2 处手写事务欠账已于 D107 清零）
2. **加路由**：写进 `routes/` 对应资源文件；新资源 = 新文件 + 在 `app.ts` 挂一行。同前缀里静态段必须先于 `:id` 段注册（`/bookmarks/top` 先于 `/bookmarks/:id`、`/materials/facets` 先于 `/materials/:id`）；各资源前缀互不遮蔽，模块间挂载顺序无关
3. **加后台任务**：启动器写进 `jobs/scheduler.ts`，由 `index.ts` 拉起；任务本体按领域放 `services/`
4. **加测试**：走 `makeEnv()` 的集成测试进 `test/<领域>/`，文件名按它锁住的行为或决策命名；不起 app 的纯单测留在模块旁（`foo.test.ts`）
5. **不回平铺**：`src/` 根目录只允许 `index.ts / app.ts / version.ts`；`db/store.ts` 已于 D130 按领域 partial-class 拆分（类壳+签名接口 754 行，方法在 `db/store/*.ts`，调用方零改动）；`services/pipeline.ts`（1593 行）、`db/migrate.ts`（只追加历史档案）仍未拆——要拆先单独立项评估

## 常用命令

```bash
pnpm install                     # 安装
pnpm dev                         # turbo 全量 dev
docker compose -f docker/docker-compose.dev.yml up   # 服务端必须跑在 Docker 里；默认只起主实例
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
3. **用户数据安全**：删除类操作永不自动执行（AI 只出建议清单；MCP 删除须用户在当前对话确认后才执行，D250）；AI/自动整理采用「直接生效 + 可撤销」（D27），AI 产生的所有移动必须写入 `organize_version` 且撤销入口可达（手工拖拽/逐条 PATCH 是用户直接操作，不写版本——产品.md §10⑫ 已登记此差异）
4. **版权红线**：公开导航站永不展示快照内容，仅站点级元数据+摘要（且仅限站点已发布的公开范围——D170 起默认「全部目录」减去「不公开的目录」，私密 / 归档 / 已转资料 / 收纳盒 / 「私人收藏」永不公开；D30 文章/详情页不进公开投影）
5. **导入不进收纳盒**：`ingest` 直接落映射目录，走两阶段整理；收纳盒只接"以后随手丢"的增量
6. **不更新容器不算交付**：功能开发完成后必须把改动更新到运行中的开发容器并验证生效（web 构建 / 服务端重启 / 依赖变更重建镜像成对做到），再写交付说明；交付说明须如实写明真实实例的状态、执行过的命令与数据库迁移结果。只构建不重启、或声称「未部署」而实例已被更新，一律视为未交付（D93）

## 管理台 UI 设计规范（2026-11-18 定稿 · D39 修订主色，违反=返工重做）

1. **视觉基调 = shadcn 结构 + 品牌靛蓝主色**（D39，母版 `assets/brand/`）：zinc 中性色不动；主色 = 中靛蓝 `#4F46E5`（主按钮/激活页签/选中态），hover 加深 `#4338CA`，焦点环靛蓝；彩色只做两类用途——品牌主色 + 语义标注：失效=红 / 疑似=琥珀 / 正常=绿的小圆点与徽章。图形标为纸舟，只进 logo；不做品牌渐变、不做彩色头像块、不自创配色。官网视觉独立，不把宣纸/朱砂搬进控制台
2. **布局**：顶部轻导航（logo 一行、导航页签第二行）+ 居中窄栏 `max-w-[920px]` 随页面自然滚动。禁止全屏侧栏壳、悬浮窗、点阵画布、框中框、页面级内部滚动条（固定高度区可用 `.scroll-slim` 细滚动条）。**页签标题统一口径**：h2 = 页签同款 lucide 图标（size-4）+ `text-lg font-bold`，副标题 `text-[13px]`——与导航站基准一致（PageHeader 用 icon 参数），不得出现无图标/text-xl/串号图标
3. **禁边框分层**：层次靠 shadow 与 `bg-muted` 浅底圆角条；边框仅限功能必需件（输入框 / Sheet·Dialog 浮层 / 上传虚线框 / 模板选择这类选择器）
4. **表格与列表（强制）**：所有数据表格与行式数据列表必须具备整行 hover / focus-within 文字反馈（D224，偏好选项行背景不随状态变化，书签库与资料库的数据行另有整行浅底反馈，当前项标题仅加粗，选中前后内边距一致）（复用 `.data-row`，真实 table 数据行有全局兜底），不得遗漏只读行；高亮不代表整行可点击，无动作不加 pointer。**行内及分页按钮统一小号 `size="xs"`（h-7、text-xs，图标约 14px），图标按钮也不得超过 28px；顶部工具栏/弹窗按钮保持原尺寸**，形成层级辨识。分割线必须是独立元素（不挂在圆角行 border 上，与圆角解耦）；行内信息位 ≤4 个。**管理台页面上的行式数据列表复用 `.list-row`（`min-h-11`、`px-2 py-2.5`，与 `.settings-row` 同高）；弹窗内密集选择列表和书签库/资料库主列表不套这层。**
5. **页面结构**：高频路径默认露出；低频/高级操作折叠或收进弹窗/页内栏；设置二级页 `#settings/<sub>`；能力二级页 `#capabilities/<sub>`（D191，顶栏右侧与设置并列，承接模块/AI/MCP/Webhook，不进内容页签滚动区）；说明文案压成一行；主操作按钮无改动时置灰显示「已保存」类状态。注意：**版本历史是书签库右栏互斥面板（不是 hash 二级页）**，导航站设置复用响应式左右布局，栏目路由为 `#nav/<sub>`，`#nav` 默认显示内容，各栏目共用预览与保存（D228）；公开范围用两态切换 +「选择目录」搜索式弹窗，不平铺全量目录（D170）
6. **首页哲学**：产品自动替用户处理，不给用户派任务——首页=问候 + 自动化承诺条 + 已完成的自动动态（可撤销）+ 内容浏览 + 安静事实行；禁止待办清单（「今日建议」形态已被否）
7. **整理 = 功能点行式列表**（点了就跑，结果区/弹窗化），不做聊天框（D42）；撤销 = 逆放 diff 生成新版本，版本历史面板是唯一安全面
8. **能力模块**：core 常开。navsite、ai、kbexport 注册在 `apps/web/src/lib/modules.ts`，随账号偏好保存。对应服务端入口在 `apps/server/src/app.ts` 统一检查开关（D127、D158）。
9. **带前缀的显示名走唯一归一函数**：收纳盒显示名必须经 `inboxLabel()`（剥前导 emoji 再补恰好一个，兼容数据层自带「📥 收纳盒」的 D36 命名）——禁止手拼 `📥 ${name}`；回归锁 `apps/e2e/tests/inbox-label.spec.ts`（真实库断言恰一个图标）
10. **迭代方式**：改 `apps/web` 代码 → `?mock` 演示模式（`lib/mock.ts` 网络层拦截）→ 浏览器逐页截图自检（标准：像 shadcn 官方 demo 一样干净）→ 交付；不再走原型评审

11. **多栏目设置页统一双栏（D256）**：用户中心、设置及同类多栏目配置页复用 `.settings-layout`、`.settings-nav`、`.settings-nav-item` 与 `.settings-panel`。宽屏左侧常显栏目菜单、右侧只显示当前栏目的内容，切换栏目时菜单保留。窄屏将菜单放在内容上方并允许折行。当前项加粗并标记 `aria-current="page"`。每个栏目保留可直达、可刷新的路由。

### 管理表格补充规范（强制）

- 所有管理功能的数据表格及行式数据列表必须支持**页码分页**：统一复用 `NumberedPagination`，显示总条数、当前页/总页数、上一页、可点击页码、下一页；当前页品牌色高亮，大量页码采用首尾 + 当前页窗口 + 省略号，不得只给上下页或以无限滚动/加载更多替代。
- 默认每页 10 条；**书签库主列表与资料库主列表每页 20 条**；操作日志等密集只读数据可 25 条。筛选条件变化回第一页，增删后校准合法页码；边界禁用翻页，加载中禁重复请求，页码按钮带 `aria-current="page"`。新功能与改动到的旧管理列表必须遵守，存量未统一的列表应在后续改动时迁移，不得声称已全量改造。
- 所有数据行必须具备悬停文字反馈及可辨识的键盘焦点；行内按钮及分页按钮（上一页/页码/下一页）统一用 `size="xs"`（28px、text-xs），顶部/弹窗操作保持原尺寸，独立分割线不与圆角行耦合。


## 异步与性能规范（2026-11-21 定稿 · D62，违反=返工）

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

## 功能实现规范（2026-11-30 定稿 · D112，违反=返工）

> 缘起：「整理预览」设计稿把同一个功能拆成 P0 / P1 / Phase 2 分批交付，用户否决：「实施顺序禁止分期实现」。细则见 [`docs/开发规范/功能实现规范.md`](docs/开发规范/功能实现规范.md)。

1. **一个功能一次做完**：设计文档定稿的范围就是这一次交付的范围，全部实现、全部验收；禁止把同一个功能拆成 P0 / P1 / 二期（「一期/二期」「本期先做、后续补齐」同义，均禁止）。D34 的能力切片仍然有效——切片划分的是能力，一个切片必须完整交付，切片内部不再分期。
2. **实施顺序 ≠ 分期**：内核 → 接口 → 界面 → 端到端是同一次交付内的步骤，任何一步没完成整个功能不算交付。
3. **「不在范围」不能是功能的必要部分**：判断标准只有一条——没有它，用户的核心诉求还能不能达成？不能，它就属于范围。范围外的必须写明「不在范围」并给出理由。
4. **范围在开工前定死**：拿不准的写进设计文档「待拍板」，定完再开工；开工后要增减范围，先改设计并重新确认，不边做边砍。「已知实现差异」（产品.md §10）登记的是缺陷与漂移，不是分期的许可。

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
- DB 迁移只前进不回滚（`apps/server/src/db/migrate.ts`，版本以迁移清单为准）；迁移前自动 VACUUM 备份 + D127 每日备份（integrity_check + gzip，保留 7 天）
- **功能变更必须回写活文档**：改 `docs/产品.md` / `docs/技术方案.md`（不再递增文档版本号）；新决策追加 `docs/决策记录.md` 下一编号；半成品标 🚧 并登记进产品.md「已知实现差异」一节（D48）

## 本地测试（Docker 优先）

服务端一律在本地 Docker 运行（开发环境即自建端形态）。默认编排不注入模型地址：管理台 BYOK 优先，也可成对设置 `LLM_BASE_URL` 与 `LLM_MODEL`；两者缺一则降级规则引擎。测试四层：shared/ai 单测 / server API 集成（vitest）/ Playwright E2E（加载未打包扩展）/ 镜像冒烟。走查以「真实数据 + 真机/浏览器截图」为准——静默 catch 曾让 /bookmarks/top 与 popup suggest 两处功能长期失效（D40、产品.md §10①）。

## 浏览器平台限制

书签栏文件夹原生下拉不可定制、文件夹无角标 API——收纳盒文件夹只做投递口，管理入口 = 工具栏图标角标 → popup；contextMenus 支持 page/link 右键但不支持 bookmark 树右键（书签的自定义右键只能在管理台页面内做，D52 行右键菜单即此定位）
