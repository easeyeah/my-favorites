---
"@mf/shared": patch
"@mf/server": patch
"@mf/extension": patch
"@mf/web": patch
---

导入范围选择（D145）：引导页与安装引导新增「完整书签树 / 仅收藏夹栏 / 仅其他书签」范围段——① shared `classifyBookmarkRoot`（Chromium 标准根 id 1/2/3 优先，中英文容器名兜底）+ `filterItemsByRootScope` 单点口径；② 扩展树通道 `flattenBookmarkTree(root, scope)` 按第一层容器过滤，Netscape 通道在剥虚拟根之前按容器段过滤（顺序敏感，剥完分不清来源树）；③ 服务端 `POST /bookmarks/ingest/html?scope=` 与管理台导入弹窗同步支持。用户不再需要「先导出 HTML 手动裁一刀再导入」这种反人类流程来只取收藏夹栏
