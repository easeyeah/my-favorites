import { type DemoBookmark, cacheFail, db, now, type MockCtx } from '../db'
import { dupSuggestions } from '../helpers'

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

    // D108：失效页实时摘要（演示态由内存库实时派生——与真实服务端「数字取实时、报告只说明上次检了多少」同口径）。
    // G：folderId = 直属书签（真实端 countInvalid `folder_id = ?` 同口径），子树聚合计数只存在于树的 totalCount
    if (method === 'GET' && path === '/maintenance/links/summary') {
        const fid = ctx.query.get('folderId')
        const scope = db.bookmarks.filter(
            b => !(b as DemoBookmark).materialized && (!fid || b.folder_id === fid),
        )
        return {
            dead: scope.filter(b => b.status === 'dead').length,
            suspect: scope.filter(b => b.status === 'normal' && cacheFail(b)?.startsWith('403')).length,
            lastCheck: {
                at: new Date(Date.now() - 2 * 86_400_000).toISOString(),
                checked: db.bookmarks.filter(b => b.status !== 'archived').length,
            },
            archiveCandidates: [],
        }
    }
    return undefined
}
