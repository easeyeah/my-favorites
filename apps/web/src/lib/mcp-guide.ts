/** 管理台 MCP 介绍页的工具分组。工具名与服务端 `tools/list` 对齐。 */

export const MCP_GUIDE_SUB = 'mcp-guide'

export const MCP_TOOL_GROUPS: Array<{
    title: string
    summary: string
    tools: Array<{ name: string; desc: string }>
}> = [
    {
        title: '了解收藏夹',
        summary: '先看库里有什么、目录怎么分、浏览器同步开没开。',
        tools: [
            { name: 'library_status', desc: '收藏夹概况：书签、目录、资料计数，以及浏览器双向同步是否开启' },
            { name: 'folders_list', desc: '列出目录树、路径与不含私密的计数' },
            { name: 'bookmarks_list', desc: '列出指定目录下的直接子书签，按收藏夹顺序' },
            { name: 'bookmarks_recent', desc: '最近收藏的书签，按收藏时间倒序' },
        ],
    },
    {
        title: '查找与阅读',
        summary: '按关键词找书签或资料；需要原文时再读已存全文。',
        tools: [
            { name: 'bookmarks_search', desc: '书签检索：关键词、目录（含子树）或状态，返回摘要级元数据' },
            { name: 'bookmarks_get', desc: '按 id 读书签详情与已存全文' },
            { name: 'materials_search', desc: '资料检索：关键词、AI 分类、类型或标签，返回摘要' },
            { name: 'materials_get', desc: '按 id 读资料详情，含已存全文' },
            { name: 'materials_recent', desc: '最近入库资料，并带类型计数' },
        ],
    },
    {
        title: '收藏与整理',
        summary: '代为收藏、改标题或目录、新建和搬动目录。这些改动会写入可撤销版本。',
        tools: [
            { name: 'bookmarks_add', desc: '收藏网址。目录名或目录 id 可空，空则落收纳盒并自动归位' },
            { name: 'bookmarks_update', desc: '改书签标题、URL 或备注' },
            { name: 'bookmarks_move', desc: '把书签移到目标目录' },
            { name: 'folders_create', desc: '新建目录，可指定父目录' },
            { name: 'folders_update', desc: '重命名目录。系统收纳盒不可改' },
            { name: 'folders_move', desc: '把目录移到新的父目录。系统收纳盒不可移' },
        ],
    },
    {
        title: '资料',
        summary: '把点名的书签转入资料库，或导出资料 Markdown。',
        tools: [
            { name: 'bookmarks_convert', desc: '把指定书签显式转入资料库，失败时返回原因' },
            { name: 'materials_export', desc: '导出资料 Markdown，可按 id 或筛选分批取出' },
        ],
    },
    {
        title: '删除',
        summary: '删除只会生成待确认清单。须在当前对话里向你列出将删内容，得到明确确认后才会执行。',
        tools: [
            { name: 'bookmarks_remove', desc: '建议删除书签，不会立刻删除' },
            { name: 'folders_remove', desc: '建议删除目录及其内容，不会立刻删除' },
            { name: 'deletes_pending', desc: '列出当前待确认的删除建议' },
            { name: 'deletes_confirm', desc: '你在对话中确认后，才真正执行待确认删除' },
            { name: 'deletes_dismiss', desc: '取消待确认删除，数据保持不变' },
        ],
    },
]

export const MCP_TOOL_NAMES = MCP_TOOL_GROUPS.flatMap(group => group.tools.map(tool => tool.name))
