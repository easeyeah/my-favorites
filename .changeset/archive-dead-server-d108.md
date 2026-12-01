---
"@mf/server": patch
"@mf/web": patch
---

失效页与一键归档服务端补全（D108 延伸）：已提交的 web 按钮（一键归档失效 / 一键清空归档）此前没有对应服务端端点或缺少闸门——补齐三件：`GET /maintenance/links/summary` 失效页实时摘要（数字与列表同口径同范围，检测报告只回答「上次何时检了多少」）、`POST /bookmarks/archive-dead` 一键归档（服务端按当下库里状态取数，支持目录范围，整体一个事务）、`POST /bookmarks/purge-archived` 补 `confirm: true` 请求体强确认门并写审计日志（此前一次被当作「端点存在性验证」的裸调用清空了 63 条归档）。「失效」页列表合并视图改由服务端 `status=invalid` 一条查询完成（确认失效在前、疑似在后、可翻页），行内失败原因改用检测写回的 `last_fail_reason` 实时值。
