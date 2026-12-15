---
"@mf/shared": patch
"@mf/server": patch
"@mf/web": patch
"@mf/extension": patch
---

分类池膨胀治理（D156）：AI 拟新建目录前按名称归一（剥编号前缀+空白+大小写）查同义、命中即复用（收纳盒汇聚点 + 整理规划，fresh 模式不装；真实库回测证伪语义阈值，自动判据只认确定性名称相等）；用户直建目录由涓流 patrol 事后检出（≥3 条书签、30min 每轮 ≤10 目录、零出站），合并建议面板默认低频→高频可切换，显式合并单事务写整理版本可撤销、忽略永不复活；suggest 同置信按使用频次（点击半衰 30 天 + 整理信号）次级排序，popup 新建建议附「已有相似分类」软提示；迁移 v31/v32（folders.synonym_checked_* + folder_merge_suggestion）
