/**
 * 新标签页库内检索（任务书 F + 返工 F1/F2）。
 * 纯逻辑与 IO 边界分开；打开前/后必须仍有效，禁止旧会话记点击或开页。
 */
import { api, getConfig } from './api'
import { browser } from 'wxt/browser'

export type UnifiedSearchType = 'bookmark' | 'material' | 'folder' | 'snapshot'

export interface UnifiedSearchItem {
    id: string
    type: UnifiedSearchType
    title: string
    hitField: string
    snippet: string
    primary: { type: UnifiedSearchType; id: string }
    targets: Array<{ type: UnifiedSearchType; id: string; createdAt?: string }>
    url?: string
    path?: string
    isPrivate: boolean
    sortAt: string
}

export interface UnifiedSearchResponse {
    q: string
    page: number
    pageSize: number
    total: number
    mode: 'fulltext' | 'semantic' | 'hybrid'
    results: UnifiedSearchItem[]
    index?: { status?: string; pending?: number; failed?: number }
}

export type SearchTarget = { type: UnifiedSearchType; id: string }

export function typeLabel(t: UnifiedSearchType): string {
    switch (t) {
        case 'bookmark':
            return '书签'
        case 'material':
            return '资料'
        case 'folder':
            return '目录'
        case 'snapshot':
            return '快照'
    }
}

export function hitFieldLabel(field: string): string {
    const map: Record<string, string> = {
        title_exact: '标题',
        title_prefix: '标题',
        title_partial: '标题',
        path: '目录',
        url: '网址',
        description: '备注',
        summary: '摘要',
        body: '正文',
        snapshot: '快照',
        semantic: '语义',
    }
    return map[field] ?? field
}

export async function fetchUnifiedSearch(
    q: string,
    pageSize = 20,
    current?: () => boolean,
): Promise<UnifiedSearchResponse> {
    const params = new URLSearchParams({ q, page: '1', pageSize: String(pageSize) })
    return api<UnifiedSearchResponse>(`/search/unified?${params}`, {}, current)
}

/** 打开前复核书签 URL（不下发正文）；仅 http(s) 允许导航 */
export async function resolveBookmarkUrl(id: string, current?: () => boolean): Promise<string> {
    const { url } = await api<{ url: string }>(`/search/bookmarks/${encodeURIComponent(id)}`, {}, current)
    if (!/^https?:\/\//i.test(url)) throw new Error('invalid_bookmark_url')
    return url
}

export async function adminDeepLink(hash: string): Promise<string> {
    const { serverUrl } = await getConfig()
    const base = (serverUrl || 'http://127.0.0.1:3000').replace(/\/$/, '')
    return `${base}/#${hash.replace(/^#/, '')}`
}

export class ActivationAbortedError extends Error {
    constructor(message = 'activation_aborted') {
        super(message)
        this.name = 'ActivationAbortedError'
    }
}

/**
 * 按 primary/targets 直达。异步前后均检查 stillValid——切账号/改词后不得开页或记点击。
 * 快照：必须命中指定 snapshotId，禁止静默改开其它版本。
 */
export async function activateSearchTarget(
    hit: UnifiedSearchItem,
    target: SearchTarget = hit.primary,
    stillValid: () => boolean = () => true,
): Promise<void> {
    if (!stillValid()) throw new ActivationAbortedError()
    const { type, id } = target
    if (type === 'bookmark') {
        const url = await resolveBookmarkUrl(id, stillValid)
        if (url !== hit.url) throw new Error('bookmark_url_changed')
        if (!stillValid()) throw new ActivationAbortedError()
        await browser.tabs.create({ url })
        if (!stillValid()) return // 已开页但不再给新账号记点击
        void api(`/bookmarks/${encodeURIComponent(id)}/click`, { method: 'POST' }, stillValid).catch(() =>
            console.warn('访问记录未保存'),
        )
        return
    }
    if (type === 'material') {
        const url = await adminDeepLink(`materials?id=${encodeURIComponent(id)}`)
        if (!stillValid()) throw new ActivationAbortedError()
        await browser.tabs.create({ url })
        return
    }
    if (type === 'folder') {
        const url = await adminDeepLink(`bookmarks?folderId=${encodeURIComponent(id)}`)
        if (!stillValid()) throw new ActivationAbortedError()
        await browser.tabs.create({ url })
        return
    }
    const bookmarkId = hit.targets.find(t => t.type === 'bookmark')?.id
    if (!bookmarkId) throw new Error('snapshot_missing_bookmark')
    // 必须带指定 snapshotId；viewer 若列表无此 id 会报错而非改开其它版本
    const viewer = browser.runtime.getURL(
        `/viewer.html?bookmarkId=${encodeURIComponent(bookmarkId)}&snapshotId=${encodeURIComponent(id)}&strict=1`,
    )
    if (!stillValid()) throw new ActivationAbortedError()
    await browser.tabs.create({ url: viewer })
}

/** 外部引擎 URL——仅用户明确选中外部引擎并提交时调用 */
export function externalSearchUrl(
    engineId: string,
    q: string,
    engines: Array<{ id: string; url: (q: string) => string }>,
): string | null {
    if (engineId === 'bookmarks') return null
    const eng = engines.find(e => e.id === engineId)
    return eng ? eng.url(q) : null
}
