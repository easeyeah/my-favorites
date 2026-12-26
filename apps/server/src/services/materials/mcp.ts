/**
 * MCP（Model Context Protocol）端点 —— D64：资料库的 AI 一等消费面
 *
 * 定位（用户拍板）：资料管理的最终价值是「经 MCP 供 AI 工具调用」——
 * 人逛资料页是次要场景，AI（Claude/Cursor 等）通过本端点检索/读取资料才是主路径。
 *
 * 传输：Streamable HTTP 单端点 JSON 模式——POST /api/v1/mcp 收 JSON-RPC 2.0，
 * 以 application/json 应答（规范允许；GET SSE 流不支持 → 405）。无状态：不派发
 * Mcp-Session-Id，客户端每次携带完整请求。
 * 鉴权：随 /api/v1 既有 bearer 中间件（登录会话令牌或 D237 专用 MCP 令牌）；
 * 隐私域/私密书签在资料层即不存在，MCP 侧无需重复判定。
 *
 * 工具：
 *  - materials_search  按关键词/类型/标签检索（摘要级，不回全文）
 *  - materials_get     按 id 取详情（含已存全文，供 AI 阅读）
 *  - materials_recent  最近入库 + 类型计数
 *  - bookmarks_add / search / get  书签收藏、检索、读全文（D143）
 *  - folders_list / bookmarks_recent / library_status  目录、最近书签、同步状态（D237）
 *  - bookmarks_list / folders_create|update|move / bookmarks_update|move
 *    / bookmarks_remove / folders_remove  原生收藏夹工具面（D240；删除只出待确认清单）
 *  - deletes_pending / deletes_confirm / deletes_dismiss  对话确认后才真正删除（D250）
 *  - bookmarks_convert / materials_export  显式转资料与资料 Markdown 导出（D251）
 */
import type { Context } from 'hono'
import { PRODUCT_NAME, PRODUCT_NAME_EN, canonicalizeUrl, INBOX_FOLDER_TITLE, matchCategoryFolderGlobally } from '@mf/shared'
import type { Store } from '../../db/store'
import type { MaterialFilter } from '../../db/store/rows'
import type { Pipeline } from '../pipeline'
import { SERVER_VERSION } from '../../version'
import { callLibraryTool, MCP_WRITE_TOOLS } from './mcp-library'
import { buildMaterialMarkdown } from './materials'
import { contentEligible, recordServerEvent, trackFeatureUsed } from '../analytics'

/** 单次显式转资料上限：逐条可能补抓正文，避免一次调用拖垮 MCP 请求 */
export const MCP_CONVERT_BATCH = 10
/** 单次资料导出上限：Markdown 走 JSON 文本返回，控制单次应答体量 */
export const MCP_EXPORT_BATCH = 20

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2025-06-18', '2025-11-25'])
const FALLBACK_PROTOCOL_VERSION = '2025-11-25'

interface JsonRpcRequest {
    jsonrpc?: string
    id?: number | string | null
    method?: string
    params?: Record<string, unknown>
}

interface ToolDef {
    name: string
    description: string
    inputSchema: Record<string, unknown>
}

