# 管理台 Shadcn 界面美化

## 范围

基于 Shadcn/ui 官方 Card、Empty、Badge、Separator 组合方式，对 `apps/web` 管理台做一次完整视觉收口。保留既定的顶部轻导航、`max-w-[920px]` 窄栏、靛蓝主色和自然滚动布局，补充品牌识别、信息分组、图标层级、状态标签与列表内容表面。

## 验收条件

- 首页有清晰的品牌识别区、状态统计、自动化状态标签和内容分组。
- 书签库、资料库和设置页使用统一的内容表面，数据行与原有交互保持可用。
- 空状态使用 Shadcn Empty 组合，不再使用页面级裸占位结构。
- 视觉改动不新增业务接口、不改变数据契约、不引入外部图片服务。
- Web 类型检查、构建和现有测试通过，真实开发实例完成 Web 产物更新。

## 实施记录

- 读取仓库 UI 规范与 D114 管理台框架文档。
- 查阅 Shadcn/ui 官方 Card、Badge、Empty、Separator 文档与组件实践。
- 新增 `Card`、`Empty`、`Separator` 基础组件并修正项目别名导入。
- 更新顶部壳、首页、书签库、资料库、设置页的视觉层次与图标表达。

## 验证与交付

- `pnpm --filter @mf/web typecheck` 通过。
- `pnpm --filter @mf/web build` 通过。
- `pnpm --filter @mf/web test` 通过。
- `node scripts/check-public-boundary.mjs` 通过。
- 已执行 `docker compose -f docker/docker-compose.dev.yml up -d --build server`，开发容器已更新。
- 容器内 `/healthz` 返回 `ok: true`，静态首页下发的脚本与 `apps/web/dist` 均为 `index-qyOSgXSk.js`。
- 本次没有数据库迁移，启动日志没有 `migrated`、`error` 或 `unhandled`。
- 用户刷新管理台并打开 `?mock` 即可验收视觉效果。

## 返工与复验

若截图验收发现卡片密度、移动端折行或列表可读性问题，继续在共享组件和页面表面收口，不新增另一套 UI 体系。
