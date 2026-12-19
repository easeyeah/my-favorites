/**
 * 统计与埋点：事件上报 / 汇总、库概览（/stats）、存储用量（/stats/storage）。
 */
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Hono } from 'hono'
import type { StorageStats } from '@mf/shared'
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

    // 埋点接口已迁移到 routes/analytics.ts（D213：授权、版本化契约与旧兼容拆分）
    // ---------- stats ----------
    api.get('/stats', c => {
        const counts = store.countBookmarks()
        return c.json({
            ...counts,
            folders: store.listFolders().length,
            navSites: store.navSites().length,
        })
    })

    api.get('/stats/storage', c => {
        if (ctx.policy.isCloud) {
            const snapshotBytes = store.snapshotUsageBytes()
            const snapshotsMb = Math.round((snapshotBytes / 1_000_000) * 10) / 10
            const stats: StorageStats = {
                scope: 'account', snapshotBytes, snapshotsMb, sqliteMb: 0, iconsMb: 0, backupsMb: 0, totalMb: snapshotsMb,
            }
            return c.json(stats)
        }
        // 自部署沿用 D127 实例磁盘口径。
        const sqlite = dbMb()
        const snapshotsMb = dirMb(join(dataDir, 'snapshots'))
        const iconsMb = Math.round((dirMb(join(dataDir, 'favicons')) + dirMb(join(dataDir, 'icons'))) * 10) / 10
        const backupsMb = dirMb(join(dataDir, 'backups'))
        return c.json({
            scope: 'instance',
            sqliteMb: sqlite,
            snapshotsMb,
            iconsMb,
            backupsMb,
            totalMb: Math.round((sqlite + snapshotsMb + iconsMb + backupsMb) * 10) / 10,
        } satisfies StorageStats)
    })
}
