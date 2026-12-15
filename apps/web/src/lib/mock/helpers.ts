import type { Bookmark, DupSuggestion, DupView, FolderTreeNode, LinkCheckReport, NavScopePreview } from '../api'
import { PRIVATE_FOLDER_NAME, navFolders, isHttpUrl, isSensitiveContent, sortFoldersByName } from '@mf/shared'
import { type MockVersion, type DemoBookmark, cacheFail, db, nid, now, type MockCtx } from './db'

// ---------- 派生数据 ----------
// D111：与服务端 listFolders 同序（目录名本地化自然序）——演示态的目录树就是真实实例会呈现的顺序
// G（信息一致性）：计数口径与服务端 folderTree 同一契约——非私密可见时排除私密书签
// （真实端 GET /folders/tree 按 X-MF-Private 决定计数是否含私密；演示态此前恒含，
//  树「全部书签 41」与列表「共 38 条」口径分裂正是 41/38 复现线索的根源）
export function folderTree(hidePrivate: boolean): FolderTreeNode[] {
    const visible = (b: DemoBookmark): boolean => !b.materialized && (!hidePrivate || b.is_private !== 1)
    return sortFoldersByName(db.folders).map(f => {
        const own = db.bookmarks.filter(b => visible(b as DemoBookmark) && b.folder_id === f.id).length
        // 子树 totalCount：父目录聚拢全部后代
        const ids = new Set<string>([f.id])
        let grew = true
        while (grew) {
            grew = false
            for (const x of db.folders) {
                if (x.parent_id && ids.has(x.parent_id) && !ids.has(x.id)) {
                    ids.add(x.id)
                    grew = true
                }
            }
        }
        return {
            ...f,
            directCount: own,
            totalCount: db.bookmarks.filter(b => ids.has(b.folder_id) && visible(b as DemoBookmark)).length,
        }
    })
}

export function buildLinkReport(): LinkCheckReport {
    const dead = db.bookmarks.filter(b => b.status === 'dead')
    const suspect = db.bookmarks.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403'))
    const checked = db.bookmarks.filter(b => b.status !== 'archived').length
    return {
        id: nid('rpt'),
        created_at: now(),
        findings: {
            checked,
            dead: dead.length,
            suspect: suspect.length,
            normal: checked - dead.length - suspect.length,
            results: [
                ...dead.map(b => ({
                    id: b.id,
                    url: b.url_canonical,
                    title: b.title,
                    verdict: 'dead' as const,
                    detail: cacheFail(b) ?? '探测失败',
                })),
                ...suspect.map(b => ({
                    id: b.id,
                    url: b.url_canonical,
                    title: b.title,
                    verdict: 'suspect' as const,
                    detail: cacheFail(b) ?? '403（反爬拦截）',
                })),
            ],
        },
    }
}

// ---------- 规则引擎式的收纳盒 / 整理建议 ----------
export const MOVE_RULES: Array<[RegExp, string]> = [
    [/rust|typescript|css|react|vue|node|前端|docker|k8s|nginx|postgres|算法|程序/i, 'f-dev'],
    [/设计|配色|figma|dribbble|ui/i, 'f-design'],
    [/读书|笔记|essay|周刊|程序员/i, 'f-read'],
    [/电影|豆瓣|bilibili|b 站|剧|影/i, 'f-media'],
    [/课程|教程|学习|指南|速查|cheatsheet/i, 'f-learn'],
    [/面馆|探店|购票|发布会|生活/i, 'f-life'],
]

export function suggestFolder(b: Bookmark): string {
    for (const [re, fid] of MOVE_RULES) if (re.test(b.title) || re.test(b.url_canonical)) return fid
    return 'f-read'
}

export const fname = (id: string): string => db.folders.find(f => f.id === id)?.name ?? id

export function applyMoves(
    items: Array<{ id: string; to: string }>,
    kind: string,
    createdFolders: string[] = [],
): MockVersion {
    const moves = items.map(({ id, to }) => {
        const b = db.bookmarks.find(x => x.id === id)!
        const from = b.folder_id
        b.folder_id = to
        return { id, from }
    })
    const v: MockVersion = {
        id: nid('ver'),
        session_id: null,
        kind,
        reverted: 0,
        created_at: now(),
        actionCount: moves.length,
        moves,
        createdFolders,
    }
    db.versions.unshift(v)
    return v
}

