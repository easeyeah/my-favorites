import { AsyncLocalStorage } from 'node:async_hooks'
import type { Registry } from '../db/registry'

// 首次导入权限只在导入请求内生效，不能放宽同账号并行的同步或手工收藏。
const importing = new AsyncLocalStorage<string>()
const firstKey = (userId: string) => 'cloud.firstImportAt.' + userId

export function firstImportAt(registry: Registry, userId: string): string | null {
    return registry.getSetting(firstKey(userId))
}

export function withImportScope<T>(userId: string, path: string, next: () => T): T {
    return /^\/api\/v1\/(bookmarks\/(ingest(\/html)?|reimport\/tasks\/[^/]+\/commit)|import\/json)$/.test(path)
        ? importing.run(userId, next)
        : next()
}

export function isFirstImport(registry: Registry, userId: string): boolean {
    return importing.getStore() === userId && !firstImportAt(registry, userId)
}

export function recordFirstImport(registry: Registry, count: number): void {
    const userId = importing.getStore()
    if (userId && count > 0) registry.setSettingOnce(firstKey(userId), new Date().toISOString())
}
