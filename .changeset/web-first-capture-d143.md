---
"@mf/server": patch
"@mf/web": patch
---

Web 优先形态（D143）：不装浏览器扩展也能完整使用书签 + 资料 + 导航站。① 收藏即自动补全：crawlOne 标题回填写收口单点（只动占位标题，用户手改永不覆盖，隐私/敏感汇聚点自动继承）+ 创建后置动作收口 `pipeline.onBookmarkCreated`（webhook/媒体物化/无扩展创建触发，POST /bookmarks 与 MCP 共用）；② 收纳盒清扫常驻（`startInboxSweep`，不挂 MF_MAINTENANCE_INTERVAL_HOURS，启动补扫 + 每小时）；③ MCP 从资料只读升级为书签读写：新增 bookmarks_add / bookmarks_search / bookmarks_get（私密永不返回、已转资料提示 materials_get、AI 收藏不写学习信号）；④ Web 捕获通道：`#bookmarks?add=` 落地单点（bookmarklet 与 PWA Web Share Target 共用）、设置「捕获通道」分区（含 iOS 快捷指令配方与 HTTP 部署限制如实标注）；⑤ PWA：manifest + 最小 network-only SW + 192/512 图标 + 根路径静态托管；⑥ 空库首启引导条与导航站「设为浏览器主页」指引。