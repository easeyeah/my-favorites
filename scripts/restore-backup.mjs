#!/usr/bin/env node
/**
 * 从 daily 备份恢复整个实例（D127）。
 *
 * 用法：node scripts/restore-backup.mjs <备份日期目录> <DATA_DIR> [--force]
 * 例：  node scripts/restore-backup.mjs /data/backups/daily/2026-12-06 /data --force
 *
 * 安全流程：先解压到临时目录 → 对每个库跑 integrity_check → 通过后才替换；
 * 原库改名为 *.pre-restore-<ts> 保留，不直接删除。要求先停服（脚本不探测进程）。
 */
import {
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const [src, dataDir] = process.argv.slice(2)
const force = process.argv.includes('--force')
if (!src || !dataDir) {
    console.error('用法: node scripts/restore-backup.mjs <备份目录> <DATA_DIR> [--force]')
    process.exit(2)
}
if (!existsSync(src)) {
    console.error(`备份目录不存在: ${src}`)
    process.exit(2)
}
if (!force) {
    console.error('恢复会覆盖现有数据库。确认已停服并加 --force 重跑。')
    process.exit(2)
}

const files = readdirSync(src).filter(f => f.endsWith('.db.gz'))
if (files.length === 0) {
    console.error('备份目录里没有 .db.gz 文件')
    process.exit(2)
}

const tmp = mkdtempSync(join(tmpdir(), 'mf-restore-'))
const mapping = []
try {
    for (const f of files) {
        const raw = join(tmp, basename(f, '.gz'))
        const buf = gunzipSync(readFileSync(join(src, f)))
        writeFileSync(raw, buf)
        const db = new DatabaseSync(raw, { readOnly: true })
        const row = db.prepare('PRAGMA integrity_check').get()
        db.close()
        const verdict = String(Object.values(row ?? {})[0] ?? '')
        if (verdict !== 'ok') throw new Error(`${f}: integrity_check=${verdict}`)
        if (f === 'main.db.gz') mapping.push({ raw, dest: join(dataDir, 'my-favorites.db') })
        else if (f.startsWith('user-') && f.endsWith('.db.gz')) {
            const uid = f.slice('user-'.length, -'.db.gz'.length)
            mapping.push({ raw, dest: join(dataDir, 'users', uid, 'my-favorites.db') })
        }
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    for (const { raw, dest } of mapping) {
        mkdirSync(join(dest, '..'), { recursive: true })
        if (existsSync(dest)) renameSync(dest, `${dest}.pre-restore-${stamp}`)
        copyFileSync(raw, dest)
        console.log(`restored ${dest}`)
    }
    console.log(`完成：${mapping.length} 个库，旧库保留为 *.pre-restore-${stamp}`)
} finally {
    rmSync(tmp, { recursive: true, force: true })
}
