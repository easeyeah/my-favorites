/**
 * 统计与埋点：事件上报 / 汇总、库概览（/stats）、存储用量（/stats/storage）。
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import type { RouteContext } from './context'

/** 递归目录大小（MB，1 位小数）；目录不存在返回 0。 */
function dirMb(dir: string): number {
    let bytes = 0
    const walk = (p: string): void => {
        let entries: string[]
        try {
            entries = readdirSync(p)
        } catch {
            return
        }
        for (const name of entries) {
            const full = join(p, name)
            try {
                const s = statSync(full)
                if (s.isDirectory()) walk(full)
                else bytes += s.size
            } catch {
                // 并发删除/权限问题：跳过该文件，不让统计接口 500
            }
        }
    }
    walk(dir)
    return Math.round((bytes / 1024 / 1024) * 10) / 10
}

export function mountStats(api: Hono, ctx: RouteContext): void {
    const { store, dataDir } = ctx
    const dbMb = (): number => {
        let bytes = 0
        const add = (file: string): void => {
            try {
                bytes += statSync(file).size
            } catch {
                /* 不存在 */
            }
        }
        for (const suffix of ['my-favorites.db', 'my-favorites.db-wal', 'my-favorites.db-shm']) {
            add(join(dataDir, suffix))
        }
        let userIds: string[] = []
        try {
            userIds = readdirSync(join(dataDir, 'users'))
        } catch {
            /* 无多用户目录 */
        }
        for (const uid of userIds) {
            for (const suffix of ['my-favorites.db', 'my-favorites.db-wal', 'my-favorites.db-shm']) {
                add(join(dataDir, 'users', uid, suffix))
            }
        }
        return Math.round((bytes / 1024 / 1024) * 10) / 10
    }

    // ---------- 埋点 ----------
    api.post('/analytics/events', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            events?: Array<{ name: string; props?: unknown }>
        }
        if (!Array.isArray(body.events)) return c.json({ error: 'invalid_request' }, 400)
        const recorded = store.recordEvents(body.events)
        return c.json({ recorded })
    })

    api.get('/analytics/summary', c => {
        const names = [
            'bookmark_saved',
            'install',
            'import_completed',
            'stage1_result_viewed',
            'diff_accepted', // 旧确认流事件（D27 前历史数据，仅保留统计）
            'organize_applied', // D27：整理直接生效（替代 diff_accepted）
            'nav_generated',
            'ntp_enabled',
            'inbox_auto_sorted',
            'snapshot_created',
            'weekly_report_clicked',
        ]
        // D135：一次 GROUP BY（此前 11 个名字各发一条 COUNT = 11 次全表扫描）
        return c.json(store.countEventsGrouped(names))
    })

    // ---------- stats ----------
    api.get('/stats', c => {
        const counts = store.countBookmarks()
        return c.json({
            ...counts,
            folders: store.listFolders().length,
            navSites: store.navSites().length,
        })
    })

    // D127：设置页存储卡此前只有 mock。真实口径 = 实例级目录大小（多用户共享一个 DATA_DIR）。
    api.get('/stats/storage', c => {
        const sqlite = dbMb()
        const snapshotsMb = dirMb(join(dataDir, 'snapshots'))
        const iconsMb = Math.round((dirMb(join(dataDir, 'favicons')) + dirMb(join(dataDir, 'icons'))) * 10) / 10
        const backupsMb = dirMb(join(dataDir, 'backups'))
        return c.json({
            sqliteMb: sqlite,
            snapshotsMb,
            iconsMb,
            backupsMb,
            totalMb: Math.round((sqlite + snapshotsMb + iconsMb + backupsMb) * 10) / 10,
        })
    })
}
