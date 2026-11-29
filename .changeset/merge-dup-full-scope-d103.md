---
"@mf/server": patch
---

合并重复与重复页签同源（D103）：「合并全部」改用 `store.duplicateGroups()` 唯一判定实现（registrableDomain+title 分组、跳过私密、全库窗口）——此前 `planMergeDuplicates` 自抄一份分组且只扫最新 500 条，报告按 10000 条窗口报出 7 组、执行窗口内 0 组，点击后只弹「没有需要合并的重复书签」而列表无变化。
