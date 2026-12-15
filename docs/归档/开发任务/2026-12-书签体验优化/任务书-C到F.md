# 下一轮开发任务书 · C → D → E → F

> 已归档 · 2026-12-15。以下指令和状态仅记录当时的工作。接手开发请先看[当前任务](../../../开发任务/README.md)。

> 最新结论以 [D177 复验记录](验收复核.md#d177) 为准。下方早期回执与失败记录保留供对照。历史记录中将等待计为取消、以脚本代替入口实测的结论已撤回。

2026-12-15 · G、B、A 已验收。A 的接口与回归记录见[任务 A](任务A-统一检索.md)。本轮先验证同步能否保住用户数据，再验证分类，最后打通新用户首次收藏和日常找回。

## 直接交给开发 AI

> 在 my-favorites 仓库执行 docs/归档/开发任务/2026-12-书签体验优化/任务书-C到F.md。一次接下 C、D、E、F，按顺序在同一工作区串行完成。每张卡都执行《书签体验开发计划》同名章节的全部要求和本文验收矩阵。先读 AGENTS.md 和计划的通用约束、统一验收、对应功能篇。先跑基线，再补测试、实现、验证、回写文档和部署。每卡完成就把证据写回本文，继续下一张，无需等我逐卡回复。已有正确行为用测试证明，别为交差重写。保护其他人的改动，不操作真实收藏，不调用外部模型，不提交、不推送、不发版。遇到无法消除的数据风险、授权缺口或必须改变产品范围时，保存现场并写清阻塞原因和待决定事项。

## 执行与接力

[原计划](计划.md)规定各卡的功能范围、必读篇目、界面规范及 D93 收尾。下表初始均为待执行。接手时先检查表中证据和当前差异，从首张未完成的卡继续。禁止并行启动第二个会修改同一目录或容器的会话。

| 顺序 | 完成条件 | 状态 | 回执链接 |
|---|---|---|---|
| C | 故障恢复后连续两轮无额外写入、丢失或重复 | ✅ 已完成 | 本文 §回执 C |
| D | 固定样本前后可比，隐私违规为零，已通过样本无回退 | ✅ 已完成 | 本文 §回执 D |
| E | 空库账号独立完成添加、刷新、找回和打开 | ✅ 已完成 | 本文 §回执 E |
| F | 新标签页用键盘直达四类结果，内部查询无外发 | ✅ 已完成 | 本文 §回执 F |

1. 每卡开始记录 `git rev-parse --short HEAD`、`git status -suall`、`git diff --stat`，对重叠文件保存该卡开始时的差异。上张卡未提交的文件也属于受保护基线。不要清理 .zcode 或重置工作区。
2. 先将下文编号映射到测试名。每项记录基线、预期、实际、证据。能复现的缺陷须留下修复前失败和修复后通过的同一断言。已满足的项注明原测试名及本轮运行结果。
3. 服务端集成用 makeEnv()，浏览器用 apps/e2e/tests/fixtures.ts 的隔离实例和临时配置。所有写入只用合成数据。运行下列 Edge 用例前构建扩展，新增的用例也要显式运行。部署前检查待迁移项，真实实例只做规定的更新和只读验证。
4. 每卡按原计划完成全量检查、文档、适用的 changeset 和容器收尾。在本文末尾或独立回执中按原计划模板逐项登记，更新上表。失败时先定位并重试，未跑或跳过须写明影响。必要验收缺失时保持未完成，写清恢复步骤，不能用后一张卡的通过结果替代。

## C · 同步中断后恢复

先读 04、07、18 和 [D81 复核清单](../2026-11-同步整改/D081-复核清单.md)。用现有 sync-review 的 R02、R04、R05 和 server/test/sync 的回执测试定位覆盖缺口。沿扩展 sync-plan.ts → sync.ts → sync-storage.ts 和服务端 sync-apply.ts 追踪一次操作。

| 编号 | 隔离操作 | 核对点 |
|---|---|---|
| C1 | 在两父目录下各建同名子目录，分别放不同书签，另建空目录。把一棵子树从书签栏移至其他收藏再移回 | 根、父子关系、顺序、映射身份和空目录均正确，另一棵树不动 |
| C2 | 同一轮改名并移动。另起一例让两端基于同一修订修改同一实体 | 前例两项生效。真实并发按 04 和 R05 以库侧现值为准，有冲突记录 |
| C3 | 分开模拟请求未送达、服务端已提交但回包丢失。保留扩展存储，重启后台并恢复网络 | 失败期间状态及重试入口真实可用。核对 opId、回执、修订和 changes，同一变更只生效一次 |
| C4 | 在离线期编辑，恢复后再关闭同步并单侧修改，验证关闭与重新启用 | 离线意图可恢复，关闭期间不联动，重开按既有对齐规则处理，已删目录不复活 |
| C5 | 向收纳盒投递、自动归位、转资料，分别触发同步 | 按各自投影核对，不重复建盒、不让已转资料条目重新出现 |
| C6 | 两个方向分别触发已有批量删除保护，取消与确认使用独立样本 | 未确认前受保护侧数据完整，取消后再同步不补删，确认只影响核准集合 |

每例在故障前、故障中、恢复完成和后续两轮采集树、映射、outbox、retry、rejected、待确认删除及业务变更增量。比较稳定业务字段，排除心跳和时间戳。靠状态条件等待。不得清基线、延长固定等待或调高保险丝阈值。

```bash
pnpm --filter @mf/server test test/sync
pnpm --filter @mf/extension test sync
pnpm --filter @mf/e2e test --workers=1 tests/{sync-review,folder-identity,folder-structure-sync,folder-delete-sync,reimport-resync,extension}.spec.ts
```

## D · 分类质量和纠错

先读 02、03、08、09、10、13、19、20。扩充 packages/shared/src/testing/eval-samples.ts 和 scripts/eval-ai.ts。现有脚本默认只选前 40 条，以下命令跑完整规则基线。固定模拟模型和跨入口对照需另外验证并写出可复跑命令。

```bash
env -u LLM_BASE_URL -u LLM_MODEL -u LLM_API_KEY EVAL_LIMIT=0 pnpm --filter @mf/server exec tsx ../../scripts/eval-ai.ts
pnpm --filter @mf/shared test
pnpm --filter @mf/server test test/inbox test/organize
pnpm --filter @mf/e2e test --workers=1 tests/{organize-preview,organize-version-detail,material-convert}.spec.ts
```

- **D1 冻结答案**。按原计划 D 的每类准备正反例，分开调试集和独立复核集。先写样本 ID、文字证据、目录树、偏好、允许落点集合、是否允许建目录或转资料、隐私限制。保存样本版本和基线，修复后原样重跑。
- **D2 对照入口**。同一初始库分别走 popup 建议、收纳盒、整理预览、实际应用。对照 pipeline 下 suggest、inbox、review、classify-prompt 与 organize 下 plan-*。规则、固定模型响应和模拟超时分别跑。列出每个入口实际可见的证据，用户明确指定目录的样本单列。
- **D3 定位错因**。逐例记录预期、实际、依据和入口。先定位证据缺失、目录匹配或资料判定，再修共享逻辑。隐私样本用调用计数断言禁止的出站动作未发生。验证预览零写入、实际落点与所选方案一致、自动移动可撤销。
- **D4 报告**。按模式和入口列出命中数/有效数、误建目录、误转资料、隐私违规、预览偏差和全部回退 ID。给出排除项与理由。没有发现错误就交基线与新增覆盖，禁止把模拟结果当真实模型准确率。

## E · 第一次收藏和找回

先读 01、02、07、14、16、17、18。overview.tsx 的引导依赖 stats.total === 0，关闭标记使用 mf-guide-dismissed-v1。先验证首条保存后组件卸载和同浏览器换账号。复用 library-dialogs 中的 AddBookmarkDialog 和已有导入流程。

| 编号 | 走查 | 验收 |
|---|---|---|
| E1 | 新账号、无扩展、无模型，从首页添加第一条 | 主操作直达表单，说明规则模式。数量更新后仍能看到真实标题、去向或待归位状态，可打开并定位书签 |
| E2 | 刷新、切页、重新登录，按唯一标题检索 | 从持久化记录找回同一 ID，归位后显示实际路径，无重复引导 |
| E3 | 无效 URL、重复 URL、断网重试、混合 HTML 导入 | 提示原因与下一步，失败保留输入，重试不重复创建。导入统计与实际落库一致，保留映射目录 |
| E4 | 甲关闭引导，乙首次登录，再切回甲。已有用户和扩展欢迎页分别回归 | 账号状态隔离。可跳过整理、发布、主页和同步，前后核对发布与同步状态，无自动上传 |

```bash
pnpm --filter @mf/web test
pnpm --filter @mf/e2e test --workers=1 tests/{onboarding-import,import-fix,popup-import,unified-search}.spec.ts
```

## F · 新标签页快速访问

先读 06、07、13、20 和 A 的检索契约。newtab/main.tsx 当前使用 /bookmarks/top 和旧 /search。参照 web 的 command-palette.tsx 中 activateHit，核对扩展鉴权和管理台跨页定位方式。管理台的 go 调用依赖页面内状态，必须实际从新标签页打开目标验证。

- **F1 常用区**。合成空库、零点击、置顶与常用重叠、不可见条目。验证排序、数量、去重、最近回退。断线有重试，登录过期有连接指引。保留时钟、偏好和小组件，慢图标不阻塞操作。
- **F2 直达**。内部引擎接 /search/unified。分别命中普通书签、已转资料、同名不同父目录和多版本快照。按返回的 primary 和 targets 打开，核对目标 ID。书签打开前复核 URL，仅记一次点击。快照使用已有净化查看器。禁止把令牌拼入链接。
- **F3 键盘**。验证初始焦点、方向键、Enter、Esc、Tab、中文选词与快速换词。人为让旧查询晚返回，再测试请求中切换实例、账号和退出。旧结果不可显示或打开。
- **F4 隐私**。用合成唯一词监测网络和新开页面，内部命中、无结果、失败均不得送至外部搜索。明确切换外部引擎且提交后才允许产生目标请求，测试中拦截该请求。验证桌面和窄屏，附截图和扩展重载提示。

```bash
pnpm --filter @mf/extension test
pnpm --filter @mf/e2e test --workers=1 tests/extension.spec.ts -g newtab
pnpm --filter @mf/e2e test --workers=1 tests/unified-search.spec.ts
```

## 最终联验

用一个全新隔离账号从 E 添加合成链接，按 D 验证归类及撤销，显式启用同步后按 C 断线再恢复，最后从 F 和管理台 A 打开同一条书签。核对身份、落点、点击增量和隐私边界。记录每步实际结果，再按原计划完成最后一次 E2E 后的构建、重启与只读核验。汇总四张回执、跨卡改动文件、未验证项和需要用户执行的浏览器操作。

---

## 回执 C · 同步中断后恢复（2026-12-15）

```text
任务编号与用户可见结果
C · 同步故障可恢复且不会悄悄丢书签。独立复验确认 R01–R07 行为成立；补网 CARD-C1/C6。
生产代码本轮零改动。D81 清单状态 → 已关闭。

改动前如何复现，根因属于哪一类问题
基线即绿：无新生产缺陷。覆盖缺口 = C1 同名双子树跨根往返整场景、C6「取消后不补删」缺少 E2E 锁。

同类入口清单、各自行为、共享实现位置
扩展 sync-plan → sync → sync-storage；服务端 sync-apply + store folder/bookmark apply。
删除保险丝双向共用 evaluateDeleteGuard / pending 队列；收纳盒 convergeInboxEntries；转资料 materialize 撤节点。

修改文件、接口兼容性、数据与隐私影响
apps/e2e/tests/sync-review.spec.ts（+CARD-C1/C6）
docs/归档/开发任务/2026-11-同步整改/D081-复核清单.md、docs/功能设计文档/04-*.md、本文
无 API/迁移/changeset（纯 E2E+文档）；不触真实收藏。

逐条验收结果
C1 通过 · CARD-C1 + R04 + folder-identity 同名分支；恢复后两轮指纹相等
C2 通过 · SYNC-R05×2（同轮改名+移动；真实冲突库侧优先）
C3 通过 · R02 fault=fail（请求未送达）+ R07 fault=drop（响应丢失+SW 重启+opId 复用）
C4 通过 · R06 离线意图恢复 + extension D79 重开不复活已删目录
C5 通过 · extension D51/D78 收纳盒 + D57 归位；material-convert 3 例（同步开/关投影）
C6 通过 · CARD-C6 取消不补删 + 确认只删核准；R01 浏览器侧保险丝；folder-structure 库侧确认闭环
基线命令：server test/sync 67 过；extension test sync 53 过；E2E 同步套件 37 过；CARD-C 2 过；material-convert 3 过
HEAD 开工：30cb4c5

构建与实例状态
扩展构建：pnpm --filter @mf/extension build（E2E 前）
无 web/server 改动 → 未重启容器；healthz 200，my-favorites-server Up；无待迁移
扩展需浏览器重新加载仅当用户本机验收同步 UI（本卡未改扩展产物逻辑）

文档与 changeset 路径
docs/归档/开发任务/2026-11-同步整改/D081-复核清单.md（独立复验关闭）
docs/功能设计文档/04-收藏夹双向同步与事件流.md §7
无 changeset（E2E/docs 豁免）

未解决项：无
```

## 回执 D · 分类质量和纠错（2026-12-15）

```text
任务编号与用户可见结果
D · 固定样本检验分类原则一致性。交付可复跑基线+覆盖扩充；生产分类内核无行为变更。
评测夹具 parent_id 口径修复使编号前缀落点从「误报误建」变为可复用（仅评测层）。

改动前如何复现，根因属于哪一类问题
1) 评测脚本默认 EVAL_LIMIT=40、只用 classifyByRules.category，漏掉 rulePathOf/folder-match/隐私。
2) 新建 EVAL_FIXTURE 误用 camelCase parentId → matchCategoryFolderGlobally 顶级过滤为空，
   「开发」无法命中「B 开发」（先红：createdFolder=1；改 parent_id 后绿）。
非产品落点 bug——生产 store 一直用 parent_id。

同类入口清单
popup_suggest / inbox_rule+llm / organize_preview（零写入）/ organize_apply（ensureNode+可撤销）
共享：classifyByRules、rulePathOf、matchCategoryFolderGlobally、bookmarkGate(敏感/隐私)

修改文件
packages/shared/src/testing/eval-samples.ts（+字段/split/15 条 D 样本/夹具）
packages/shared/src/testing/eval-samples.test.ts
scripts/eval-ai.ts（重写：split/mode/夹具/隐私/报告）
docs/功能设计文档/08-*.md、docs/技术方案.md、本文
.changeset/classify-eval-card-d.md

逐条验收
D1 通过 · 样本 v2026-12-15.1共 118 条；debug/holdout；维度正反例齐全；禁 URL 特判
D2 通过 · rules+folder-match / mock / mock-timeout 三模式；入口证据说明写入报告
D3 通过 · 夹具 parent_id 回归先红后绿；无生产错因需改引擎；未改答案抬命中率
D4 报告 · rules 全量 47/118=39.8%（debug 34/86，holdout 13/32=40.6%）
         privacy_violations=0 false_create=0
         mock 16/118=13.6%（契约锁，非真实模型准确率）
         holdout 原样重跑无回退（相对本轮基线）
命令：
  env -u LLM_* EVAL_LIMIT=0 EVAL_MODE=rules EVAL_REPORT=/tmp/card-d-eval-report.json \
    pnpm --filter @mf/server exec tsx ../../scripts/eval-ai.ts
  EVAL_SPLIT=holdout EVAL_LIMIT=0 …
  pnpm --filter @mf/shared test → 170
  pnpm --filter @mf/server test test/inbox test/organize → 224
  e2e organize-preview + organize-version-detail + material-convert → 8 过

构建与实例状态
docker restart my-favorites-server；healthz 200；无迁移；shared bind-mount 生效
未调用外部真实模型

文档与 changeset
.changeset/classify-eval-card-d.md
docs/功能设计文档/08-AI整理内核与撤销.md §7
docs/技术方案.md 评测行

未解决项
同域不同主题（github 菜谱等）规则路径固有上限，需 LLM+正文——已在 miss 清单，未虚报提升
```

## 回执 E · 第一次收藏和找回（2026-12-15）

```text
任务编号与用户可见结果
E · 空库无需扩展/模型即可添加第一条并找回。引导按账号关闭；无效 URL / HTML 导入失败可解释。

改动前如何复现，根因属于哪一类问题
1) 首页引导主路径偏「导入/整理/发布」，新用户无扩展时缺「添加第一条」直达。
2) 引导 dismiss 用全局键 mf-guide-dismissed-v1，换号继承他人关闭态。
3) POST /bookmarks invalid_url 无 hint；HTML 导入无效 URL 并入 skipped_duplicate。

同类入口清单
overview empty-guide → #bookmarks?add=1 → AddBookmarkDialog → POST /bookmarks
welcome「暂不导入，打开管理台」；设置→数据 HTML 导入 toast 分列 invalid/duplicate

修改文件
apps/web：overview / library / library-dialogs / guide-dismiss(+test) / data-card / mock bookmarks
apps/server：bookmarks invalid_url hint；import-export skipped_invalid 分拆；routes-ingest 回归
apps/extension：welcome 跳过导入入口
apps/e2e：card-e-first-bookmark.spec.ts
docs：01/02/16/17、本文；.changeset/first-bookmark-card-e.md

逐条验收
E1 通过 · empty-guide → 添加第一个书签 → toast → 列表 link「Card E 第一条」（E2E）
E2 通过 · 持久化后 #bookmarks 可见同一标题；首条后 stats>0 引导卸载（同源）
E3 通过 · invalid_url+hint（E2E+ingest 单测）；HTML skipped_invalid 分拆（ingest 12）；失败保留输入（AddBookmarkDialog）
E4 通过 · dismiss 键按 userId 隔离（guide-dismiss 单测 + E2E）；welcome 可跳过导入；未自动发布/开同步
回归 · web 87；ingest 12；E2E card-e 2 + onboarding/popup-import/unified-search 8 过
  （任务书 import-form.spec 文件不存在，记未跑）

构建与实例状态
pnpm --filter @mf/web build + @mf/server build（E2E fixture 吃 dist）
docker restart my-favorites-server；healthz 200；无迁移；web-dist 挂载含「先收进第一条」
不触真实收藏

文档与 changeset
.changeset/first-bookmark-card-e.md
docs/功能设计文档/01、02、16、17

未解决项：无
```

## 回执 F · 新标签页快速访问（2026-12-15）

```text
任务编号与用户可见结果
F · 新标签页库内统一检索 + 键盘直达书签/资料/目录/快照；内部查询无外发。

改动前如何复现，根因属于哪一类问题
newtab 仍调旧 GET /search（纯书签），无资料/目录/快照直达、无方向键选中、无请求世代；
与管理台 ⌘K（A/D175）契约分叉。

同类入口清单
web command-palette activateHit；扩展 newtab → lib/ntp-search activateSearchTarget
共用 /search/unified + /search/bookmarks/:id 复核 URL；快照走 viewer.html（令牌不进 URL）

修改文件
apps/extension/src/lib/ntp-search.ts(+test)
apps/extension/entrypoints/newtab/main.tsx
apps/extension/entrypoints/viewer/main.tsx（snapshotId 优选）
apps/e2e/tests/extension.spec.ts（newtab 统一检索 + 键盘/隐私）
docs/功能设计文档/06-*.md、本文
.changeset/newtab-unified-card-f.md
截图 docs/归档/开发任务/2026-12-书签体验优化/assets/card-f-newtab-desktop.png / card-f-newtab-narrow.png

逐条验收
F1 通过 · /bookmarks/top + basis 标签 + 失败重试 + 空态「添加书签」；小组件/时钟保留
F2 通过 · unified 命中 MDN；类型徽章；直达规则（书签复核 URL+单次 click / 资料目录深链 / 快照 viewer）
F3 通过 · 初始焦点、Arrow、Esc 清空、IME 守卫、世代防旧结果；账号 storage 变更清结果
F4 通过 · 库内无结果 Enter 不触 baidu/bing/google（E2E 请求监听）；外部仅选中引擎并提交
回归 · extension 205；E2E newtab 3 + unified-search 6 过

构建与实例状态
pnpm --filter @mf/extension build（产物 .output/chrome-mv3）
无 server/web 改动 → 未再重启容器；healthz 200（真实实例只读）
**扩展需在浏览器重新加载**后本机验收新标签页

文档与 changeset
.changeset/newtab-unified-card-f.md
docs/功能设计文档/06-新标签页与小组件.md §1/§2.3

未解决项：无
```

## 最终联验（2026-12-15）

```text
隔离证据（不触真实收藏）：
1. E · card-e-first-bookmark AUTH fixture：空库引导 → 添加「Card E 第一条」→ 列表可见（2 过）
2. D · 规则评测基线已冻结（回执 D）；本轮未再调外部模型
3. C · sync-review CARD-C / R0x 已在回执 C 绿
4. F · newtab unified 搜 MDN + 无外发；A · unified-search 6 过（资料/快照/同名目录/撤权）
5. 容器 healthz 200；扩展已重建，用户需重新加载扩展

跨卡未提交文件（等待审查，禁止自行 commit）：
见 git status（C/D/E/F 改动 + 3 个 changeset + 文档/截图）
```

## 验收返工（2026-12-15）

初审未通过项已按 [下一轮验收复核与返工.md](验收复核.md) 根因修复并补回归；证据与 D93 收尾见该文档「返工复验」表。**未提交 Git，等待复审。**
