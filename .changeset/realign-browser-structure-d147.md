---
"@mf/server": patch
"@mf/extension": patch
---

以浏览器为准重建管理台目录结构（D147）：新端点 `POST /bookmarks/realign`——按 canonical URL 把库内既有书签整体移回浏览器收藏夹的目录层级（ensurePath 建目录），私密/已转资料/已归档不移动、库外 URL 不创建、绝不删书签；移动后「本次被移空的旧目录及其祖先」deepest-first 清理。全程一个事务 + 一条 organize_version（createFolder/move/pruneFolder 三类动作，rollback 逆序 = 复活被清目录→移回→删新建目录，整次可一键撤销；rollback 新增 pruneFolder 逆放分支 + store.recreateFolder 原 id 复活原语）。扩展设置同步卡新增「🧭 以浏览器为准重建结构」按钮（复用导入范围三档 + 二次确认弹窗 + 结果如实汇报）
