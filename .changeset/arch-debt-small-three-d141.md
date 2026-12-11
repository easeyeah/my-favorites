---
"@mf/server": patch
"@mf/extension": patch
---

架构债⑤（D141）：organize-task 服务层手写事务/内联 SQL 收口 store（通用 inSavepoint/inTransaction + 守卫/版本 SQL 方法，commitBatch 早退路径经 BatchAbort 信号保留）；删除保险丝阈值命名导出单点（DELETE_GUARD_*）；撤同步死面 syncPull() 与 legacy /sync/push 端点（端侧统一 /sync/apply）。
