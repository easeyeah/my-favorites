import { describe, expect, it } from 'vitest'
import { MCP_TOOL_NAMES } from './mcp-guide'

const SERVER_TOOLS = [
    'library_status',
    'folders_list',
    'bookmarks_list',
    'bookmarks_recent',
    'bookmarks_search',
    'bookmarks_get',
    'bookmarks_add',
    'bookmarks_update',
    'bookmarks_move',
    'bookmarks_remove',
    'folders_create',
    'folders_update',
    'folders_move',
    'folders_remove',
    'deletes_pending',
    'deletes_confirm',
    'deletes_dismiss',
    'materials_search',
    'materials_get',
    'materials_recent',
    'bookmarks_convert',
    'materials_export',
]

describe('MCP 介绍工具清单', () => {
    it('二十二个工具名与服务端工具面对齐且不重复', () => {
        expect(MCP_TOOL_NAMES).toHaveLength(22)
        expect(new Set(MCP_TOOL_NAMES).size).toBe(22)
        expect([...MCP_TOOL_NAMES].sort()).toEqual([...SERVER_TOOLS].sort())
    })
})
