# D251 · MCP 转资料与资料导出

MCP 补上显式转资料和资料 Markdown 导出。做完后把收藏里点名的资料页转入资料库，并导出资料备份。

设计依据：[专题/D251-MCP转资料与资料导出](../功能设计文档/专题/D251-MCP转资料与资料导出.md)。

## 范围

- 新增 `bookmarks_convert`、`materials_export`。
- 转资料复用 `convertExplicit`；导出复用 `buildMaterialMarkdown`。
- 管理台 MCP 页列出新工具。
- 功能交付后，对当前库中的资料页执行转资料，并导出备份。备份文件不入库。

不在范围：MCP zip 下载、目录扫描转资料、全库自动扫描。

## 验收

1. `tools/list` 为二十二工具。
2. `bookmarks_convert` 能把有正文的书签建成资料；再次调用返回 `already`。
3. 正文不足或隐私域失败时返回原因，不造空资料。
4. `materials_export` 单条与批量都返回 Markdown。
5. 私密书签/资料对 MCP 不可见。
6. 关闭知识库导出模块后，批量导出失败，单条导出仍可用。
7. 开发实例重启后真实 `tools/list` 含新工具。

## 实施记录

2026-12-20

- MCP 新增 `bookmarks_convert`、`materials_export`。转资料复用 `convertExplicit`，导出复用 `buildMaterialMarkdown`。单次转资料最多 10 条，导出最多 20 条。
- 验证：`mcp.test.ts`、`mcp-convert-export-d251.test.ts`、`mcp-library-d240.test.ts`、`mcp-token.test.ts` 通过。`pnpm -r typecheck` 通过。`pnpm --filter @mf/web test` 103 项通过。`pnpm test` 仍有 D217 留下的 5 项旧分析/快照断言失败，与本次无关。`node scripts/check-public-boundary.mjs` 通过。
- 容器：`pnpm --filter @mf/web build` 与 `docker restart my-favorites-server` 已成对完成。`127.0.0.1:3000/healthz` 正常，启动日志无报错、无迁移。界面产物 `index-O54hfG_T.js` 与实例下发一致。真实实例 `tools/list` 返回 22 个工具。第二实例未运行。
- 当前库：排除私人收藏后筛出 105 条资料页候选，跳过 1 条敏感向内容。尝试转换 104 条，成功 68 条，失败 36 条（正文不足 18、HTTP 521 共 12、DNS 失败 3、超时 2、证书过期 1）。资料库现为 69 条。
- 备份写在仓库外：`/Users/liujx/my-favorites-materials-backup-20261220/`，含 69 条 Markdown、`index.md` 与 `materials-all.md`。
- 请刷新管理台。Cursor 若仍只看到旧工具，重新加载 my-favorites MCP。
