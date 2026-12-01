---
"@mf/server": patch
"@mf/web": patch
---

「重复」页签改为实时视图，「合并全部」合了页签也不动的问题修复（D109）：页签此前读落库的 duplicate_scan 报告快照，而没有任何入口重新生成它——快照停在生成那一刻（真实实例 12 天未更新），合并后页签纹丝不动、新收进的重复永远不出现，全新实例则永远转圈。现在重复判定与「保留最早收藏一条」的规则收口为服务端单一实现，新增 `GET /maintenance/duplicates` 每次请求现算，页签列什么、合并全部就合什么；合并后页签即空并有可见反馈，「没有需要合并」时给出明确提示，加载失败给出原因与重试。

接口变更：`POST /maintenance/duplicates/run` 已下线（404），调度器不再产出 duplicate_scan 报告；`GET /maintenance/report/latest?type=duplicate_scan` 对存量快照返回 410 `report_type_retired` 并提示改用 `GET /maintenance/duplicates`。
