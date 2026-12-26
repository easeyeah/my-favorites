import { isMock } from '../mock'
import { clientHeaders, loadPrivateVisible } from './config'
import type { AdminConfig } from './types'

export class ApiError extends Error {
    constructor(
        public status: number,
        public path: string,
        message: string,
    ) {
        super(message)
        this.name = 'ApiError'
    }
}

export function apiUrl(cfg: AdminConfig, path: string): string {
    return `${cfg.serverUrl.replace(/\/$/, '')}${path}`
}

export function privateHeaders(): Record<string, string> {
    return loadPrivateVisible() ? { 'X-MF-Private': '1' } : {}
}

export async function api<T>(
    cfg: AdminConfig,
    path: string,
    init?: RequestInit,
    timeoutMs = 10 * 60_000,
): Promise<T> {
    if (isMock()) {
        // D139：mock 重后端动态加载——生产主 bundle 不含演示代码
        const { mockRequestAsync } = await import('../mock/backend')
        const bodyStr = typeof init?.body === 'string' ? init.body : undefined
        const data = await mockRequestAsync(init?.method ?? 'GET', path, {
            query: new URLSearchParams(path.split('?')[1] ?? ''),
            body: bodyStr ? (JSON.parse(bodyStr) as unknown) : undefined,
            headers: init?.headers as Record<string, string> | undefined,
        })
        if (data === undefined) throw new ApiError(404, path, '演示模式未覆盖该接口')
        return data as T
    }
    let res: Response
    try {
        const timeout = AbortSignal.timeout(timeoutMs)
        res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
            ...init,
            signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
            headers: {
                'content-type': 'application/json',
                ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
                ...clientHeaders(),
                ...(init?.headers as Record<string, string> | undefined),
            },
        })
    } catch (err) {
        if (init?.signal?.aborted) throw err
        throw new ApiError(0, path, err instanceof Error ? err.message : String(err))
    }
    if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; hint?: string }
        throw new ApiError(res.status, path, body.hint ?? body.error ?? `HTTP ${res.status}`)
    }
    return (await res.json()) as T
}

export async function apiDownload(cfg: AdminConfig, path: string): Promise<Blob> {
    if (isMock()) {
        const { mockBlob } = await import('../mock/backend')
        await new Promise(resolve => setTimeout(resolve, 300))
        return mockBlob(path)
    }
    const res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
        signal: AbortSignal.timeout(2 * 60_000),
        headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...clientHeaders() },
    })
    if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string; hint?: string }
        throw new ApiError(res.status, path, err.hint ?? err.error ?? `HTTP ${res.status}`)
    }
    return res.blob()
}

export async function apiRawText(cfg: AdminConfig, path: string, body: string): Promise<unknown> {
    if (isMock()) {
        const { mockRequestAsync } = await import('../mock/backend')
        const data = await mockRequestAsync('POST', path, { query: new URLSearchParams(), html: body })
        if (data === undefined) throw new ApiError(404, path, '演示模式未覆盖该接口')
        return data
    }
    const res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
        method: 'POST',
        signal: AbortSignal.timeout(2 * 60_000),
        headers: {
            'content-type': 'text/html',
            ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
            ...clientHeaders(),
        },
        body,
    })
    if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: string }
        throw new ApiError(res.status, path, json.error ?? `HTTP ${res.status}`)
    }
    return res.json()
}

/**
 * D171：POST JSON → text/html（导航站发布前预览）。
 * 服务端按公开页同一渲染器出完整 HTML；演示模式走桩（桩返回同口径的简版 HTML 字符串）。
 */
export async function apiPreviewHtml(cfg: AdminConfig, path: string, body: unknown): Promise<string> {
    if (isMock()) {
        const { mockRequestAsync } = await import('../mock/backend')
        const data = await mockRequestAsync('POST', path, { query: new URLSearchParams(), body })
        if (data === undefined) throw new ApiError(404, path, '演示模式未覆盖该接口')
        return typeof data === 'string' ? data : JSON.stringify(data)
    }
    let res: Response
    try {
        res = await fetch(apiUrl(cfg, `/api/v1${path}`), {
            method: 'POST',
            signal: AbortSignal.timeout(60_000),
            headers: {
                'content-type': 'application/json',
                ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}),
                ...clientHeaders(),
            },
            body: JSON.stringify(body),
        })
    } catch (err) {
        throw new ApiError(0, path, err instanceof Error ? err.message : String(err))
    }
    if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string; hint?: string }
        throw new ApiError(res.status, path, err.hint ?? err.error ?? `HTTP ${res.status}`)
    }
    return res.text()
}
