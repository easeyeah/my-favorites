---
"@mf/server": patch
"@mf/web": patch
"@mf/ai": patch
---

性能批（D135）：管理台主列表 SQL 分页 + 同口径 COUNT（不再每页全表取回），私密过滤进 WHERE（页条数不再缩水），排序键与事件聚合索引（迁移 v29）；learning 预测/候选发现批量取向量（N+1 消除）+ 路由面测试补齐 + accepted 候选不再重复提案；语义搜索 BYOK 分配即生效（无需重启）、回退全文如实报 fulltext、扫描触顶带 truncated；密钥派生缓存；主列表加载失败错误态 + 重试（不再渲染成空库）；事件统计一次 GROUP BY。