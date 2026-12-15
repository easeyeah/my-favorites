/** D151：统一重导编排。暂存与状态归库，备份失败不提交，替换与完成回执同事务。 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { BrowserReimportItem, BrowserReimportPreflight, BrowserReimportTask } from '@mf/shared'
import type { Db } from '../db/connection'
import type { Store } from '../db/store'
import type { Registry } from '../db/registry'
import { currentUserId, runAsUser } from '../db/tenancy'
import { BrowserReimportError } from '../db/reimport-guard'
import { buildUserExport } from './user-export'

export class BrowserReimportService {
    private readonly recovered = new WeakSet<Db>()

    constructor(
        private readonly store: Store,
        private readonly registry: Registry,
        private readonly dataDir: string,
    ) {}

    /** 每个进程/重开的连接仅接管一次；同步提交不会与本进程另一请求交错。 */
    recover(): void {
        const db = this.store.db
        if (this.recovered.has(db)) return
        this.store.recoverBrowserReimports(this.recoverableBackups())
        this.recovered.add(db)
    }

    preflight(): BrowserReimportPreflight {
        this.recover()
        const inventory = this.store.browserReimportInventory()
        return { accountId: currentUserId(), ...inventory, activeTask: this.store.activeBrowserReimport() }
    }

    current(deviceId: string): BrowserReimportTask | null {
        this.recover()
        return this.store.latestBrowserReimport(deviceId)
    }

    get(id: string): BrowserReimportTask {
        this.recover()
        const task = this.store.getBrowserReimport(id)
        if (!task) throw new BrowserReimportError('task_not_found', '该账号没有这次重新导入记录', 404)
        return task
    }

    create(input: Parameters<Store['createBrowserReimport']>[0]): BrowserReimportTask {
        this.recover()
        return this.store.createBrowserReimport(input)
    }

    stage(id: string, offset: number, items: BrowserReimportItem[]): BrowserReimportTask {
        this.recover()
        return this.store.stageBrowserReimport(id, offset, items)
    }

    cancel(id: string): BrowserReimportTask {
        this.recover()
        return this.store.cancelBrowserReimport(id)
    }

    commit(id: string): BrowserReimportTask {
        this.recover()
        const task = this.store.prepareBrowserReimportCommit(id)
        if (task.state === 'completed') return task
        let backup: string | undefined
        try {
            backup = this.saveBackup(task.id)
        } catch (error) {
            this.fail(id, 'backup_failed', '服务器备份失败，原书签库未改动；请检查备份目录权限与可用空间', undefined, error)
        }
        try {
            return this.store.finishBrowserReimport(id, backup!)
        } catch (error) {
            this.fail(id, 'commit_failed', '重新导入事务未完成，原书签库已保留；请刷新后重试，备份仍可下载', backup, error)
        }
    }

    backup(id: string): { file: string; filename: string } {
        const task = this.get(id)
        if (!task.backup) throw new BrowserReimportError('backup_not_ready', '这次操作尚未生成可下载的备份', 404)
        const filename = `pre-reimport-${task.id}.json`
        if (task.backup.filename !== filename) throw new BrowserReimportError('invalid_backup', '备份记录不匹配，请联系管理员', 500)
        const file = path.join(this.backupDir(), filename)
        if (!existsSync(file)) throw new BrowserReimportError('backup_missing', '备份文件已不在服务器，请联系管理员检查备份目录', 404)
        return { file, filename }
    }

    private backupDir(): string {
        // 路径由已鉴权账号和服务器生成的 taskId 决定，客户端不能传路径或读取别人的备份。
        const owner = createHash('sha256').update(currentUserId()).digest('hex')
        return path.join(this.dataDir, 'backups', 'browser-reimport', owner)
    }

    /** 只承认当前账号目录中已原子发布的普通文件；.tmp、目录、符号链接都不是可恢复的备份。 */
    private recoverableBackups(): Record<string, { filename: string; createdAt: string }> {
        const dir = this.backupDir()
        const backups: Record<string, { filename: string; createdAt: string }> = {}
        let files: string[]
        try {
            files = readdirSync(dir)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                console.warn('[browser-reimport] recovery backup scan failed:', String(error))
            }
            return backups // 备份目录不可用也必须释放遗留提交；绝不伪造下载记录或阻塞整个实例启动。
        }
        for (const filename of files) {
            const match = /^pre-reimport-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i.exec(filename)
            if (!match) continue
            try {
                const stat = lstatSync(path.join(dir, filename))
                if (stat.isFile()) backups[match[1]!] = { filename, createdAt: stat.mtime.toISOString() }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    console.warn('[browser-reimport] recovery backup stat failed:', String(error))
                }
            }
        }
        return backups
    }

    private saveBackup(taskId: string): string {
        const dir = this.backupDir()
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const filename = `pre-reimport-${taskId}.json`
        const file = path.join(dir, filename)
        const temporary = path.join(dir, `${taskId}.tmp`)
        const user = this.registry.findUserById(currentUserId())
        const payload = JSON.stringify(buildUserExport(this.store.db, user ?? null))
        // 同账号提交全程同步且只有一个提交者；最终名已存在时绝不覆盖（含断链符号链接）。
        if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('reimport_backup_already_exists')
        const fd = openSync(temporary, 'wx', 0o600)
        try {
            try {
                writeFileSync(fd, payload)
                fsyncSync(fd)
            } finally {
                closeSync(fd)
            }
            if (lstatSync(file, { throwIfNoEntry: false })) throw new Error('reimport_backup_already_exists')
            renameSync(temporary, file) // 只有完整写入、fsync、关闭后的文件才拥有最终 JSON 名称。
            return filename
        } finally {
            // open(wx) 失败不会进入这里；仅清本次创建的临时文件，永不删除既有临时文件/最终备份。
            if (existsSync(temporary)) unlinkSync(temporary)
        }
    }

    private fail(
        id: string,
        code: string,
        hint: string,
        backup: string | undefined,
        cause: unknown,
    ): never {
        console.error(`[browser-reimport] ${code}:`, cause instanceof Error ? cause.message : String(cause))
        this.store.failBrowserReimport(id, code, hint, backup)
        throw new BrowserReimportError(code, hint, 500)
    }
}

/** index 与重启回归共用：任何服务/后台写者启动前，逐账号接管遗留提交并关联已落盘的备份。 */
export function recoverBrowserReimportsAtStartup(store: Store, registry: Registry, dataDir: string): void {
    const service = new BrowserReimportService(store, registry, dataDir)
    for (const uid of registry.listUserIds()) runAsUser(uid, () => service.recover())
}
