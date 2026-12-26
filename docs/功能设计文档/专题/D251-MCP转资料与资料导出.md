# D251 · MCP 转资料与资料导出

> 状态：已交付待验收｜关联：D61、D64、D100、D101、D158、D250
> 用户要求：MCP 增加转资料和资料导出；做完后把收藏里的资料页转成资料并做资料备份。

## 1. 一句话与范围

让 AI 客户端经 MCP 把指定书签显式转入资料库，并把资料导出为与管理台同一份 Markdown。MCP 令牌只能访问 `/mcp`，不能改去调管理台的 `/materials/convert` 与 `/materials/export`。

**范围内**

1. 新工具 `bookmarks_convert`：按书签 id 或 ids 调用既有 `convertExplicit`。跳过内容判定，正文不足则补抓；失败返回结构化原因。私密、隐私域、已归档按既有内核拒绝。单次最多 `MCP_CONVERT_BATCH`（10）条，超出整批拒绝。
2. 新工具 `materials_export`：按资料 id、ids，或与 `materials_search` 相同的筛选导出 Markdown。正文走 `buildMaterialMarkdown`。单条导出始终可用；不带 id 的批量导出遵守 `kbexport` 模块开关。单次最多 `MCP_EXPORT_BATCH`（20）条，用 `offset` 继续。
3. 管理台 MCP 工具列表、`initialize.instructions`、测试与活文档同步到二十二工具。

**不在范围**

- MCP 不返回 zip 二进制。MCP 应答是 JSON 文本，备份用 Markdown 即可；管理台知识库 zip 入口保持不变。
- 不把目录「提取资料」扫描搬进 MCP。显式转资料已覆盖「这条就是资料」的用户意图。
- 不自动扫描全库转资料。转换仍由调用方点名书签。

## 2. 行为

### 2.1 `bookmarks_convert`

- 输入：`id` 或 `ids`。缺省或空数组 → 失败 `bookmark_id_required`。
- 超过 10 条 → 失败 `convert_batch_too_large`。
- 逐条调用 `pipeline.convertExplicit`，一条失败不影响其余条。
- 返回 `{ converted, already, failed, items:[{ bookmark_id, status, type?, bookmark?, material_id?, reason? }] }`。
- 成功新建时 `material_id` 取该书签当前 active 资料。
- 计入写工具，走既有 MCP 写闸。

### 2.2 `materials_export`

- 输入：`id` / `ids`，或 `q` / `type` / `tag` / `category`，外加 `limit`（默认 20，最大 20）与 `offset`。
- 私密资料不导出。
- 0 条 → 失败 `nothing_to_export`。
- 批量且 `kbexport === false` → 失败 `module_disabled`。
- 返回 `{ count, total, offset, markdown, items:[{ id, title, filename }] }`。`markdown` 为各条 `buildMaterialMarkdown` 以 `\n---\n` 拼接。

## 3. 验收

1. `tools/list` 含既有二十工具 + `bookmarks_convert` / `materials_export`。
2. 显式转资料走 `convertExplicit`，幂等 `already`，失败带原因。
3. 私密书签不能转，私密资料不能导出。
4. 导出 Markdown 与 `buildMaterialMarkdown` 同源。
5. 批量导出在关闭 kbexport 时拒绝；单条导出仍可用。
6. MCP 令牌仍不能访问 `/mcp` 以外路径。
