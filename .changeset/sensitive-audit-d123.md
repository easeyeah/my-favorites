---
"@mf/shared": minor
"@mf/server": minor
"@mf/web": minor
---

敏感内容防漏判与词表治理（D123）：词表从代码常量升级为「内置段 + 用户词表」两层（新增 `sensitive_word` 表与 `GET/POST/DELETE /sensitive/words`），并把「私密 → 敏感词表 → 隐私域」的出网判定收口到 `bookmarkGate` 单一实现（整理会话、整理任务建任务、提交前重查三处共用）；新增 `GET /sensitive/audit` 隐私体检（纯本地判定、零网络零模型，按 hit/high/medium/low 分档）、`POST /sensitive/audit/mark` 一键标私密（复用旁路内核，单事务 + 版本可撤销）、`POST /sensitive/audit/ignore` 忽略；整理任务的主题与内容判定两阶段补齐二分隔离与拒收负缓存（`llm_reject_cache` 90 天保留，`MAX_ISOLATE_CALLS = 12` 只计定位调用），同一条内容不再重复付费。

管理台设置新增「敏感内容」分区（扫描 / 分档候选表 / 勾选 / 标私密 / 加词 / 忽略 / 词表增删）；迁移 v26（`sensitive_word` / `llm_reject_cache` / `sensitive_ignore`）。