export function addVersion(kind: string, actionCount: number): void {
    db.versions.unshift({
        id: nid('ver'),
        session_id: null,
        kind,
        reverted: 0,
        created_at: now(),
        actionCount,
        moves: [],
    })
}

/**
 * 重复书签建议（演示态）：每次调用按当前书签现算——与服务端 GET /maintenance/duplicates 同语义（D109）。
 * 此前这里是「合并后手动重建的快照」，恰好掩盖了真实服务端快照永不更新的缺陷。
 * 保留方 = 收藏最早的一条（同刻按 id 决胜），与服务端规则一致。
 */
export function dupSuggestions(): DupView['suggestions'] {
    const byKey = new Map<string, string[]>()
    for (const b of db.bookmarks) {
        const key = b.url_canonical.replace(/\/$/, '').toLowerCase()
        byKey.set(key, [...(byKey.get(key) ?? []), b.id])
    }
    const groups: DupSuggestion[] = []
    for (const ids of byKey.values()) {
        if (ids.length < 2) continue
        const sorted = ids
            .map(id => db.bookmarks.find(b => b.id === id)!)
            .sort((a, b) => a.added_at.localeCompare(b.added_at) || a.id.localeCompare(b.id))
        const keep = sorted[0]!
        groups.push({
            keep: keep.id,
            title: keep.title,
            dupes: sorted.slice(1).map(b => b.id),
            items: sorted.map(b => ({
                id: b.id,
                title: b.title,
                url: b.url_canonical,
                added_at: b.added_at,
                isKeep: b.id === keep.id,
            })),
        })
    }
    return groups
}

export const privateVisibleIn = (ctx: MockCtx): boolean =>
    Object.entries(ctx.headers ?? {}).some(([k, v]) => k.toLowerCase() === 'x-mf-private' && v === '1')

export const subtreeIds = (folderId: string): Set<string> => {
    const ids = new Set<string>([folderId])
    let grew = true
    while (grew) {
        grew = false
        for (const f of db.folders) {
            if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
                ids.add(f.id)
                grew = true
            }
        }
    }
    return ids
}

/**
 * D170 parity：公开范围求值——与服务端 store.navItemsInScope 同口径。指定目录 = 选中目录的子树；
 * 全部目录 = 不限目录，再剔除收纳盒 / 「私人收藏」/ 排除目录的子树；私密与归档永不公开。
 * 范围统计（navScopeStats）与发布前预览渲染（/nav/preview，D171）共用这一份。
 */
export function navScopeItems(scope: {
    scopeMode?: string
    folderIds?: string[]
    excludeFolderIds?: string[]
}): DemoBookmark[] {
    const custom = scope.scopeMode !== 'all'
    const scopeFolders = new Set((custom ? scope.folderIds ?? [] : []).flatMap(id => [...subtreeIds(id)]))
    const hidden = new Set<string>()
    const hideSubtree = (folderId: string) => {
        for (const id of subtreeIds(folderId)) hidden.add(id)
    }
    for (const f of db.folders) if (f.is_system_inbox === 1) hideSubtree(f.id)
    if (!custom) {
        for (const f of db.folders) if (f.name === PRIVATE_FOLDER_NAME) hideSubtree(f.id)
        for (const id of scope.excludeFolderIds ?? []) hideSubtree(id)
    }
    return db.bookmarks.filter(
        b => !(b as DemoBookmark).materialized && !hidden.has(b.folder_id) && (!custom || scopeFolders.has(b.folder_id)) && b.is_private !== 1 && b.status !== 'archived',
    )
}

export function navScopeFolders(scope: { scopeMode?: string; folderIds?: string[] }, items: DemoBookmark[]) {
    return navFolders(db.folders, items.filter(i => isHttpUrl(i.url_raw)), {
        mode: scope.scopeMode === 'all' ? 'all' : 'custom',
        folderIds: scope.folderIds ?? [],
    })
}

/** D170 parity：公开范围统计（发布计数与 /nav/scope/preview 共用，预览的数才对得上发布结果） */
export function navScopeStats(scope: {
    scopeMode?: string
    folderIds?: string[]
    excludeFolderIds?: string[]
}): NavScopePreview {
    const items = navScopeItems(scope)
    const groups = navScopeFolders(scope, items)
    let sensitiveCount = 0
    for (const b of items) {
        if (isSensitiveContent(b.url_canonical, b.title, { words: db.sensitiveWords })) sensitiveCount++
    }
    return { itemCount: items.length, groupCount: groups.length, sensitiveCount }
}

export function hostOf(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return url
    }
}
