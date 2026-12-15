# Web 优先形态 · 设计文档（D143，2026-12-11）

> 状态：✅ **已交付（2026-12-11）**。用户 2026-12-11 问「能不能脱离浏览器插件运行，只做书签、资料和导航站」，调研后拍板「方向我认同，可以写个文档」；同日后按推荐执行（四项待拍板全按推荐：清扫常驻开 / ?add 保留确认步 / MCP folder 名解析 / SW 无离线）。交付记录见文末 §交付记录；活文档已回写产品.md / 技术方案.md / 决策记录 D143。
> 调研方法：竞品官网实抓（2026-12-11）+ 本仓代码逐点核实。本文所有「现状」陈述带代码锚点；竞品事实带来源链接。

## 1. 背景与调研结论

### 1.1 用户问题

产品当前唯一交付形态 = MV3 扩展 + 自建服务端（产品.md §5）。用户问：**脱离扩展，只做书签管理 + 资料库 + 导航站，是否成立、是否有价值？**

### 1.2 竞品事实（官网实抓）

| 产品 | 必须装扩展？ | 无扩展捕获通道 | AI / MCP | 自托管 | 商业状态 |
|---|---|---|---|---|---|
| [Raindrop.io](https://raindrop.io) | ❌ 网页版完整 | 粘贴、HTML 导入、API、第三方自动保存 | 建议级分类、**MCP**、全文检索 | ❌ | freemium，10+ 年 |
| [Karakeep](https://karakeep.com)（原 Hoarder，30k+ stars） | ❌ | 粘贴、导入、**RSS**、移动分享、**API/CLI/MCP 写入** | AI 标签/摘要/语义/OCR/自动化规则、**MCP + agentic skills** | ✅ Docker | 开源 + 云 Pro |
| [Linkwarden](https://linkwarden.app)（20k+ stars） | ❌ | 粘贴、导入、RSS、**Floccus 同步**、浏览器上传（登录页） | AI 标签 | ✅ Docker | 开源 + 云订阅 |
| [Cubox](https://cubox.pro)（中文） | ❌ | 手机分享、**微信转发**、Email、API/CLI | AI 摘要/问答/翻译/朗读 | ❌ | freemium + Pro/AI |
| [Readwise Reader](https://readwise.io/read) | ❌ | **RSS/newsletter 邮箱**、PDF/EPUB 上传、导入 | Ghostreader、**MCP + CLI**、每日回顾 | ❌ | $9.99/月，2017 起自筹盈利 |
| [start.me](https://start.me) / Symbaloo | ❌（设为浏览器主页） | 手工建导航 + 小组件 | ❌ | ❌ | freemium |
| Pinboard / Wallabag / Shaarli | ❌（bookmarklet/网页） | 粘贴、bookmarklet、导入 | ❌ | 部分 ✅ | $22/年 / 开源，长期存活 |

**市场信号：**

1. **免费「稍后读」已死，付费「积累与复用」活着。** Pocket 2025-07-08 关闭（Mozilla 归因浏览习惯变迁）、Omnivore 2024 年底关闭（团队并入 ElevenLabs）——均为公开报道（调研时主源不可达，日期为公认事实）；同期 Readwise 盈利、Karakeep/Linkwarden 星数飞涨。用户付费买的是「存了之后能用起来」，正是本产品「整理 → 导航站 → 资料供 AI 消费」的定位。
2. **扩展可选是行业标准形态。** 上表无一家把扩展当必需入口；捕获通道多样化（粘贴/导入/分享/RSS/Email/CLI/MCP/bookmarklet）是常态。
3. **MCP 正在变成标配。** Raindrop/Karakeep/Cubox/Readwise 全有 MCP 或 CLI——「AI 一等消费者」定位仍对，但护城河必须升级为「MCP 读写全库 + 自托管轻量 + 中文敏感治理」的组合，不再是「有 MCP」。
4. **浏览器同步不必自研。** [Floccus](https://floccus.org)（开源扩展）原生支持 Linkwarden/Karakeep 后端——两家都没自己写同步引擎。本产品 D49–D87 同步引擎是项目史上最重维护面，存在「兼容 Floccus 替代自研」的行业现成路径（本切片不做，见 §6）。

### 1.3 结论

**可行，且方向正确。** 用户想保留的三样（书签/资料/导航站）全部是服务端资产，零扩展依赖；真正绑死扩展的是双向同步、新标签页、MHTML 快照、登录墙就地抓取——其中同步是最重负债、新标签页留存回路已被 D132 证明脆弱。差异化（AI 整理引擎 + 预览评估、导航站发布、单容器 <300MB NAS 轻量、中文敏感治理）100% 在服务端，脱离扩展后全部成立。

## 2. 目标形态定义

- **目标形态（B）：Web 优先 + 可选轻量捕获扩展。** 管理台/服务端是产品本体；扩展从「必需入口」降级为「捕获加速器」（目标只留 popup 收藏 + Readability + MHTML 快照，瘦身本身另立项，见 §6）。
- **终态方向（A）：纯 Web/服务零扩展**也可完整使用——本切片交付后即成立。
- 与产品.md §5 部署形态的关系：**不改部署形态**（自建/官方云同一套代码），改的是**入口依赖**。本切片**零扩展改动**（扩展现状继续可用，不重建）。
- 交付后的无扩展完整旅程：注册/登录 → HTML 导入（或粘贴 / bookmarklet / 系统分享 / MCP 收藏）→ 自动归位与 AI 整理 → 资料库 → 发布导航站 → 设为浏览器主页 → AI 经 MCP 读写消费。

## 3. 现状盘点（代码核实，2026-12-11）

### 3.1 无扩展完全可用的服务端资产

管理台全部（目录树/搜索/⌘K/批量/行内编辑）、AI 整理全链路（任务/预览/评估/撤销/大类体系 D110–D126）、资料库 + AI 分类 + Markdown 导出、MCP（只读三工具）、导航站发布（4 模板/密码/公私边界）、死链/查重/摘要/向量/敏感治理、HTML 导入（D116 已收口服务端）/JSON 导入导出、多用户/BYOK/隐私引擎。

### 3.2 随扩展消失的能力

双向同步（D49–D87）、新标签页日活钩子（D40/D132）、MHTML 快照（`chrome.pageCapture` 独占）、登录墙/内网/反爬页就地抓取（Readability 主通道，D97）、popup/右键/快捷键收藏、welcome 读书签树导入（HTML 文件通道已在服务端，可替代）。

### 3.3 已验证缺口（本设计的直接动因）

| # | 缺口 | 代码锚点 |
|---|---|---|
| G1 | **粘贴 URL 后标题永远是裸 URL**：创建时标题回退 `body.url`；服务端抓取明明提取了 title 却丢弃（只回写 description 与正文） | `routes/bookmarks.ts` POST /bookmarks（`title: body.title ?? body.url`）；`services/pipeline/crawl.ts` crawlOne（`extractPageSnippet` 返回 title，解构只取 description/text） |
| G2 | **「丢入即自动归位」无扩展时不成立**：web 添加落收纳盒后无任何服务端触发；整点清扫挂在 `MF_MAINTENANCE_INTERVAL_HOURS` 闸内（默认 0=关），摘要兜底补扫不补抓正文——必须手点「AI 归位」 | `routes/bookmarks.ts` POST /bookmarks（无 processInbox 调用）；`jobs/scheduler.ts` startScheduler（`hours <= 0 return` 后才挂 sweep）；`services/pipeline/summary.ts`（无 crawl） |
| G3 | **捕获通道单一**：无 bookmarklet、无 PWA/share_target、MCP 只读不可写（AI 不能替用户收藏）、无 RSS | `apps/web/index.html`（无 manifest）；`services/materials/mcp.ts` TOOLS（仅 materials 三工具） |

既有可复用资产：`/favicon` 回填（D47/D60，web 行挂载即回填，粘贴书签的图标已有着落）；D82 实时刷新链路（标题回填经 `store.updateBookmark` → 变更事件 → 管理台无闪烁刷新，零新做）；`crawlOne` 隐私/敏感/stale/revision 守卫齐全（新触发点自动继承）；`processInbox` 状态机与扫描队列（并发闸既有）。

## 4. 范围（一次交付，D112）

### A · 收藏即自动补全（服务端）

**A1 标题回填收口 crawlOne 单点。** `crawlOne` 元数据回写段增加 title：当 `bm.title === bm.url_raw`（占位标题）且 snippet.title 非空时写回真实标题。守卫与 description 回填完全同口径：`skipMeta`（整理任务取证）跳过、stale/revision 检查后才写、**用户手填/手改的标题永不覆盖**（title ≠ url_raw 即非占位，D77 用户意图神圣）。占位判定是确定性规则不是启发式猜测，命名导出（如 `isPlaceholderTitle`）。回填经 `store.updateBookmark` 单点 → D82 链路自动呈现。

**A2 创建后置动作收口单点 + 触发。** 新增 `pipeline.onBookmarkCreated(bm, { source })` 单点，收口创建后置动作：既有 materialize 触发（视频/图片 URL 形态）+ webhook 派发 + **新增内容触发**——

- 落收纳盒 → 异步触发 `processInbox([id])`（规则/原型/LLM 既有流水线，正文取证内含）；
- 落普通目录且占位标题 → 异步触发 `crawlOne(id)`（background 预算）；
- 落普通目录且真实标题（扩展捕获 / 用户手填 / MCP 带 title）→ 不触发抓取（扩展随后 `/content/capture`；手填标题尊重用户；正文可经显式转资料/目录提取/整理取证等既有通道到达）。

`POST /bookmarks` 路由与 MCP `bookmarks_add`（D 项）**共用此单点，零分叉**（D102②）。触发即返回（D62①），内部走既有扫描队列/执行槽限流（D62②，禁止每收藏一发无上限并发），失败落 `inbox_state retry` / `cache.fail_reason`（D62③，既有可观测面）。与扩展 flush 并发时靠 `processInbox` 状态机防重复分类，补回归锁。

**A3 收纳盒清扫常驻。** 清扫从 `startScheduler` 的 `MF_MAINTENANCE_INTERVAL_HOURS` 闸内拆出，改为独立常驻启动器 `startInboxSweep`（D58/D63 先例：常驻不挂可选开关），`index.ts` 拉起：启动补扫 + 每小时（`INBOX_SWEEP_INTERVAL_MS = 3_600_000` 命名常数）逐用户库处理 pending/retry（既有口径）。`MF_MAINTENANCE_INTERVAL_HOURS` 继续只门控死链涓流。**§10⑧「清扫默认策略」待决策就此落定：服务端常驻默认开**（待拍板 §7-1）。扩展侧 alarm 不变。`makeEnv` 不拉起启动器（D106 口径），存量测试零干扰。

**不变量**：任何无扩展捕获的书签，最终都应获得真实标题与正文证据——隐私/敏感拒绝除外（原因落库可解释，红线②）。收纳盒条目归位后若仍占位标题且缓存无正文、无失败记录 → 经同一守卫补触发一次 `crawlOne`（规则命中路径不取证的补全；LLM 路径已取证不重抓）。

### B · bookmarklet 与 ?add 落地（web）

**B1 ?add 落地单点。** 书签库支持 hash query `#bookmarks?add=<url>&title=<t>`：进入即打开既有「添加书签」弹窗（`library-dialogs.tsx` AddBookmarkDialog）预填 URL/标题，用户确认一步落库（保留目录建议回显，防误存）；消费后清除 query（刷新不重弹）；未登录时登录门控保留参数，登录后回到预填。**bookmarklet 与 PWA 分享（C 项）共用此落地，单一入口**（D102②）。

**B2 bookmarklet 生成。** 设置页新增「捕获通道」分区：可拖拽的 bookmarklet 链接（`javascript:void window.open(location.origin + '/#bookmarks?add=' + encodeURIComponent(location.href) + '&title=' + encodeURIComponent(document.title), '_blank')`，origin 取当前管理台地址——web 由服务端同源托管，无需配置）。拖到书签栏后任意页面点击 → 新标签打开管理台预填弹窗 → 确认收藏。摩擦如实标注：两步（点击 + 确认）vs 扩展一步；确认步保留分类建议可见性。

### C · PWA 与 Web Share Target（web + 静态托管）

**C1 manifest。** `apps/web/public/manifest.webmanifest`：name/short_name「my-favorites」、start_url `/`、scope `/`、display standalone、theme_color `#4F46E5`（D39 品牌主色）、icons 192/512 PNG（从 `assets/brand/` 母版一次性导出 committed 资产，现有 SVG 继续做 favicon）。`index.html` 挂 link。

**C2 share_target（GET 模式）。** `share_target: { action: "/", method: "GET", params: { title, text, url } }`——Android 系统分享面板出现「my-favorites」。启动引导读 `location.search`：url 参数优先，无 url 时从 text 解析首个 http(s) URL（命名 helper，解析不到如实提示手填），归一为 B1 的 `#bookmarks?add=` 落地（**与 bookmarklet 同一单点**）。

**C3 最小 Service Worker。** `sw.js` network-only fetch 透传（满足可安装性，**零缓存**——部署后资产常新，不做离线壳，离线不可用如实标注）；仅生产构建注册（`import.meta.env.PROD` 门控，dev/?mock 不注册防 HMR 干扰）。服务端静态托管既有链路直接服务 manifest/sw.js/PNG，无新路由。

**C4 平台限制如实呈现（设置「捕获通道」分区文案）。**
- iOS Safari 不支持 Web Share Target → 提供「快捷指令」配方文本（分享面板 → 快捷指令 → 打开 `管理台/#bookmarks?add=…`）可复制，或复制链接粘贴；
- PWA 安装要求安全上下文（HTTPS 或 localhost）→  HTTP 局域网部署时分区检测 `isSecureContext` 如实显示「当前部署不可安装 PWA，bookmarklet 不受影响」+ HTTPS 反代指引（`MF_TRUST_PROXY` 既有支持）；
- Android 真机分享面板验收留用户实机（E2E 覆盖 manifest 契约与落地链路，无法模拟系统分享面板，如实登记）。

### D · MCP 读写升级（服务端）

`services/materials/mcp.ts` TOOLS 增三工具（materials 三工具不动，共六工具）：

| 工具 | 入参 | 行为与边界 |
|---|---|---|
| `bookmarks_add` | url（必填，http(s) scheme 闸 D134）、title?、folder?（目录名）、description? | 与 `POST /bookmarks` 共用创建单点（A2）：canonical 查重（命中回 existing + duplicate/materialized 提示）、无 folder → 收纳盒 + 自动归位；folder 名经 shared `folder-match` 归一解析（D99/D131 单点，歧义不猜 → 落收纳盒并在返回中说明）。**不写 explicit 学习信号**（AI 收藏非用户手动意图，D77 边界）；source 标记 `mcp` |
| `bookmarks_search` | q?、folder?（目录名，归一解析后含子树）、status?、limit（默认 10 上限 50，与 materials 同口径） | 摘要级行（id/title/url/folder_path/summary/tags/collected_at）；**私密永不返回**（MCP 是外部 AI 面，无 X-MF-Private 通道，边界严于管理台）；materialized 隐藏行不返回（既有 listBookmarks 口径）；folder 歧义 → isError + 可解释提示（D102⑤） |
| `bookmarks_get` | id | 详情 + 已存全文（content_cache.l2_text ≤2 万字）+ snapshot_count；私密/已转资料 → not_found（已转资料带「请用 materials_get」提示） |

- **隐私汇聚点继承（红线②）**：`bookmarks_add` 本身只存 URL（不抓不模型）；回填/归位经 `crawlOne`/`processInbox` → `bookmarkGate` + `serverDecide` 既有汇聚点，MCP 入口自动继承，**不另写判定**（D102②）。敏感 URL 可收藏（仅存 URL），抓取/模型在下游被拒且原因落库——与 D123「命中保持原位」语义一致。
- 鉴权/限速随 `/api/v1` bearer 中间件（既有），零新鉴权面。`serverInfo.name` 从 `my-favorites-materials` 改 `my-favorites`，instructions 更新为全库口径（信息性字段，非破坏性）。
- 设置 →「MCP 接入」分区文案同步：六工具说明 + 配置示例（既有复制机制）。

### E · Web 首启引导与导航站主页化（web）

**E1 空库首启引导条。** 首页/书签库空态显示四步引导：导入书签（HTML，深链设置「数据」分区）→ AI 整理（深链整理入口）→ 发布导航站（深链 `#nav`）→ 设为浏览器主页（指引）。完成态从**既有事实派生**（书签数 >0 / organize_version 存在 / 导航站已发布），不新增状态表；第四步浏览器设置 web 不可探测，恒为「指引」不标完成（如实）。可关闭（localStorage 记忆，D41 最小配置面）。不做四步向导——welcome 是扩展资产，web 引导是条不是流程。

**E2 导航站「设为主页」指引。** 导航站页已发布状态显示：站点 URL 一键复制 + 主流浏览器（Chrome/Edge/Firefox/Safari）主页设置路径文案。**web 无法程序化设置浏览器主页（平台限制），只做指引**；扩展 newtab 资产本切片不动。留存诚实定位：本切片不做 RSS/日报（§6），回访由导航站 + MCP 消费 + 既有体检钩子承载；D132 点击计数链路在 web 侧继续生效。

## 5. 红线与异步

1. **隐私五动作（红线②）**：所有新抓取入口经 `crawlOne`/`bookmarkGate` 汇聚点，无旁路；MCP 私密永不返回；敏感不抓不送模型（D123/D127 口径自动继承）。
2. **D62 三件套**：A2/A3 触发异步（触发即返回）+ 并发闸（既有队列/执行槽单点）+ 失败可观测（inbox_state retry / cache.fail_reason / 日志），常驻兜底。
3. **D102 汇聚点**：创建后置动作单点（route + MCP 共用）、?add 落地单点（bookmarklet + share 共用）、标题回填单点（crawlOne）、目录名解析单点（shared folder-match）；常数命名（`INBOX_SWEEP_INTERVAL_MS`、占位标题判定、MCP limit 口径）。
4. **用户意图神圣**：标题回填只动占位标题；MCP 不写 explicit 学习信号；手动改目录清自检（既有）。
5. **红线③④**：本切片无删除路径；导航站公开边界不动（E 只加指引）。
6. **资源红线**：零新依赖、零新容器；PNG 为一次性静态资产；SW network-only 无缓存内存增长；bundle 增量可忽略（manifest + sw + 落地逻辑）。无迁移预期（schema 恒 v29）。

## 6. 不在范围（理由 + 后续切片）

| 项 | 理由（判据：没有它，无扩展形态的核心诉求能否达成） | 去向 |
|---|---|---|
| RSS 流入 / 每日摘要邮件 | 留存型**新功能**，非「无扩展可用」的必要部分（收藏→整理→导航→MCP 闭环已成立）；各自是完整切片（feed 发现/轮询/去重/资料分流；SMTP 依赖与 NAS 配置面） | 后续独立立项 |
| 扩展瘦身 / 同步退役 / Floccus 兼容 | **破坏性形态变更**：同步退役触及存量已同步用户数据安全（退役后浏览器与库静默分叉）；Floccus XBEL 树模型与 D81 身份映射语义落差需单独评估；newtab 退役是 BREAKING CHANGE。方向已记录：扩展目标形态 = 捕获加速器（popup + Readability + MHTML） | 单独立项设计（本切片零扩展改动） |
| 服务端 HTML 存档快照 | MHTML 为扩展独占；服务端 single-file 存档（monolith/playwright 类）与 <300MB/≤250MB 红线冲突（Karakeep 用独立 crawler 容器），需资源 profile 评估。无扩展形态快照能力如实缺失（📸 徽章仅对存量快照显示） | 单独评估立项 |
| 微信转发 / Email 捕获 | 需公众号后端 / SMTP 入站基础设施，外部依赖重（Cubox 微信通道是其护城河，短期不复制） | 不做 |
| 官方云 SaaS 运营面 | 产品.md F6.1 既有规划；本切片降低云落地门槛（无扩展商店审核/MV3 维护）但不做计费/运营 | 既有规划不变 |

## 7. 待拍板（定完再开工，D112）

| # | 决策 | 推荐 | 影响 |
|---|---|---|---|
| 1 | A3 清扫常驻默认开（§10⑧ 落定） | **开** | 自建默认 env 下收纳盒自动归位开始工作（此前靠扩展 alarm 或手动）；LLM 成本 = 收纳盒增量分类调用（既有 processInbox 口径，无新成本面） |
| 2 | ?add 落地保留确认步（两步捕获）vs 自动落库（一步） | **保留确认** | 目录建议可见、可改、防误存；摩擦如实标注。自动落库省一步但误存不可见 |
| 3 | MCP bookmarks_add 的 folder 解析：目录名（归一匹配，歧义落收纳盒）vs 目录 id | **目录名** | AI 只知名字；id 需先查询多一轮。歧义不猜（D98 口径） |
| 4 | PWA 最小 SW network-only（无离线壳） | **是** | 离线不可用如实标注；避免部署后陈旧资产（D82 实时口径优先） |

## 8. 验收

**服务端集成（makeEnv，`test/<领域>/`）**
- A1：占位标题回填 / 用户手填标题不覆盖 / skipMeta 跳过 / 敏感不抓（原因落库）/ stale 守卫。
- A2：无扩展无手动，web 创建落收纳盒 → pending→placed 自动归位；非收纳盒占位标题 → 标题/正文回填；重复命中不触发；MCP 与 route 同内核（创建结果逐字段一致）；并发触发不重复分类。
- A3：清扫不挂 `MF_MAINTENANCE_INTERVAL_HOURS`（闸=0 仍扫）；启动补扫；retry 续处理。
- D：六工具契约（add 重复/私密边界/search 私密过滤/get 全文与转资料提示/未知工具 isError）；敏感 URL add 成功但回填被拒原因落库（汇聚点继承证明）。
- **回退验证确实红**（D115/D134 先例）：撤 A1 标题写回 → 回填用例红；撤 A2 触发 → 自动归位用例红；撤 MCP 私密过滤 → 边界用例红。

**web**
- ?add 落地：预填 / 消费清除 / 登录门控保留参数；引导条事实派生与关闭记忆；导航站主页指引与复制；「捕获通道」分区（bookmarklet 生成 / 安全上下文检测文案 / iOS 配方）。
- typecheck + build；?mock 逐页截图走查（D39 口径）；**mock 不得比真实更正确**（D109）：mock 模拟器同口径演示粘贴→回填→归位；D139 parity 网覆盖创建/列表既有端点零漂移。

**E2E（真服务端，新 spec `web-capture.spec.ts`）**
- 粘贴 URL → 标题自动回填 → 收纳盒自动归位全链路（零扩展参与）；bookmarklet URL 落地预填；MCP `tools/call bookmarks_add` → `bookmarks_search` 可见；manifest/sw.js 静态契约断言。

**真实容器冒烟（D93 收尾）**
- web build + `docker restart` 成对；重启前确认无进行中整理/检测任务（D110 教训）；真实实例粘贴一条 URL 验证回填 + 归位；healthz 200、无待迁移；交付说明如实写明实例状态与命令。**零扩展改动 → 无需扩展重建**。

**活文档回写（交付时）**
- 产品.md：F1.2/F2.1/F2.2 捕获通道、F2.9 MCP 六工具、F6 形态表述、§10⑧ 落定、§1.4/§2 Raindrop MCP 事实更新；技术方案.md：MCP 工具表 / 创建触发链 / PWA 静态面；AGENTS.md 进度；功能文档 01/02/03/12/14/17/22 对应篇。

## 9. 决策索引与代码地图

**决策索引**：D15（形态规划）· D27（直接生效+撤销）· D40/D132（新标签页与留存回路）· D47/D60（favicon 回填）· D49–D87（同步负债背景）· D57/D58/D63（常驻兜底先例）· D62（异步三件套）· D64/D66（MCP 定位）· D77（用户意图神圣）· D82（实时刷新）· D99/D131（folder-match 单点）· D102（根因修复）· D106（分层/启动器）· D109/D139（mock parity）· D112（一次交付）· D116（HTML 导入服务端）· D123/D127（敏感治理）· D134（scheme 闸）· D142（suggest 增强）· **D143（本立项）**

**代码地图（现状锚点 → 改动面）**

| 锚点 | 改动 |
|---|---|
| `apps/server/src/services/pipeline/crawl.ts` · crawlOne / extractPageSnippet | A1 标题写回；A2 补全守卫 |
| `apps/server/src/routes/bookmarks.ts` · POST /bookmarks | A2 后置动作收口到 pipeline 单点 |
| `apps/server/src/services/pipeline/`（新 method 组或 inbox.ts） | A2 onBookmarkCreated 单点 + 触发 |
| `apps/server/src/jobs/scheduler.ts` · startScheduler sweep 段 → 新 startInboxSweep | A3 常驻拆分 |
| `apps/server/src/index.ts` · 启动器拉起 | A3 挂接 |
| `apps/server/src/services/materials/mcp.ts` · TOOLS / callTool / serverInfo | D 三新工具 |
| `apps/web/src/pages/library.tsx` + `components/library-dialogs.tsx` | B1 ?add 落地 |
| `apps/web/src/pages/settings/` · 新「捕获通道」分区卡 + MCP 分区文案 | B2/C4/D 文案 |
| `apps/web/index.html` / `main.tsx` / `public/`（manifest.webmanifest / sw.js / brand PNG） | C1–C3 |
| `apps/web/src/pages/`（overview 空态 / nav 页） | E1/E2 |
| `packages/shared` · folder-match（复用，不改） | D folder 解析 |
| `apps/server/src/services/sensitive/sensitive.ts` · bookmarkGate（汇聚点，不改） | 红线继承 |

## 交付记录（2026-12-11）

**范围 A–E 全部交付，零扩展改动、无迁移（schema 恒 v29）。**

- **A 收藏即自动补全**：
  - A1 crawlOne 元数据回写扩为「标题（`isPlaceholderTitle`：title === url_raw 或空）+ 描述」，`skipMeta` 仍整体跳过；写后 `rebaseMaterialCandidate`（自动元数据更新允许重绑候选修订，`materialCandidateMatches` 要求 revision 一致）；移除 `!opts.expected` 门——候选绑定路径（scanOne）补抓后**重读候选**避免旧修订误判 stale。
  - A2 `pipeline.onBookmarkCreated(bm)` 单点：webhook 派发 + 视频/图片形态物化 + 触发（收纳盒 → `enqueueInboxProcess`；普通目录占位标题 → `enqueueCrawlMeta`）。POST /bookmarks 与 MCP `bookmarks_add` 共用；`Pipeline.inboxProcessQueue` / `crawlQueue` 全局串行（D62 三件套）。**实现差异**：设计稿写「归位后补触发 crawlOne」，代码核实后确认收纳盒条目创建即登记持久候选、`processInbox` 的 `enqueueInboxScan` 已对规则/LLM/媒体三路统一补抓——无需额外后置触发，链路在候选扫描内闭合（规则命中条目同样覆盖）。
  - A3 `startInboxSweep(store, pipeline, registry?)` 常驻（启动 +5s 补扫、每小时，`INBOX_SWEEP_INTERVAL_MS = 3_600_000`），不再挂 `MF_MAINTENANCE_INTERVAL_HOURS`；startScheduler 回归纯维护调度。测试缝：`opts.autoCaptureTriggers`（makeEnv 缺省 false，存量用例保持手工驱动 `/inbox/process`；生产不传 = 开）。
- **B**：`#bookmarks?add=<url>&title=<t>` 落地单点（Library effect：预填 + 打开弹窗 + `history.replaceState` 消费清除；登录门控保留 hash）；AddBookmarkDialog 增 `initial`；设置新增「捕获通道」分区（bookmarklet 可拖拽/复制、系统分享说明、iOS 快捷指令配方、`isSecureContext` 检测 HTTP 部署限制）。
- **C**：`manifest.webmanifest`（share_target GET、192/512 PNG 图标）+ `sw.js`（network-only，`import.meta.env.PROD` 且非 mock 注册）+ `shareParamsToAdd` 归一落地（`main.tsx` 启动替换 hash）+ 服务端根路径托管（`static.ts` ROOT_FILES：manifest `application/manifest+json`、sw `text/javascript`；PNG 在既有 `/brand/*`）。
- **D**：MCP 六工具（`bookmarks_add/search/get` + materials 三工具）；`store.BookmarkListFilter` 增 `q`（标题/URL/描述元数据检索，与 `search()` 正文检索区分）；bookmarks_add 的 `inbox` 字段表达创建落点（自动归位可能在响应前完成，读当前目录会竞态）；私密永不返回、已转资料提示 materials_get、不写 explicit 学习信号；`serverInfo.name = my-favorites`。
- **E**：首页空库四步引导条（完成态派生自 stats.total / versions / navPublished，`mf-guide-dismissed-v1` 可关）；导航站已发布卡加「设为浏览器主页」指引（独立分割线元素）。
- **验证**：server 576 全绿（新增 `test/inbox/web-capture-d143.test.ts` 12 例；**回退验证确实红**：撤标题回填 → A1 红、撤创建触发 → A2/D 红、撤 MCP 私密过滤 → 边界红）；web 17（+4 `capture-landing.test.ts`）/ typecheck 5 端；**E2E `web-capture.spec.ts` 3 例全绿**（真服务端：粘贴→规则自动归位；?add 预填→确认→query 清除；MCP add→search + PWA 静态面）。构建 + 容器重启成对（healthz 200、无待迁移）。
- **已知边界**：外网抓取（标题回填成功路径）E2E 不覆盖（环境网络限制），由集成测试的抓取替身锁定；快照/登录墙正文仍扩展独占；RSS/日报、扩展瘦身/同步退役/Floccus、服务端 HTML 存档按 §6 另立项。?mock 不模拟创建触发（演示态需手动「AI 归位」）。
- **教训**：① 存量手工流程与新增自动触发天然冲突——测试缝（默认关）比改 20 个存量用例诚实；② 服务端根路径静态文件是白名单制的隐性边界（manifest/sw 404 才暴露），PWA 的「根」必须显式登记；③ 设计稿的「后置触发」在代码核实后应让位于既有候选扫描链路——「已存在收敛主人」的功能不重复造触发点（D102②）。
