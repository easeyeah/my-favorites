import { mockDeploymentView } from '../../mock-mode'
import type { HealthReport, Stats } from '../../api'
import { type DemoBookmark, d, demoFavicon, db, nid, type MockCtx } from '../db'
import { dupSuggestions } from '../helpers'

export function handleMisc(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // ---------- GET ----------
    if (method === 'GET' && path === '/stats') {
        const s: Stats = {
            // 首页「共 N 条书签」= 全库口径：含私密与已归档（真实端 countBookmarks 只排软归档与已转资料）；
            // 书签库默认视图不含私密，两处范围不同——文案各自明示，不硬编码任何数值
            total: db.bookmarks.filter(b => !(b as DemoBookmark).materialized).length,
            dead: db.bookmarks.filter(b => b.status === 'dead').length,
            suspect: 0,
            // G parity：真实端 stats.folders = listFolders().length（含系统收纳盒），演示态此前漏计
            folders: db.folders.length,
            navSites: db.sites.filter(x => x.published === 1).length,
        }
        return s
    }

    if (method === 'GET' && path === '/health-report') {
        const r: HealthReport = {
            dead: db.bookmarks.filter(b => b.status === 'dead').length,
            suspect: 0,
            duplicates: dupSuggestions().length,
            stale: 12,
            oldestBookmark: d(2400),
            snapshotUsageMb: 86,
        }
        return r
    }

    if (method === 'GET' && path === '/favicon') {
        // 演示模式不出网：按域名生成确定性品牌色字母图标，模拟服务端"抓取原始 favicon 并入库"
        const url = ctx.query.get('url') ?? ''
        let host = ''
        try {
            host = new URL(url).hostname
        } catch {
            return { favicon_url: null }
        }
        if (db.privacy.some(p => host.endsWith(p.replace(/^\*/, '.')))) return { favicon_url: null }
        const sameHost = db.bookmarks.filter(b => {
            try {
                return new URL(b.url_canonical).hostname === host
            } catch {
                return false
            }
        })
        const cached = sameHost.find(b => b.favicon_url && /^data:image\//i.test(b.favicon_url))?.favicon_url
        const icon = cached ?? demoFavicon(host)
        for (const row of sameHost) {
            if (!row.favicon_url || !/^data:image\//i.test(row.favicon_url)) row.favicon_url = icon
        }
        return { favicon_url: icon }
    }

    if (method === 'GET' && path === '/stats/storage') {
        const marks = db.bookmarks.length
        const sqliteMb = +(0.4 + marks * 0.02).toFixed(1)
        const snapshotsMb = +(db.bookmarks.filter(b => b.status !== 'archived').length * 0.35).toFixed(1)
        if (mockDeploymentView() !== 'selfhosted')
            return { scope: 'account', snapshotBytes: Math.round(snapshotsMb * 1_000_000),
                snapshotsMb, totalMb: snapshotsMb, sqliteMb: 0, iconsMb: 0, backupsMb: 0 }
        const iconsMb = +(marks * 0.015).toFixed(2)
        const backupsMb = 12.5
        const totalMb = +(sqliteMb + snapshotsMb + iconsMb + backupsMb).toFixed(1)
        return { scope: 'instance', sqliteMb, snapshotsMb, iconsMb, backupsMb, totalMb }
    }

    if (method === 'GET' && path === '/snapshots' && ctx.query.get('bookmarkId')) {
        return {
            snapshots: [
                {
                    id: nid('snap'),
                    created_at: new Date().toISOString(),
                    size: 2.1 * 1024 * 1024,
                    via: 'extension_capture',
                },
            ],
        }
    }
    return undefined
}
