---
"@mf/shared": minor
"@mf/server": minor
"@mf/web": minor
---

敏感内容语义第二道闸（D124）：在词法词表之外补一层只看向量的判定——敏感原型（词表命中条目的向量质心）与普通原型（未命中条目质心）比 `margin = sim(敏感) − sim(普通)`，`margin ≥ 0.05` 且 `sim(敏感) ≥ 0.5` 判命中（阈值沿用 D97 真实库验证）。判定数学抽到 `packages/shared/src/sensitive-semantic.ts`（纯函数、零 IO），服务端 `services/sensitive/sensitive-semantic.ts` 抽样 `bookmark_embedding` 已有向量构建双质心并按「用户 + db」缓存 60s。

消费面两处：`bookmarkGate(store, { semantic })` 新增原因码 `semantic`（语义与词表命中同处置：不进 LLM 批次、保持原位、计保护数；只读已有向量，整理链路零新增模型调用；提交前重查刻意不带语义，避免任务中途补向量被误判为内容变化），以及 `GET /sensitive/audit?semantic=1` 体检叠加（词表已命中不重复判定，命中抬到 high 并带「语义相似 / 余量」信号，响应如实报 `layer.reason = ready | no_vectors | insufficient_seeds`）。管理台敏感内容分区新增「语义闸」勾选与三态状态条。无数据库迁移（复用 `bookmark_embedding`）；未配置本地 embedding 服务时整层静默跳过，行为与 D123 完全一致。
