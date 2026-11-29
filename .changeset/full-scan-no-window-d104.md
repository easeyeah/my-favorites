---
"@mf/server": patch
---

扫描窗口常数全部废除（D104）：重复报告/合并全部/整理整个库/目录级整理一律全库扫描——`duplicateGroups()` 直查 SQL 无 LIMIT（曾 10000）、`listBookmarks` 支持 `limit:"all"`、`MAX_SCOPE(500)` 截断删除；LLM 分类改按 40 条/批串行分批（单批失败只损失该批并如实计入），D43 隔离预算只计二分定位调用。
