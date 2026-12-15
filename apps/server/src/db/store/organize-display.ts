/**
 * D173：整理动作写入期展示快照（store 层，供 saveVersion 单点调用）。
 * 读侧投影见 services/organize/version-view.ts——禁止在读路径调模型编造依据。
 */
import type { Store } from '../store'

export interface ActionDisplaySnapshot {
    title?: string | null
    isPrivate?: boolean
    fromPath?: string[]
    toPath?: string[]
    reason?: string | null
    reasonSource?: string | null
    keepTitle?: string | null
    archivedTitles?: string[]
    folderName?: string | null
}

type VersionActionRaw = Record<string, unknown> & {
    type?: string
    display?: ActionDisplaySnapshot
    meta?: unknown
    reason?: unknown
    plan_reason?: unknown
    bookmarkId?: unknown
    fromFolderId?: unknown
    toFolderId?: unknown
    keepId?: unknown
    folderId?: unknown
    name?: unknown
    folder?: unknown
    archivedRows?: unknown
}

const META_REASON: Record<string, string> = {
    inbox_rule: '域名规则与页面主题匹配',
    inbox_llm: '模型根据页面内容归类',
    inbox_proto: '与已有目录主题相似',
    auto_review: '归位自检后调整到更合适的目录',
}

function asString(v: unknown): string | null {
    return typeof v === 'string' && v.length > 0 ? v : null
}

function asId(v: unknown): string | null {
    return typeof v === 'string' && v.length > 0 ? v : null
}

function reasonFromRaw(raw: VersionActionRaw): { reason: string | null; source: string | null } {
    const display = raw.display
    if (display?.reason) return { reason: display.reason, source: display.reasonSource ?? null }
    const explicit = asString(raw.reason) ?? asString(raw.plan_reason)
    const rawSource = asString((raw as { reasonSource?: unknown }).reasonSource)
    if (explicit) return { reason: explicit.slice(0, 200), source: rawSource ?? display?.reasonSource ?? 'recorded' }
    const meta = asString(raw.meta)
    if (meta && META_REASON[meta]) return { reason: META_REASON[meta], source: meta }
    return { reason: null, source: null }
}

/** 写入期：幂等补 display（已有 display 字段不覆盖） */
export function enrichActionDisplay(store: Store, action: unknown): unknown {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return action
    const raw = action as VersionActionRaw
    if (raw.display && typeof raw.display === 'object') return action

    const type = asString(raw.type) ?? 'unknown'
    const display: ActionDisplaySnapshot = {}
    const { reason, source } = reasonFromRaw(raw)
    if (reason) display.reason = reason
    if (source) display.reasonSource = source

    const bookmarkId = asId(raw.bookmarkId)
    if (bookmarkId) {
        const bm = store.getBookmark(bookmarkId)
        if (bm) {
            display.title = bm.title
            display.isPrivate = bm.is_private === 1
        }
    }

    const fromId = asId(raw.fromFolderId)
    const toId = asId(raw.toFolderId)
    if (fromId) display.fromPath = store.folderPath(fromId)
    if (toId) display.toPath = store.folderPath(toId)

    if (type === 'createFolder') {
        display.folderName = asString(raw.name) ?? store.getFolder(asId(raw.folderId) ?? '')?.name ?? null
        const parentId = asId((raw as { createdParentId?: unknown }).createdParentId)
        if (parentId) display.fromPath = store.folderPath(parentId)
    }

    if (type === 'pruneFolder') {
        const folder = raw.folder as { id?: string; name?: string; parent_id?: string | null } | undefined
        display.folderName = folder?.name ?? null
        if (folder?.parent_id) display.fromPath = store.folderPath(folder.parent_id)
        else if (folder?.name) display.fromPath = [folder.name]
    }

    if (type === 'merge') {
        const keepId = asId(raw.keepId) ?? asId(raw.bookmarkId)
        if (keepId) {
            const keep = store.getBookmark(keepId)
            if (keep) {
                display.keepTitle = keep.title
                display.title = keep.title
                display.isPrivate = keep.is_private === 1
            }
        }
        const rows = Array.isArray(raw.archivedRows) ? raw.archivedRows : []
        const titles: string[] = []
        let anyPrivate = display.isPrivate === true
        for (const row of rows) {
            if (!row || typeof row !== 'object') continue
            const id = asId((row as { id?: unknown }).id)
            const bm = id ? store.getBookmark(id) : undefined
            if (bm) {
                titles.push(bm.title)
                if (bm.is_private === 1) anyPrivate = true
            }
        }
        display.archivedTitles = titles
        display.isPrivate = anyPrivate
    }

    if (type === 'markPrivate') {
        // 写入期：fromPrivate=1 表示此次动作是「取消私密」的逆记录，快照仍标敏感
        display.isPrivate = true
        if (!display.toPath && toId) display.toPath = store.folderPath(toId)
    }

    if (type === 'convertToMaterial') {
        if (!display.toPath) display.toPath = ['资料库']
    }

    // restoreBookmark = 从资料库恢复为书签：来源固定资料库，去向=当前目录（禁止两侧都写成资料库）
    if (type === 'restoreBookmark') {
        display.fromPath = ['资料库']
        if (bookmarkId) {
            const bm = store.getBookmark(bookmarkId)
            if (bm) display.toPath = store.folderPath(bm.folder_id)
        }
    }

    return { ...raw, display }
}

export { META_REASON, reasonFromRaw, asString, asId }
export type { VersionActionRaw }
