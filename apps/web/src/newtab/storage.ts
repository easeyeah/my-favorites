import { api as request, loadConfig } from '@/lib/api'

export const storage = {
    async get(keys: string[]): Promise<Record<string, unknown>> {
        return Object.fromEntries(keys.map(key => {
            try {
                return [key, JSON.parse(localStorage.getItem('mf-start-' + key) ?? 'null')]
            } catch {
                console.warn('起始页设置读取失败', key)
                return [key, null]
            }
        }))
    },
    async set(values: Record<string, unknown>) {
        for (const [key, value] of Object.entries(values)) {
            try {
                localStorage.setItem('mf-start-' + key, JSON.stringify(value))
            } catch {
                console.warn('起始页设置未保存', key)
            }
        }
    },
}

export async function api<T>(path: string, init?: RequestInit, current?: () => boolean) {
    if (current && !current()) throw new Error('session_changed')
    return request<T>(loadConfig(), path, init)
}
