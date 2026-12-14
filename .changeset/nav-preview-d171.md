---
"@mf/server": minor
"@mf/web": minor
---

导航站发布前预览（D171）：设置表单「预览」按钮按当前表单值（范围 / 标题 / 模板 / 外观，含未保存改动）请求 `POST /nav/preview`，服务端用与公开页同一份渲染器（`navDataInScope` + `renderNavHtml`）直出完整 HTML，新标签页打开——「预览 = 发布后的样子」由构造保证；不落库、不改发布状态，无站点 / 未发布也可预览，预览标签里点击上报不可达（预览不记点击）。零调用方的 `GET /nav/data` 死端点下线（410 指向新端点）；演示桩与真实端同口径（`navScopeItems` 收口，简版公开页以「演示预览」标注）。

BREAKING CHANGE: `GET /api/v1/nav/data` 下线（D114 盘点为零调用方，无已知调用方受影响），返回 410 并指向 `POST /nav/preview`。
