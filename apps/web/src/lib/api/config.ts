import { canonicalServiceOrigin, sameServiceOrigin, tokenForServiceOrigin } from '@mf/shared'
import type { AdminConfig } from './types'
import { clearCapabilityCache } from '../capabilities'

const CONFIG_KEY = 'mf-admin-config'
const TOKEN_KEY = 'mf-admin-token'
const SERVERS_KEY = 'mf-servers'
const TOKENS_KEY = 'mf-tokens'
const PRIVATE_VISIBLE_STORAGE_KEY = 'mf-show-private'
const CLIENT_ID_KEY = 'mf-client-id'

export const SESSION_KEYS = [CONFIG_KEY, TOKEN_KEY, TOKENS_KEY, PRIVATE_VISIBLE_STORAGE_KEY]

/** 本浏览器稳定标识。退出登录后仍保留，再次登录时替换本机旧会话。 */
export function clientId(): string {
    try {
        const saved = localStorage.getItem(CLIENT_ID_KEY)
        if (saved && /^[A-Za-z0-9._:-]{8,80}$/.test(saved)) return saved
        const id = crypto.randomUUID()
        localStorage.setItem(CLIENT_ID_KEY, id)
        return id
    } catch {
        return crypto.randomUUID()
    }
}

export function clientHeaders(): Record<string, string> {
    return { 'X-MF-Device': clientId() }
}

export function defaultServerUrl(): string {
    if (typeof location === 'undefined') return 'http://127.0.0.1:3000'
    if (location.protocol.startsWith('http')) return canonicalServiceOrigin(location.origin)
    return 'http://127.0.0.1:3000'
}

export function loadConfig(): AdminConfig {
    let saved: Partial<AdminConfig> = {}
    try {
        saved = JSON.parse(localStorage.getItem(CONFIG_KEY) ?? '{}') as Partial<AdminConfig>
    } catch {
        // Ignore malformed local configuration and fall back to defaults.
    }
    const token =
        localStorage.getItem(TOKEN_KEY) ??
        sessionStorage.getItem(TOKEN_KEY) ??
        tokenFor(saved.serverUrl ?? defaultServerUrl())
    return {
        serverUrl: canonicalServiceOrigin(saved.serverUrl ?? defaultServerUrl()),
        token,
    }
}

export function saveServerUrl(serverUrl: string): void {
    clearCapabilityCache()
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ serverUrl: canonicalServiceOrigin(serverUrl) }))
}

export function loadServerList(): string[] {
    try {
        const list = JSON.parse(localStorage.getItem(SERVERS_KEY) ?? '[]') as string[]
        if (!Array.isArray(list)) return []
        const seen = new Set<string>()
        const next: string[] = []
        for (const item of list) {
            if (typeof item !== 'string' || !item) continue
            const url = canonicalServiceOrigin(item)
            if (seen.has(url)) continue
            seen.add(url)
            next.push(url)
        }
        return next
    } catch {
        return []
    }
}

export function saveServerList(urls: string[]): void {
    const seen = new Set<string>()
    const next: string[] = []
    for (const item of urls) {
        const url = canonicalServiceOrigin(item)
        if (!url || seen.has(url)) continue
        seen.add(url)
        next.push(url)
    }
    localStorage.setItem(SERVERS_KEY, JSON.stringify(next))
}

export function tokenFor(serverUrl: string): string {
    try {
        const map = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? '{}') as Record<string, string>
        return tokenForServiceOrigin(map, serverUrl)
    } catch {
        return ''
    }
}

export function rememberTokenFor(serverUrl: string, token: string): void {
    let map: Record<string, string> = {}
    try {
        map = JSON.parse(localStorage.getItem(TOKENS_KEY) ?? '{}') as Record<string, string>
    } catch {
        // Ignore malformed token storage.
    }
    const key = canonicalServiceOrigin(serverUrl)
    for (const existing of Object.keys(map)) {
        if (sameServiceOrigin(existing, key)) delete map[existing]
    }
    if (token) map[key] = token
    localStorage.setItem(TOKENS_KEY, JSON.stringify(map))
}

export function storeToken(token: string, remember: boolean, serverUrl?: string): void {
    // D214：实例或账号切换时清空旧能力缓存，避免旧服务特权被新连接复用
    clearCapabilityCache()
    sessionStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(TOKEN_KEY)
    if (serverUrl) rememberTokenFor(serverUrl, token)
    if (!token) return
    ;(remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token)
}

export function loadPrivateVisible(): boolean {
    try {
        return localStorage.getItem(PRIVATE_VISIBLE_STORAGE_KEY) === '1'
    } catch {
        return false
    }
}

export function savePrivateVisible(v: boolean): void {
    try {
        localStorage.setItem(PRIVATE_VISIBLE_STORAGE_KEY, v ? '1' : '0')
    } catch {
        // Visibility remains session-local if storage is unavailable.
    }
    // D173：版本详情等跨面消费方立即丢弃过时敏感内容（同页 storage 事件不触发）
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mf:private-visible-changed', { detail: { visible: v } }))
    }
}
