---
'@mf/server': minor
'@mf/web': minor
---

整理结果透明化（书签体验开发计划 · 任务 B / D173）及独立审查返工：首页与版本历史可核对「哪些书签、从哪到哪、为什么、如何撤销」，且私密边界与撤销范围一致。

- @mf/server：`saveVersion` 写入期幂等快照 display；`GET /organize/versions/:id` 分页详情；列表附 `headline` / `sample` / `visibleActionCount` / `canRevert`；投影收口 `version-view`。返工：隐藏动作存在时 403 `private_scope_required`（零副作用）；删除/未知权限保守隐藏且不以快照为唯一依据；默认响应不泄露原始动作总数；`getBookmarksByIds` 批量预载消除 N+1；`restoreBookmark`/`取消私密` 展示方向正确。
- @mf/web：共用 `OrganizeVersionDetailDialog`；关私密当帧清空敏感摘要/详情；撤销按钮跟服务端 `canRevert`；首页与版本历史同口径；mock 对齐。
- 回归：`version-privacy-d173`、`version-detail`、组件立即清空测、`organize-version-detail` E2E（隔离实例）。
