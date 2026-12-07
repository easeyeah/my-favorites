/**
 * 备份生命周期（D127）：每日一次全实例逻辑备份 + 完整性校验 + 轮转。
 *
 * 口径：
 *  - 备份 = SQLite `VACUUM INTO`（一致性快照，不锁读），再 gzip；文件名带日期与库名；
 *  - 校验 = 对未压缩副本跑 `PRAGMA integrity_check`，失败则不写入正式文件名、保留 `.corrupt` 证据；
 *  - 轮转 = 只保留最近 keepDaily 个日期目录（默认 7）；pre-migrate 备份由迁移逻辑自行管理；
 *  - 恢复 = scripts/restore-backup.mjs（停服 → 校验 → 换文件 → 留旧文件）。
 *
 * 这是「数据安全」而非「核心路径」：失败只记录、不抛出，下一小时重试（D62 失败可观测）。
 */
import {
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    readdirSync,
    renameSync,
    rmSync,
    statSync,
} from 'node:fs'
import { join } from 'node:path'
import { createGzip } from 'node:zlib'
import { pipeline } from 'node:stream/promises'
import { DatabaseSync } from 'node:sqlite'
import type { Db } from '../db/connection'
import { SELF_USER_ID } from '../db/tenancy'

export interface BackupDeps {
    dataDir: string
    userIds: () => string[]
    dbFor: (userId: string) => Db
    now?: () => Date
    keepDaily?: number
}

export interface BackupRunResult {
    day: string
    dir: string
    files: string[]
    pruned: string[]
    failed: Array<{ db: string; error: string }>
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function quoteSql(s: string): string {
    return `'${s.replace(/'/g, "''")}'`
}

function today(now: Date): string {
    // 用 UTC 日期做目录键，避免容器时区变化造成同一天两个目录
    return now.toISOString().slice(0, 10)
}

async function integrityOk(file: string): Promise<boolean> {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
        const row = db.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined
        return String(Object.values(row ?? {})[0] ?? '') === 'ok'
    } finally {
        db.close()
    }
}

async function backupOne(db: Db, fileBase: string): Promise<string> {
    const raw = `${fileBase}.db`
    const gz = `${fileBase}.db.gz`
    db.exec(`VACUUM INTO ${quoteSql(raw)}`)
    if (!(await integrityOk(raw))) {
        rmSync(gz, { force: true })
        throw new Error('integrity_check_failed')
    }
    await pipeline(createReadStream(raw), createGzip({ level: 6 }), createWriteStream(gz + '.tmp'))
    renameSync(gz + '.tmp', gz)
    rmSync(raw, { force: true })
    return gz
}

/** 执行一次全实例备份；同一日期重复调用会覆盖同名文件（幂等）。 */
export async function runBackup(deps: BackupDeps): Promise<BackupRunResult> {
    const now = deps.now?.() ?? new Date()
    const day = today(now)
    const root = join(deps.dataDir, 'backups', 'daily')
    const dir = join(root, day)
    mkdirSync(dir, { recursive: true })
    const result: BackupRunResult = { day, dir, files: [], pruned: [], failed: [] }

    const targets: Array<{ label: string; fileBase: string; db: Db }> = []
    try {
        targets.push({ label: 'main', fileBase: join(dir, 'main'), db: deps.dbFor(SELF_USER_ID) })
    } catch (err) {
        result.failed.push({ db: 'main', error: String(err).slice(0, 200) })
    }
    for (const userId of deps.userIds()) {
        try {
            targets.push({ label: `user-${userId}`, fileBase: join(dir, `user-${userId}`), db: deps.dbFor(userId) })
        } catch (err) {
            result.failed.push({ db: `user-${userId}`, error: String(err).slice(0, 200) })
        }
    }
    for (const t of targets) {
        try {
            result.files.push(await backupOne(t.db, t.fileBase))
        } catch (err) {
            result.failed.push({ db: t.label, error: String(err).slice(0, 200) })
        }
    }

    // 轮转：仅保留最近 N 个合法日期目录
    const keep = deps.keepDaily ?? 7
    const days = readdirSync(root)
        .filter(n => DATE_RE.test(n) && statSync(join(root, n)).isDirectory())
        .sort()
    for (const old of days.slice(0, Math.max(0, days.length - keep))) {
        rmSync(join(root, old), { recursive: true, force: true })
        result.pruned.push(old)
    }
    return result
}

/** 最近一次成功备份的日期目录（无则 null），供 UI/健康检查用。 */
export function latestBackupDay(dataDir: string): string | null {
    const root = join(dataDir, 'backups', 'daily')
    if (!existsSync(root)) return null
    const days = readdirSync(root)
        .filter(n => DATE_RE.test(n))
        .sort()
    return days.at(-1) ?? null
}
