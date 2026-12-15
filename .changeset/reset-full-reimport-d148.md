---
"@mf/server": patch
"@mf/extension": patch
"@mf/web": patch
---

一键全量重导（D148）：新端点 `POST /bookmarks/reset-library`——显式 `confirm:true` 才能触发（红线③），删除前服务端先落 `backups/pre-reset-*.json` 全量备份（失败即拒绝执行），全程 `runAsSyncDevice(发起设备)` 包裹，变更日志被发起设备 pull 排除——**库侧清空绝不镜像回用户浏览器**；清空书签/非系统目录/资料/转换候选/收纳盒状态/身份映射并取消该机残留镜像操作。设置页新增「♻️ 一键全量重导（清空后重建）」：自动导出 JSON 备份 → 清空 → 按导入范围三档从浏览器书签树完整重建，中断提示如实给出续做/回灌路径

> 修复：清空改为批量 DELETE + 每书签一次变更，不再逐条走带镜像的 deleteBookmark（真实库 244 设备 × 2078 书签的身份映射规模下曾占死事件循环）；新增性能回归锁

> 复发闸门：`/bookmarks/reset-library` 与 `/bookmarks/realign` 在调用设备 `sync_enabled=1` 时直接 409 拒绝（`sync_enabled`）；扩展侧两个按钮执行前自动下发 `sync-set false` 关闭双向同步再操作（杜绝 ingest/realign 与 sync-apply 双写路径并发建同名目录 → 顶级目录成对重复）。新增 409 回归锁

> 恢复工具：管理台「设置 → 数据」新增「从备份恢复（清空后重建）」——先清空当前库再把所选 JSON 备份原样灌回（用于纠正本次双写造成的重复目录 / 误操作）；破坏性、二次确认、需先关同步。?mock 同步加 reset-library 处理保持一致
