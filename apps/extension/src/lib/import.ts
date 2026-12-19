/**
 * 浏览器书签树 → 导入条目展平（F1.1 通道1：一键读取）+ 两条导入通道共用的条目归一。
 * 纯函数，浏览器侧与测试共用。
 *
 * 规则：
 * - 跳过第一层虚拟根（"书签栏"/"收藏夹栏"/"链接"/"" 等）——D55：这一层永远不是用户目录
 * - 叶子节点（url 存在）携带其上方相对 folderPath（不含虚拟根层）
 * - 仅保留 http(s) 链接（chrome://、扩展页不导入）
 * - 按服务端 schema 上限截断（标题 / 目录名 / 目录深度）——一条超限会让整批 100 条 400
 * - 保留 addedAt（浏览器 dateAdded）与 browserId（D44 身份映射）
 * - D152：默认保留浏览器根归属与真实目录 ID 链；路径截断/剔空时逐级对齐，不按目录名猜身份
 */
import { classifyBookmarkRoot, isBrowserPermanentFolderId, isVirtualBookmarkRootTitle, type BookmarkRootScope } from '@mf/shared'

/** D145 导入范围：all = 完整书签树（默认）；bar/other = 只收对应第一层容器的子树 */
export type ImportScope = 'all' | BookmarkRootScope

export interface BookmarkImportItem {
    url: string
    title: string
    folderPath: string[]
    addedAt?: string
    /** D44：浏览器书签节点 id（服务端据此建 A2-1 身份映射，供镜像删除精确定位） */
    browserId?: string
    /** D152：来源标准容器归属；剥虚拟根后仍保留，无法识别时不猜。 */
    root?: BookmarkRootScope
    /** 与 folderPath 逐级对齐的真实目录 ID，不含 getTree/标准根容器；缺链时省略，不伪造。 */
    browserFolderIds?: string[]
}

export interface TreeNode {
    /** 真实 getTree 节点均有 ID；兼容无 ID 的历史 fixture，不为它们合成身份。 */
    id?: string
    title?: string
    url?: string
    /** Chrome/Edge bookmarks API：毫秒时间戳 */
    dateAdded?: number
    children?: TreeNode[]
}

/** 服务端 schema 限制（packages/shared ingestRequest）：防御性截断，避免整批 400 */
const MAX_TITLE = 200 // schema 512，取更保守值
const MAX_FOLDER_DEPTH = 16 // = schema 上限
const MAX_FOLDER_NAME = 256 // = schema 上限
export const MAX_BROWSER_FOLDER_ID = 64 // = 浏览器身份字段 schema 上限；ID 不可截断或改写

/** welcome 可直接展示 message；重导读取层将其转为结构化 browser_read_failed。 */
export class BookmarkImportMetadataError extends Error {
    constructor(reason: string) {
        super(`浏览器目录来源信息无效（${reason}），请重新读取浏览器书签后重试。`)
        this.name = 'BookmarkImportMetadataError'
    }
}

