import { isMock, mockServerInfo } from '../mock'
import { rememberCapabilitiesHealth } from '../capabilities'
import { ApiError, api, apiUrl } from './client'
import { clientHeaders, clientId } from './config'
import type { AdminConfig, AuthIdentity, HealthInfo } from './types'

async function rootPost<T>(
    cfg: AdminConfig,
    path: string,
    body: unknown,
    extraHeaders?: Record<string, string>,
): Promise<T> {
    if (isMock()) {
        // D139：mock 重后端动态加载
        const { mockRootPost } = await import('../mock/backend')
        const json = mockRootPost(path, body) as Record<string, unknown>
        if (json && typeof json.error === 'string') {
            const err = new ApiError(400, path, json.error)
            ;(err as ApiError & { payload?: Record<string, unknown> }).payload = json
            throw err
        }
        return json as T
    }
    const res = await fetch(apiUrl(cfg, path), {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', ...clientHeaders(), ...extraHeaders },
        body: JSON.stringify(
            body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as object), clientId: clientId() } : body,
        ),
    })
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
        const err = new ApiError(res.status, path, String(json.error ?? `HTTP ${res.status}`))
        ;(err as ApiError & { payload?: Record<string, unknown> }).payload = json
        throw err
    }
    return json as T
}

export async function probeHealth(serverUrl: string): Promise<HealthInfo | null> {
    if (isMock()) return mockServerInfo()
    try {
        const res = await fetch(`${serverUrl.replace(/\/$/, '')}/healthz`, {
            signal: AbortSignal.timeout(5000),
            redirect: 'error',
            cache: 'no-store',
        })
        if (!res.ok) return null
        const info = (await res.json()) as HealthInfo
        if (info?.ok !== true) return null
        rememberCapabilitiesHealth(serverUrl, info)
        return info
    } catch {
        return null
    }
}

export const auth = {
    login: (cfg: AdminConfig, password: string, label: string) =>
        rootPost<{ token: string; tokenId: string }>(cfg, '/auth/login', { password, label }),
    loginAccount: (cfg: AdminConfig, username: string, password: string, label: string) =>
        rootPost<{ token: string; tokenId: string; username?: string; displayName?: string | null }>(
            cfg,
            '/auth/login',
            { username, password, label },
        ),
    register: (cfg: AdminConfig, username: string, password: string, label: string, setupToken?: string) =>
        rootPost<{ token: string; tokenId: string; username?: string; displayName?: string | null }>(
            cfg,
            '/auth/register',
            { username, password, label },
            setupToken ? { 'x-mf-setup-token': setupToken } : undefined,
        ),
    me: (cfg: AdminConfig) => api<AuthIdentity>(cfg, '/auth/me'),
    changePassword: (cfg: AdminConfig, oldPassword: string, newPassword: string) =>
        api<{ changed: boolean }>(cfg, '/auth/password', {
            method: 'POST',
            body: JSON.stringify({ oldPassword, newPassword }),
        }),
    setup: (cfg: AdminConfig, password: string, setupToken: string) =>
        rootPost<{ token?: string }>(cfg, '/api/v1/admin/setup', { password }, { 'x-mf-setup-token': setupToken }),
}

export async function probeAuthorized(cfg: AdminConfig): Promise<'authed' | 'unauthorized' | 'offline'> {
    if (isMock()) return 'authed'
    try {
        const res = await fetch(apiUrl(cfg, '/api/v1/stats'), {
            signal: AbortSignal.timeout(5000),
            headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...clientHeaders() },
        })
        return res.ok ? 'authed' : 'unauthorized'
    } catch {
        return 'offline'
    }
}
