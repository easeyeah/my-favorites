---
"@mf/server": minor
"@mf/web": minor
---

资料内容判定重写（D100）：判定 prompt 重写为两段结构化判定（形态识别 → 按形态判据），输出判定理由码并随正文指纹落库（迁移 v21 content_cache.page_kind_reason，「为什么没转」可查），三处相似判定实现收口到 material-judge 单一内核；新增显式「转资料」（POST /materials/convert + 行右键/详情入口）：跳过判定直接入库、标 user_forced、可从资料页移出撤销，正文不足/隐私/已移出等失败如实提示；自动管线语义不变。
