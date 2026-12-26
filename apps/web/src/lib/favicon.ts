/**
 * 站点图标解析器（SiteIcon 异步回填通道）
 *
 * 三层缓存（D60 连接闸仍生效）：
 *  1. 进程内存 Map（同 URL 同会话零重复请求）
 *  2. localStorage 按 host 持久化（刷新后仍秒开，避免列表每次重新转圈）
 *  3. GET /api/favicon → 服务端抓取并写入 bookmarks.favicon_url
 *
 * 失败/隐私拦截缓存为 null（内存 + 本机负缓存）；服务端另有 24h host 负缓存。
 * 并发闸：全局最多 2 个在途，装饰资源不饿死数据请求。
 */
import { apiCall, loadConfig } from './api'

const memory = new Map<string, Promise<string | null>>()

const MAX_CONCURRENT = 2
let active = 0
const waiters: Array<() => void> = []

const STORAGE_KEY = 'mfFaviconHostCache.v1'
const MAX_DURABLE_ENTRIES = 200
/** 单条写入上限：过大的 data URL 只留内存，避免撑爆 localStorage */
const MAX_DURABLE_VALUE_CHARS = 48_000
const NEGATIVE_TTL_MS = 24 * 60 * 60 * 1000
const POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000

type DurableEntry = { v: string | null; at: number }

function hostOf(url: string): string | null {
    try {
        const u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
        return u.host.toLowerCase()
    } catch {
        return null
    }
}

function readStore(): Record<string, DurableEntry> {
    try {
        const raw = localStorage.getItem(STORAGE_KEY)
        if (!raw) return {}
        const parsed = JSON.parse(raw) as Record<string, DurableEntry>
        return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
        return {}
    }
}

function writeStore(map: Record<string, DurableEntry>): void {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
    } catch {
        /* quota / 隐私模式：忽略，仍靠内存与服务端 */
    }
}

function prune(map: Record<string, DurableEntry>): Record<string, DurableEntry> {
    const now = Date.now()
    const entries = Object.entries(map).filter(([, e]) => {
        if (!e || typeof e.at !== 'number') return false
        const ttl = e.v == null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS
        return now - e.at < ttl
    })
    entries.sort((a, b) => b[1].at - a[1].at)
    return Object.fromEntries(entries.slice(0, MAX_DURABLE_ENTRIES))
}

function readDurable(url: string): { hit: boolean; value: string | null } {
    const host = hostOf(url)
    if (!host) return { hit: false, value: null }
    const entry = readStore()[host]
    if (!entry) return { hit: false, value: null }
    const ttl = entry.v == null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS
    if (Date.now() - entry.at >= ttl) return { hit: false, value: null }
    return { hit: true, value: entry.v }
}

function writeDurable(url: string, value: string | null): void {
    const host = hostOf(url)
    if (!host) return
    if (value != null && (!/^data:image\//i.test(value) || value.length > MAX_DURABLE_VALUE_CHARS)) return
    const map = prune(readStore())
    map[host] = { v: value, at: Date.now() }
    writeStore(map)
}

/** 同步窥视正缓存：供 SiteIcon 首帧直接出图，避免字母块闪一下 */
export function peekCachedSiteIcon(url: string | undefined | null): string | null {
    if (!url) return null
    const d = readDurable(url)
    return d.hit && d.value && /^data:image\//i.test(d.value) ? d.value : null
}

/** 列表已带回 favicon_url 时写入本机，刷新后同 host 秒开 */
export function rememberSiteIcon(url: string | undefined | null, faviconUrl: string | null | undefined): void {
    if (!url || !faviconUrl || !/^data:image\//i.test(faviconUrl)) return
    memory.set(url, Promise.resolve(faviconUrl))
    writeDurable(url, faviconUrl)
}

function acquireSlot(): Promise<void> {
    if (active < MAX_CONCURRENT) {
        active++
        return Promise.resolve()
    }
    return new Promise(resolve => {
        waiters.push(() => {
            active++
            resolve()
        })
    })
}

function releaseSlot(): void {
    active--
    waiters.shift()?.()
}

function warmServer(url: string): void {
    void apiCall<{ favicon_url: string | null }>(
        loadConfig(),
        `/favicon?url=${encodeURIComponent(url)}`,
        undefined,
        20_000,
    ).catch(() => null)
}

export function resolveSiteIcon(url: string): Promise<string | null> {
    let p = memory.get(url)
    if (p) return p

    const durable = readDurable(url)
    if (durable.hit && (durable.value == null || /^data:image\//i.test(durable.value))) {
        p = Promise.resolve(durable.value)
        memory.set(url, p)
        // 本机正缓存命中：后台暖服务端入库，不占并发闸、不挡 UI
        if (durable.value) warmServer(url)
        return p
    }

    p = acquireSlot()
        .then(() =>
            apiCall<{ favicon_url: string | null }>(
                loadConfig(),
                `/favicon?url=${encodeURIComponent(url)}`,
                undefined,
                20_000,
            ),
        )
        .then(r => {
            const icon = r.favicon_url && /^data:image\//i.test(r.favicon_url) ? r.favicon_url : null
            writeDurable(url, icon)
            return icon
        })
        .catch(() => {
            writeDurable(url, null)
            return null
        })
        .finally(releaseSlot)
    memory.set(url, p)
    return p
}

/** 测试用：清空内存与本机缓存 */
export function resetSiteIconCachesForTests(): void {
    memory.clear()
    try {
        localStorage.removeItem(STORAGE_KEY)
    } catch {
        /* ignore */
    }
}
