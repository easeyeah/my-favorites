import { type DemoBookmark, cacheFail, db, type MockCtx } from '../db'
import { dupSuggestions, subtreeIds } from '../helpers'

const suspectRow = (b: { status: string } & Parameters<typeof cacheFail>[0]) =>
    b.status === 'suspect' || (b.status === 'normal' && Boolean(cacheFail(b)?.startsWith('403')))

export function handleMaintenance(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && seg[0] === 'maintenance' && seg[1] === 'report' && seg[2] === 'latest') {
        // D109：duplicate_scan 报告快照已退役（真实服务端 410）——演示态同样不提供，避免照着 mock 写出读快照的页面
        return ctx.query.get('type') === 'link_check' ? db.lastLink : undefined
    }

    // D109 重复书签实时视图：每次请求现算（与「合并全部」同源）
    if (method === 'GET' && path === '/maintenance/duplicates') {
        const suggestions = dupSuggestions()
        return { groups: suggestions.length, suggestions }
    }

    // D108 / D246：失效页实时摘要。folderId = 目录子树，与检测、列表、一键归档同口径。
    if (method === 'GET' && path === '/maintenance/links/summary') {
        const fid = ctx.query.get('folderId')
        const ids = fid ? subtreeIds(fid) : null
        const scope = db.bookmarks.filter(
            b => !(b as DemoBookmark).materialized && (!ids || ids.has(b.folder_id)),
        )
        return {
            dead: scope.filter(b => b.status === 'dead').length,
            suspect: scope.filter(suspectRow).length,
            lastCheck: db.lastLink
                ? { at: db.lastLink.created_at, checked: db.lastLink.findings.checked }
                : null,
            scopeChecked: Boolean(db.lastLink) || scope.some(b => Boolean(b.last_checked_at)),
        }
    }
    return undefined
}
