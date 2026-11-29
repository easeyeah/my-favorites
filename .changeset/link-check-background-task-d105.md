---
"@mf/server": minor
"@mf/web": minor
---

失效检测后台任务化（D105）：检测不再随 SSE 连接断开而中止——服务端后台任务运行，切换页签/关闭管理台/进程重启都不中断（重启按待检判据自动续跑）；范围跟随左侧选中目录（「检测『目录名』」= 目录子树，「检测全部书签」= 全库），废除 web 端 limit=20 与服务端 50 封顶；新增 `GET /maintenance/links/status` 进度快照与 `POST /maintenance/links/stop` 软停止（部分进度保留），旧 `/maintenance/links/run/stream` SSE 端点移除（`POST /maintenance/links/run` 响应改为 202 + 任务快照）；隐私域书签不再重复出现在每轮报告，改计 skipped 并落可解释理由（`last_fail_reason`）。
