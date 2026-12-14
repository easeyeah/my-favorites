---
"@mf/server": minor
"@mf/web": minor
---

导航站公开范围反转（D170）：公开范围默认「全部目录」——只挑「不公开的目录」（含子树，之后新建的目录自动公开），可切「指定目录」只发所选目录；私密 / 归档 / 已转资料 / 收纳盒在两种模式下永不公开，「私人收藏」在全部目录模式固定不公开。服务端范围求值收口为单一实现（公开站数据 / 点击与搜索校验 / 发布前预览同一口径），新增 `POST /nav/scope/preview` 现算「将公开 N 项」与命中敏感词表的条数；`POST /nav/publish` 接受 `scopeMode` 与 `excludeFolderIds`（缺省行为不变）。管理台用两态切换 + 可搜索的「选择目录」弹窗取代全量目录胶囊，并在发布按钮上方给出服务端现算的公开条数。

BREAKING CHANGE: 数据库迁移 v35（`nav_site` 新增 `scope_mode` 列，列默认 `custom` 保持存量站点原语义；新增 `nav_site_excluded_folder` 表），只前进不回滚。