const TOOLS: ToolDef[] = [
    {
        name: 'materials_search',
        description:
            `检索 ${PRODUCT_NAME} 资料库（AI 自动分类的收藏内容库）。按关键词（标题/URL/摘要/全文/标签）、内容类型（article/video/image）、AI 标签或 AI 分类路径过滤。返回标题、URL、摘要、标签、分类路径、识别信号等元数据——需要全文时用 materials_get。`,
        inputSchema: {
            type: 'object',
            properties: {
                q: { type: 'string', description: '关键词（标题/URL/摘要/全文/标签模糊匹配），可空' },
                type: { type: 'string', enum: ['article', 'video', 'image'], description: '内容类型过滤，可空' },
                tag: { type: 'string', description: 'AI 标签精确匹配（如「前端」「效率工具」），可空' },
                category: {
                    type: 'string',
                    description: 'AI 分类路径（如「技术开发」或「技术开发/前端」；传一级含其子树），可空',
                },
                limit: { type: 'number', description: '返回条数上限（默认 10，最大 50）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'materials_get',
        description:
            '按 id 取单条资料详情：标题、URL、AI 摘要、标签、分类目录、识别信号，以及已存全文（文章类含正文 ≤2 万字）——供 AI 阅读原文。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '资料条目 id（materials_search 返回的 id）' },
            },
            required: ['id'],
            additionalProperties: false,
        },
    },
    {
        name: 'materials_recent',
        description: '最近入库的资料列表（含类型计数：文章/视频/图片），适合「最近收藏了什么」类询问。',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: '返回条数上限（默认 10，最大 50）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_convert',
        description:
            '把指定书签显式转入资料库（D251）。跳过内容判定，正文不足会补抓；失败返回原因。私密与隐私域拒绝。单次最多 10 条。转资料后书签去留跟随账号策略。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '单条书签 id' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条书签 id，最多 10 条' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'materials_export',
        description:
            '导出资料为 Markdown（D251）。可按资料 id / ids，或按关键词、类型、标签、分类筛选。返回与管理台同源的 Markdown 文本。单条导出始终可用；不带 id 的批量导出遵守知识库导出模块开关。单次最多 20 条，可用 offset 继续。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '单条资料 id' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条资料 id' },
                q: { type: 'string', description: '关键词，可空' },
                type: { type: 'string', enum: ['article', 'video', 'image'], description: '内容类型，可空' },
                tag: { type: 'string', description: 'AI 标签精确匹配，可空' },
                category: { type: 'string', description: 'AI 分类路径，可空' },
                limit: { type: 'number', description: '返回条数上限（默认 20，最大 20）' },
                offset: { type: 'number', description: '偏移，默认 0' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_add',
        description:
            '收藏一个网址到书签库（D143）：按规范 URL 查重；不传 folder 时落收纳盒并自动归位（规则/AI 分类）。返回书签 id、标题与落点。私密/敏感是抓取侧的判定，收藏本身只保存 URL。',
        inputSchema: {
            type: 'object',
            properties: {
                url: { type: 'string', description: '要收藏的 http(s) 网址' },
                title: { type: 'string', description: '标题（可空；留空由服务端抓取页面标题回填）' },
                folder: { type: 'string', description: '目标目录名（可空；按名称在现有目录中唯一解析，解析不到或歧义时落收纳盒自动归位）' },
                folder_id: { type: 'string', description: '目标目录 id（可空；优先于 folder 名）' },
                description: { type: 'string', description: '备注（可空）' },
            },
            required: ['url'],
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_search',
        description:
            '检索书签库（D143）：关键词匹配标题/URL/描述，可按目录名（含子树）与状态过滤。返回摘要级元数据（不含正文；正文请用 bookmarks_get）。私密书签永不返回；已转资料的条目请用 materials_search。',
        inputSchema: {
            type: 'object',
            properties: {
                q: { type: 'string', description: '关键词（标题/URL/描述模糊匹配），可空' },
                folder: { type: 'string', description: '目录名（唯一解析后含其子树），可空' },
                status: { type: 'string', enum: ['normal', 'dead', 'suspect'], description: '状态过滤，可空' },
                limit: { type: 'number', description: '返回条数上限（默认 10，最大 50）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_get',
        description:
            '按 id 取单条书签详情：标题、URL、目录路径、备注、摘要/标签（如有已存内容），以及已存全文（≤2 万字）。私密书签不返回；已转资料的条目会提示改用 materials_get。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '书签 id（bookmarks_search 返回的 id）' },
            },
            required: ['id'],
            additionalProperties: false,
        },
    },
    {
        name: 'folders_list',
        description:
            '列出书签目录树（D237）：每条含 id、名称、完整路径、是否收纳盒，以及不含私密书签的直接/子树计数。可先看目录再按 folder 检索。',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_recent',
        description:
            '最近收藏的书签（D237）：按收藏时间倒序返回摘要级元数据，不含私密与已转资料条目。适合「最近收藏了什么」。',
        inputSchema: {
            type: 'object',
            properties: {
                limit: { type: 'number', description: '返回条数上限（默认 10，最大 50）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'library_status',
        description:
            '收藏夹概况（D237）：非私密书签数、目录数、资料计数，以及是否有浏览器设备开启双向同步。同步关闭时，MCP 新收藏只进入服务端书签库，不会写回浏览器收藏夹。',
        inputSchema: {
            type: 'object',
            properties: {},
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_list',
        description:
            '列出指定目录下的直接子书签（D240，对应 chrome.bookmarks.getChildren）。按收藏夹顺序返回，不含私密与已转资料。先 folders_list 取目录 id。',
        inputSchema: {
            type: 'object',
            properties: {
                folder_id: { type: 'string', description: '目录 id' },
                folder: { type: 'string', description: '目录名（唯一解析；与 folder_id 二选一）' },
                limit: { type: 'number', description: '返回条数上限（默认 50，最大 200）' },
                offset: { type: 'number', description: '偏移，默认 0' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'folders_create',
        description: '新建书签目录（D240）。可指定父目录 id 或唯一父目录名；不传则建在根级。写入可撤销版本。',
        inputSchema: {
            type: 'object',
            properties: {
                name: { type: 'string', description: '目录名' },
                parent_id: { type: 'string', description: '父目录 id，可空' },
                parent: { type: 'string', description: '父目录名，可空' },
            },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'folders_update',
        description: '重命名目录（D240）。系统收纳盒不可改。写入可撤销版本。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '目录 id' },
                folder: { type: 'string', description: '当前目录名（唯一解析）' },
                name: { type: 'string', description: '新目录名' },
            },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'folders_move',
        description: '移动目录到新的父目录（D240）。parent_id 为空则移到根级。系统收纳盒不可移。写入可撤销版本。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '目录 id' },
                folder: { type: 'string', description: '目录名（唯一解析）' },
                parent_id: { type: ['string', 'null'], description: '新父目录 id；null 表示根级' },
                parent: { type: 'string', description: '新父目录名' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_update',
        description: '修改书签标题、URL 或备注（D240）。私密书签不可改。URL 冲突失败。写入可撤销版本。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '书签 id' },
                title: { type: 'string', description: '新标题，可空' },
                url: { type: 'string', description: '新 URL，可空' },
                description: { type: 'string', description: '新备注，可空' },
            },
            required: ['id'],
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_move',
        description: '把一条或多条书签移到目标目录（D240）。写入可撤销版本。私密书签跳过。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '单条书签 id' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条书签 id' },
                folder_id: { type: 'string', description: '目标目录 id' },
                folder: { type: 'string', description: '目标目录名（唯一解析）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'bookmarks_remove',
        description:
            '建议删除书签（D240/D250）。不会立刻删除，只生成待确认清单。须向用户列出将删除的书签，得到本轮明确确认后再调用 deletes_confirm。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '单条书签 id' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条书签 id' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'folders_remove',
        description:
            '建议删除目录及其内容（D240/D250）。不会立刻删除，只生成待确认清单。须向用户列出该目录及其中书签，得到本轮明确确认后再调用 deletes_confirm。系统收纳盒不可删。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '目录 id' },
                folder: { type: 'string', description: '目录名（唯一解析）' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'deletes_pending',
        description: '列出当前待确认的 MCP 删除建议（D250）。确认或取消前可先核对这些条目。',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'deletes_confirm',
        description:
            '确认并执行待确认删除（D250）。仅在用户于当前对话明确确认后调用。未得到确认时禁止调用。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '待确认删除项 id（bookmarks_remove / folders_remove 返回）' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条待确认删除项 id' },
            },
            additionalProperties: false,
        },
    },
    {
        name: 'deletes_dismiss',
        description: '取消待确认删除（D250）。清单去掉，书签和目录保持不变。',
        inputSchema: {
            type: 'object',
            properties: {
                id: { type: 'string', description: '待确认删除项 id' },
                ids: { type: 'array', items: { type: 'string' }, description: '多条待确认删除项 id' },
            },
            additionalProperties: false,
        },
    },
]

/** 目录完整路径（名称数组）——MCP 展示口径与管理台目录树一致 */
function folderPathOf(store: Store, folderId: string | null): string[] {
    if (!folderId) return []
    const folders = store.listFolders()
    const byId = new Map(folders.map(f => [f.id, f]))
    const path: string[] = []
    let cur = byId.get(folderId)
    let guard = 0
    while (cur && guard++ < 32) {
        path.unshift(cur.name)
        cur = cur.parent_id ? byId.get(cur.parent_id) : undefined
    }
    return path
}

function slimBookmark(
    store: Store,
    r: { id: string; title: string; url_canonical: string; folder_id: string; status: string; added_at: string },
): Record<string, unknown> {
    const cache = store.getCache(r.id)
    return {
        id: r.id,
        title: r.title,
        url: r.url_canonical,
        folder_path: folderPathOf(store, r.folder_id),
        status: r.status,
        summary: cache?.l1_summary ?? null,
        tags: cache?.l1_tags ?? [],
        has_full_text: typeof cache?.l2_text === 'string' && cache.l2_text.length > 0,
        collected_at: r.added_at,
    }
}

/** 摘要级行（materials_search/recent 返回）：不含全文——全文走 get，控制 token 体量 */
function slimRow(r: Record<string, unknown>): Record<string, unknown> {
    return {
        id: r.id,
        type: r.type,
        title: r.title,
        url: r.url_canonical,
        category: r.category ?? null,
        tags: r.l1_tags ?? [],
        summary: r.l1_summary ?? null,
        signals: r.signals ?? [],
        has_full_text: ((r.l2_len as number) ?? 0) > 0,
        collected_at: r.created_at,
    }
}

async function callTool(
    store: Store,
    pipeline: Pipeline,
    name: string,
    args: Record<string, unknown>,
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; message: string }> {
    const num = (v: unknown, dflt: number, max: number): number =>
        typeof v === 'number' && Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1), max) : dflt

    if (name === 'materials_search') {
        const rows = store.listMaterials({
            q: typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined,
            type:
                typeof args.type === 'string' && ['article', 'video', 'image'].includes(args.type)
                    ? args.type
                    : undefined,
            tag: typeof args.tag === 'string' && args.tag.trim() ? args.tag.trim() : undefined,
            category: typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined,
            limit: num(args.limit, 10, 50),
        })
        return { ok: true, payload: { count: rows.length, materials: rows.map(slimRow) } }
    }

    if (name === 'materials_get') {
        const m = typeof args.id === 'string' ? store.getMaterial(args.id) : undefined
        if (!m) return { ok: false, message: `material not found: ${String(args.id ?? '')}` }
        return {
            ok: true,
            payload: {
                ...slimRow(m),
                full_text: typeof m.l2_text === 'string' && m.l2_text.length > 0 ? m.l2_text : null,
                snapshot_count: m.snapshot_count ?? 0,
            },
        }
    }

    if (name === 'materials_recent') {
        const rows = store.listMaterials({ limit: num(args.limit, 10, 50) })
        return { ok: true, payload: { counts: store.countMaterials(), materials: rows.map(slimRow) } }
    }

    if (name === 'bookmarks_convert') {
        return convertBookmarks(store, pipeline, args)
    }

    if (name === 'materials_export') {
        return exportMaterials(store, args)
    }

    // ---------- D143：书签库读写（AI 一等消费者从资料扩展到书签面） ----------

    if (name === 'bookmarks_add') {
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        if (!url) return { ok: false, message: 'url is required' }
        const canon = canonicalizeUrl(url)
        if (!canon) return { ok: false, message: 'invalid_url: 需要 http(s) 网址' }
        const existing = store.findByCanonical(canon.canonical)
        if (existing) {
            return {
                ok: true,
                payload: {
                    id: existing.id,
                    title: existing.title,
                    url: existing.url_canonical,
                    folder_path: folderPathOf(store, existing.folder_id),
                    duplicate: true,
                    ...(existing.materialized_at
                        ? {
                              materialized: true,
                              note: '该网址已在资料库（书签面已隐藏），可用 materials_search 检索',
                          }
                        : {}),
                },
            }
        }
        let folderId: string | undefined
        let note: string | undefined
        if (typeof args.folder_id === 'string' && args.folder_id.trim()) {
            const hit = store.getFolder(args.folder_id.trim())
            if (hit) folderId = hit.id
            else note = `目录 id「${args.folder_id.trim()}」不存在，已收藏到收纳盒，将按内容自动归位`
        } else if (typeof args.folder === 'string' && args.folder.trim()) {
            const hit = matchCategoryFolderGlobally(store.listFolders(), args.folder.trim())
            if (hit) folderId = hit.id
            else note = `目录「${args.folder.trim()}」不存在或无法唯一解析，已收藏到收纳盒，将按内容自动归位`
        }
        const inbox = store.inboxFolder() ?? store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : url
        const bm = store.createBookmark({
            folderId: folderId ?? inbox.id,
            urlRaw: url,
            urlCanonical: canon.canonical,
            urlKeyVersion: canon.rulesVersion,
            title,
            ...(typeof args.description === 'string' && args.description.trim()
                ? { description: args.description.trim().slice(0, 500) }
                : {}),
        })
        // D143 A2：与 POST /bookmarks 共用创建后置动作单点（webhook / 媒体物化 / 无扩展捕获触发）
        await pipeline.onBookmarkCreated(bm)
        const placed = store.getBookmark(bm.id) ?? bm
        return {
            ok: true,
            payload: {
                id: placed.id,
                title: placed.title,
                url: placed.url_canonical,
                folder_path: folderPathOf(store, placed.folder_id),
                // inbox 表达「创建落点」而非当前态（自动归位可能在响应前已完成，读当前目录会竞态）
                inbox: folderId === undefined,
                duplicate: false,
                ...(note ? { note } : {}),
            },
        }
    }

    if (name === 'bookmarks_search') {
        let folderIds: string[] | undefined
        if (typeof args.folder === 'string' && args.folder.trim()) {
            const hit = matchCategoryFolderGlobally(store.listFolders(), args.folder.trim())
            if (!hit)
                return {
                    ok: false,
                    message: `folder not found or ambiguous: ${args.folder.trim()}（可改用 q 关键词检索）`,
                }
            folderIds = store.folderSubtreeIds(hit.id)
        }
        const status =
            typeof args.status === 'string' && ['normal', 'dead', 'suspect'].includes(args.status)
                ? args.status
                : undefined
        const rows = store.listBookmarks({
            q: typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined,
            folderIds,
            status,
            includePrivate: false,
            limit: num(args.limit, 10, 50),
        })
        const bookmarks = rows.map(r => slimBookmark(store, r))
        return { ok: true, payload: { count: bookmarks.length, bookmarks } }
    }

    if (name === 'folders_list') {
        const folders = store.folderTree(true).map(f => ({
            id: f.id,
            name: f.name,
            path: folderPathOf(store, f.id),
            parent_id: f.parent_id,
            is_inbox: f.is_system_inbox === 1,
            direct_count: f.directCount,
            total_count: f.totalCount,
        }))
        return { ok: true, payload: { count: folders.length, folders } }
    }

    if (name === 'bookmarks_recent') {
        const rows = store.listBookmarks({
            includePrivate: false,
            recent: true,
            limit: num(args.limit, 10, 50),
        })
        const bookmarks = rows.map(r => slimBookmark(store, r))
        return {
            ok: true,
            payload: {
                count: bookmarks.length,
                total: store.countBookmarksPage({ includePrivate: false }),
                bookmarks,
            },
        }
    }

    const library = callLibraryTool(store, name, args)
    if (library) return library

    if (name === 'library_status') {
        const devices = store.listDevices().map(d => ({
            label: d.label,
            sync_enabled: d.sync_enabled === 1,
            last_seen_at: d.last_seen_at,
        }))
        const syncEnabled = devices.some(d => d.sync_enabled)
        return {
            ok: true,
            payload: {
                bookmarks: store.countBookmarksPage({ includePrivate: false }),
                folders: store.listFolders().length,
                materials: store.countMaterials(),
                browser_sync: {
                    enabled: syncEnabled,
                    devices,
                    note: syncEnabled
                        ? '已有设备开启双向同步：MCP 新收藏会写回该浏览器的收藏夹'
                        : '当前没有设备开启双向同步：MCP 读写的是服务端书签库，浏览器收藏夹不会跟着变',
                },
            },
        }
    }

    if (name === 'bookmarks_get') {
        const id = typeof args.id === 'string' ? args.id : ''
        const bm = store.getBookmark(id)
        // 私密永不进 MCP（外部 AI 面，无 X-MF-Private 通道）；不存在与私密同口径，不泄漏存在性
        if (!bm || bm.is_private === 1) return { ok: false, message: `bookmark not found: ${id}` }
        if (bm.materialized_at) {
            const m = store.getMaterialByBookmark(id)
            return {
                ok: false,
                message: `该收藏已转入资料库（书签面已隐藏）${m ? `，请用 materials_get（id: ${m.id}）` : '，请用 materials_search 检索'}`,
            }
        }
        const cache = store.getCache(id)
        return {
            ok: true,
            payload: {
                id: bm.id,
                title: bm.title,
                url: bm.url_canonical,
                folder_path: folderPathOf(store, bm.folder_id),
                description: bm.description ?? null,
                status: bm.status,
                summary: cache?.l1_summary ?? null,
                tags: cache?.l1_tags ?? [],
                full_text: typeof cache?.l2_text === 'string' && cache.l2_text.length > 0 ? cache.l2_text : null,
                collected_at: bm.added_at,
            },
        }
    }

    return { ok: false, message: `unknown tool: ${name}` }
}

function bookmarkIdsOf(args: Record<string, unknown>): string[] {
    const ids: string[] = []
    if (Array.isArray(args.ids)) {
        for (const v of args.ids) if (typeof v === 'string' && v.trim()) ids.push(v.trim())
    }
    if (typeof args.id === 'string' && args.id.trim()) ids.push(args.id.trim())
    return [...new Set(ids)]
}

async function convertBookmarks(
    store: Store,
    pipeline: Pipeline,
    args: Record<string, unknown>,
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; message: string }> {
    const ids = bookmarkIdsOf(args)
    if (ids.length === 0) return { ok: false, message: 'bookmark_id_required' }
    if (ids.length > MCP_CONVERT_BATCH) {
        return { ok: false, message: `convert_batch_too_large: 单次最多 ${MCP_CONVERT_BATCH} 条` }
    }
    const items: Array<Record<string, unknown>> = []
    let converted = 0
    let already = 0
    let failed = 0
    for (const bookmarkId of ids) {
        const result = await pipeline.convertExplicit(bookmarkId)
        if (result.status === 'failed') {
            failed += 1
            items.push({ bookmark_id: bookmarkId, status: 'failed', reason: result.reason })
            continue
        }
        const material = store.getActiveMaterialByBookmark(bookmarkId)
        if (result.status === 'created') {
            converted += 1
            if (contentEligible(store, bookmarkId)) {
                trackFeatureUsed(store, 'material_convert', 'manual')
                recordServerEvent(
                    store,
                    'material_lifecycle',
                    { action: 'convert', surface: 'api' },
                    { requireContentPolicy: true },
                )
            }
        } else {
            already += 1
        }
        items.push({
            bookmark_id: bookmarkId,
            status: result.status,
            type: result.type,
            bookmark: result.bookmark,
            material_id: material?.id ?? null,
        })
    }
    return { ok: true, payload: { converted, already, failed, items } }
}

function exportFilename(title: string, id: string): string {
    const cleaned = title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60)
    return `${cleaned || `material-${id}`}.md`
}

function exportMaterials(
    store: Store,
    args: Record<string, unknown>,
): { ok: true; payload: Record<string, unknown> } | { ok: false; message: string } {
    const ids = bookmarkIdsOf(args)
    const batch = ids.length > 0
    if (!batch) {
        const mods = (store.getPref('modules') as { kbexport?: boolean } | null) ?? null
        if (mods?.kbexport === false) return { ok: false, message: 'module_disabled: kbexport' }
    }
    const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
            ? Math.min(Math.max(Math.trunc(args.limit), 1), MCP_EXPORT_BATCH)
            : MCP_EXPORT_BATCH
    const offset =
        typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.max(Math.trunc(args.offset), 0) : 0

    let rows: Array<Record<string, unknown>> = []
    let total = 0
    if (ids.length > 0) {
        if (ids.length > MCP_EXPORT_BATCH) {
            return { ok: false, message: `export_batch_too_large: 单次最多 ${MCP_EXPORT_BATCH} 条` }
        }
        for (const id of ids) {
            const m = store.getMaterial(id)
            if (!m || m.is_private === 1) continue
            rows.push(m)
        }
        total = rows.length
    } else {
        const filter: MaterialFilter = {
            q: typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined,
            type:
                typeof args.type === 'string' && ['article', 'video', 'image'].includes(args.type)
                    ? args.type
                    : undefined,
            tag: typeof args.tag === 'string' && args.tag.trim() ? args.tag.trim() : undefined,
            category: typeof args.category === 'string' && args.category.trim() ? args.category.trim() : undefined,
            includePrivate: false,
        }
        total = store.countFilteredMaterials(filter)
        rows = store.listMaterialsForExport(filter, limit, offset)
    }
    if (rows.length === 0) return { ok: false, message: 'nothing_to_export: 没有符合条件的资料可导出' }
    const items = rows.map(m => ({
        id: String(m.id),
        title: String(m.title ?? ''),
        filename: exportFilename(String(m.title ?? ''), String(m.id)),
    }))
    return {
        ok: true,
        payload: {
            count: rows.length,
            total,
            offset: ids.length > 0 ? 0 : offset,
            markdown: rows.map(m => buildMaterialMarkdown(m)).join('\n---\n'),
            items,
        },
    }
}

function rpcResult(id: JsonRpcRequest['id'], result: Record<string, unknown>): Record<string, unknown> {
    return { jsonrpc: '2.0', id, result }
}

function rpcError(id: JsonRpcRequest['id'], code: number, message: string): Record<string, unknown> {
    return { jsonrpc: '2.0', id, error: { code, message } }
}

/** POST /api/v1/mcp：JSON-RPC 分发（鉴权由 /api/v1 中间件前置） */
export async function handleMcpRequest(store: Store, pipeline: Pipeline, c: Context, authorizeWrite: () => Promise<Response | null>): Promise<Response> {
    const body = (await c.req.json().catch(() => null)) as JsonRpcRequest | null
    if (!body || typeof body.method !== 'string') {
        return c.json(rpcError(null, -32600, 'invalid request: JSON-RPC 2.0 body required'), 400)
    }
    const { id = null, method, params = {} } = body

    // 通知（无 id）：不回 JSON-RPC 应答体，202 即可（Streamable HTTP 规范口径）
    if (body.id === undefined || body.id === null) {
        return new Response(null, { status: 202 })
    }

    if (method === 'initialize') {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : FALLBACK_PROTOCOL_VERSION
        return c.json(
            rpcResult(id, {
                protocolVersion,
                capabilities: { tools: { listChanged: false } },
                serverInfo: { name: PRODUCT_NAME_EN, version: SERVER_VERSION },
                instructions:
                    `${PRODUCT_NAME} 个人书签与资料库：先用 library_status 看同步是否开启、folders_list 看目录、bookmarks_list 看目录内书签；检索用 bookmarks_search/bookmarks_recent/bookmarks_get，收藏用 bookmarks_add；改、移、建目录用 bookmarks_update/bookmarks_move/folders_create/folders_update/folders_move；把内容页转入资料库用 bookmarks_convert；删除先用 bookmarks_remove/folders_remove 生成待确认清单，向用户列出将删除的内容，得到本轮明确确认后再调用 deletes_confirm，用户拒绝则 deletes_dismiss。未得到用户本轮明确确认，禁止调用 deletes_confirm。内容型收藏在资料库，先 materials_search/materials_recent 定位，再 materials_get 读取全文；导出 Markdown 用 materials_export。`,
            }),
        )
    }

    if (method === 'tools/list') {
        return c.json(rpcResult(id, { tools: TOOLS }))
    }

    if (method === 'tools/call') {
        const name = typeof params.name === 'string' ? params.name : ''
        const args = (params.arguments ?? {}) as Record<string, unknown>
        if (MCP_WRITE_TOOLS.has(name)) {
            const denied = await authorizeWrite()
            if (denied) return denied
        }
        const out = await callTool(store, pipeline, name, args)
        if (!out.ok) {
            // 工具级失败按 MCP 惯例回 isError 结果（而非协议错误），AI 可据此调整参数
            return c.json(rpcResult(id, { content: [{ type: 'text', text: out.message }], isError: true }))
        }
        return c.json(rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(out.payload, null, 2) }] }))
    }

    return c.json(rpcError(id, -32601, `method not found: ${method}`), 405)
}

/** GET /api/v1/mcp：本端点不提供 SSE 流（Streamable HTTP 允许 405） */
export function handleMcpGet(): Response {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
}