/** dateAdded（毫秒，兼容秒级脏数据）→ ISO；非法值返回 undefined（不让整条条目失效） */
function addedAtOf(raw: number | undefined): string | undefined {
    if (!raw || !Number.isFinite(raw)) return undefined
    const ms = raw > 1e12 ? raw : raw * 1000
    const date = new Date(ms)
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function clampPath(path: string[], browserFolderIds?: string[]): Pick<BookmarkImportItem, 'folderPath' | 'browserFolderIds'> {
    if (browserFolderIds !== undefined) {
        // 先校验原始链，再按同一索引截断/剔空；不能让 MAX16 或空名掩盖来源不一致。
        if (!Array.isArray(browserFolderIds) || browserFolderIds.length !== path.length)
            throw new BookmarkImportMetadataError('目录 ID 链必须与 folderPath 逐级对齐')
        for (const id of browserFolderIds) {
            if (typeof id !== 'string' || !id || id.trim() !== id || id.length > MAX_BROWSER_FOLDER_ID || isBrowserPermanentFolderId(id))
                throw new BookmarkImportMetadataError('目录 ID 无效或包含平台根容器')
        }
    }
    const folderPath: string[] = []
    const ids: string[] = []
    for (let i = 0; i < Math.min(path.length, MAX_FOLDER_DEPTH); i++) {
        const name = path[i]!.trim().slice(0, MAX_FOLDER_NAME)
        if (!name) continue
        folderPath.push(name)
        if (browserFolderIds !== undefined) ids.push(browserFolderIds[i]!)
    }
    return { folderPath, ...(browserFolderIds !== undefined ? { browserFolderIds: ids } : {}) }
}

/**
 * Netscape 文件通道：剥掉顶层虚拟根再截断。
 * Chrome/Firefox 导出的第一层是「书签栏」「Bookmarks Bar」等容器名，
 * 原样入库会凭空建出同名目录（树通道却跳过了——两条通道结果必须一致）。
 * D116 起实现收口到 @mf/shared（服务端 /bookmarks/ingest/html 同用一份）——此处仅转发保持既有导入路径。
 */
export { normalizeFolderPath } from '@mf/shared'

/** 两条通道共用的 ingest 条目归一（schema 上限 + 标题兜底） */
export function normalizeIngestItem(
    item: Omit<BookmarkImportItem, 'folderPath'> & { folderPath: string[] },
): BookmarkImportItem {
    if (item.root !== undefined && item.root !== 'bar' && item.root !== 'other')
        throw new BookmarkImportMetadataError('root 必须是 bar 或 other')
    return {
        url: item.url,
        title: item.title.trim().slice(0, MAX_TITLE) || item.url,
        ...clampPath(item.folderPath, item.browserFolderIds),
        ...(item.addedAt ? { addedAt: item.addedAt } : {}),
        ...(item.browserId ? { browserId: item.browserId } : {}),
        ...(item.root !== undefined ? { root: item.root } : {}),
    }
}

/**
 * 展平浏览器书签树。
 * 深度语义：getTree 的根容器先剥掉，其子节点（书签栏/其他书签…）深度 = 0（虚拟根层），再往下是用户目录。
 * 第一层标准容器按 shared classifyBookmarkRoot 识别，旧虚拟根标题仍穿透；
 * 用户在第 2 层建名叫「链接」的目录仍保留（D55）。目录 ID 只随保留的路径层级累加。
 */
export function flattenBookmarkTree(root: TreeNode[], scope: ImportScope = 'all'): BookmarkImportItem[] {
    const items: BookmarkImportItem[] = []

    const walk = (nodes: TreeNode[], path: string[], folderIds: string[] | undefined, depth: number, parentRoot?: BookmarkRootScope): void => {
        for (const node of nodes) {
            const root = depth === 0 && !node.url ? classifyBookmarkRoot(node) ?? undefined : parentRoot
            if (node.url) {
                if (!/^https?:/i.test(node.url)) continue // 只导入 http(s)
                items.push(
                    normalizeIngestItem({
                        url: node.url,
                        title: node.title ?? node.url,
                        folderPath: path,
                        addedAt: addedAtOf(node.dateAdded),
                        browserId: node.id,
                        root,
                        // shared 契约：ID 链必须有已知根；未知来源只保留 legacy 路径，不伪造 bar。
                        browserFolderIds: root === undefined ? undefined : folderIds,
                    }),
                )
                continue
            }
            const title = (node.title ?? '').trim()
            // 标准容器（含移动书签）/无名容器/第一层虚拟根都不是用户目录；根归属继续下传。
            const isVirtualShell = !title || (depth === 0 && root !== undefined) || isVirtualBookmarkRootTitle(title, depth)
            const keepFolder = !isVirtualShell && path.length < MAX_FOLDER_DEPTH
            const nextPath = keepFolder ? [...path, title] : path
            // 缺任一级 ID 就不声称拥有完整身份链，不能按名称、序号或后代 ID 补齐。
            const nextIds = keepFolder
                ? folderIds !== undefined && node.id !== undefined ? [...folderIds, node.id] : undefined
                : folderIds
            if (node.children?.length) walk(node.children, nextPath, nextIds, depth + 1, root)
        }
    }

    // getTree 的标准 id0 容器不受本地化标题影响；兼容旧 fixture 的单个无名容器。
    // 剥掉这一层后，其子节点才是书签栏/其他书签（虚拟根层）。
    const onlyRoot = root.length === 1 && !root[0]?.url && (root[0]?.id === '0' || !(root[0]?.title ?? '').trim())
    let topNodes = onlyRoot ? (root[0]?.children ?? []) : root
    // D145：按范围过滤第一层容器（收藏夹栏 / 其他收藏夹），深层目录结构不受影响
    if (scope !== 'all') {
        topNodes = topNodes.filter(node => classifyBookmarkRoot(node) === scope)
    }
    walk(topNodes, [], [], 0)
    return items
}
