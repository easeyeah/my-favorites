---
"@mf/shared": patch
"@mf/server": patch
"@mf/extension": patch
---

HTML 导入剥虚拟根（D116）：Netscape 文件通道的目录归一（剥掉开头连续的「收藏夹栏/书签栏/Bookmarks Bar」等容器名再按 schema 上限截断）从扩展收口到 `@mf/shared normalizeFolderPath`，服务端 `/bookmarks/ingest/html` 应用同一实现——两条导入通道结果一致，不再凭空建出「收藏夹栏」壳目录（第 2 层及以后的同名目录保留）。实测 Edge 全量导出 2130 条：导入 2125（5 条文件内重复跳过）、37 个内容目录全部落顶级、零壳目录。
