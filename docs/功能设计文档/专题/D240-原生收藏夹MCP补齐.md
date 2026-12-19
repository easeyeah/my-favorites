# D240 · 原生收藏夹 MCP 补齐

> 状态：已交付待验收（2026-12-19）。任务书：[D240-原生收藏夹MCP补齐](../../开发任务/D240-原生收藏夹MCP补齐.md)。

## 1. 目标

让现有书签库 MCP 达到浏览器原生收藏夹 MCP（`chrome.bookmarks` 工具面）能做的事：按目录列出、建目录、改标题和网址、移动、删除。库仍是真相；打开双向同步后写回浏览器收藏夹。不另做直接写 `chrome.bookmarks` 的旁路。

## 2. 范围

| 原生能力 | MCP 工具 | 做法 |
|---|---|---|
| `getChildren` / 列出目录内容 | `bookmarks_list` | 按目录 id 或唯一目录名列出直接子书签，按收藏夹顺序，分页 |
| `getTree` / `getSubTree` | `folders_list`（已有）+ `bookmarks_list` | 先看树，再按目录取书签 |
| `create` 文件夹 | `folders_create` | 在指定父目录下建目录，写入可撤销版本 |
| `update` | `bookmarks_update` / `folders_update` | 改书签标题、URL、备注；改目录名。写入可撤销版本 |
| `move` | `bookmarks_move` / `folders_move` | 移动书签或目录。写入可撤销版本 |
| `remove` / `removeTree` | `bookmarks_remove` / `folders_remove` | 只生成待确认删除清单，不立刻删除 |
| 确认删除 | 管理台「能力 → MCP」 | 用户确认后才执行既有删除内核 |

既有九工具保留。`bookmarks_add` 继续可用目录名；也可传目录 id。

## 3. 不在范围

- **Chrome 旁路 MCP**：直接写 `chrome.bookmarks` 会与同步引擎抢同一棵树。
- **Chrome DevTools MCP**：页面自动化、调试，不是收藏夹。
- **去重 / 失效检测 / HTML 导入导出**：库内已有独立功能，不是 `chrome.bookmarks` 本身。
- **语义检索、OAuth、stdio 包**：与原生收藏夹工具面无关。
- **MCP 内直接删除**：红线规定删除永不自动执行。

## 4. 红线

- 私密书签永不返回，也不能被 MCP 改、移、列入删除建议。
- 系统收纳盒不可改名、搬家、删除。
- AI 产生的移动、改名、建目录写入 `organize_version`，版本历史可撤销。
- 删除只出建议；确认入口在管理台，MCP 令牌不能确认删除。
- 写工具走既有权益写闸。

## 5. 验收

见任务书。
