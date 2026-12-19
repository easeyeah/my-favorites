import { api, apiDownload, ApiError, privateHeaders } from './client'
import type { AdminConfig } from './types'
import type * as Types from './types'
import type { AnalyticsPersonalSettings, AnalyticsReport, AnalyticsView } from '@mf/shared'

async function mutateMaterial(cfg: AdminConfig, path: string, method: 'DELETE' | 'POST'): Promise<{ ok: true }> {
    const result = await api<{ ok?: boolean; error?: string }>(cfg, path, {
        method,
        headers: privateHeaders(),
    })
    if (result.ok !== true || result.error) {
        throw new ApiError(result.error === 'not_found' ? 404 : 409, path, result.error ?? '资料操作未成功')
    }
    return { ok: true }
}

async function taskRequest<T>(cfg: AdminConfig, path: string, init?: RequestInit): Promise<T> {
    const r = await api<T>(cfg, path, init)
    const code = (r as { error?: unknown } | null | undefined)?.error
    if (typeof code === 'string') {
        const status =
            code === 'folder_not_found' || code === 'task_not_found' || code === 'version_not_in_task'
                ? 404
                : code === 'empty_scope' || code === 'request_id_required' || code === 'version_not_found_or_reverted'
                  ? 400
                  : 409
        throw new ApiError(status, path, TASK_ERROR_HINT[code] ?? code)
    }
    return r
}

const TASK_ERROR_HINT: Record<string, string> = {
    folder_not_found: '目录不存在或不能整理',
    task_not_found: '整理任务不存在',
    empty_scope: '目录内没有可整理的书签',
    request_id_required: '缺少请求标识',
    task_active: '任务仍在进行中',
    task_undo_started: '这次整理已开始撤销，不能再沿原方案继续；需要时请基于最新状态重新整理',
    task_snapshot_expired: '原整理快照已过期，不能继续；请基于最新状态重新整理',
    nothing_to_continue: '没有未完成的条目',
    nothing_to_undo: '这次整理没有已生效的调整',
    version_not_in_task: '该版本不属于这次整理',
    version_not_found_or_reverted: '该版本已撤销',
    reclassify_scope_required: '只有重新归类任务可以查看或改建议去向',
    invalid_target: '不能归入收纳盒或私人收藏',
    task_not_in_review: '这次整理不在待评估状态',
    preview_expired: '方案已不存在，请重新归类',
    item_not_found: '条目不存在',
}

export const fetchers = {
    stats: (cfg: AdminConfig) => api<Types.Stats>(cfg, '/stats'),
    healthReport: (cfg: AdminConfig) => api<Types.HealthReport>(cfg, '/health-report'),
    folderTree: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<Types.FolderTreeNode[]>(cfg, '/folders/tree', { headers: privateHeaders(), signal }),
    // D156：目录同义体检建议（只读；合并/忽略都是用户显式动作）
    folderSynonymSuggestions: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<{ suggestions: Types.FolderMergeSuggestion[] }>(cfg, '/folders/synonym-suggestions', {
            headers: privateHeaders(),
            signal,
        }),
    mergeFolders: (cfg: AdminConfig, fromFolderId: string, toFolderId: string) =>
        api<{ movedBookmarks: number; removedFolders: number; versionId: string }>(cfg, '/folders/merge', {
            method: 'POST',
            headers: privateHeaders(),
            body: JSON.stringify({ fromFolderId, toFolderId }),
        }),
    dismissFolderSynonymSuggestion: (cfg: AdminConfig, id: string) =>
        api<{ ok: boolean }>(cfg, `/folders/synonym-suggestions/${encodeURIComponent(id)}/dismiss`, {
            method: 'POST',
            headers: privateHeaders(),
        }),
    scanFolderSynonyms: (cfg: AdminConfig) =>
        api<{ suggestions: Types.FolderMergeSuggestion[] }>(cfg, '/folders/synonym-suggestions/scan', {
            method: 'POST',
            headers: privateHeaders(),
        }),
    bookmarks: (
        cfg: AdminConfig,
        q: {
            folderId?: string
            status?: string
            siteType?: string
            hasSnapshot?: boolean
            limit?: number
            offset?: number
        },
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.folderId) p.set('folderId', q.folderId)
        if (q.status) p.set('status', q.status)
        if (q.siteType) p.set('siteType', q.siteType)
        if (q.hasSnapshot) p.set('hasSnapshot', '1')
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<Types.Bookmark[]>(cfg, `/bookmarks?${p}`, { headers: privateHeaders(), signal })
    },
    navProjection: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<{ projection: { counts: Record<string, number>; built_at?: string } | null }>(cfg, '/nav/projection', {
            headers: privateHeaders(),
            signal,
        }),
    rebuildNavProjection: (cfg: AdminConfig) =>
        api<{ ok: boolean; counts: Record<string, number>; built_at: string | null }>(cfg, '/nav/projection/rebuild', {
            method: 'POST',
        }),
    navProjectionList: (cfg: AdminConfig, kind = 'sites') =>
        api<{ rows: Array<{ domain: string; title: string; url: string; upgraded: boolean; count: number }> }>(
            cfg,
            `/nav/projection/list?kind=${kind}`,
            { headers: privateHeaders() },
        ),
    prefs: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<{ modules?: { navsite: boolean; ai: boolean; kbexport?: boolean }; [key: string]: unknown }>(
            cfg,
            '/settings/prefs',
            { headers: privateHeaders(), signal },
        ),
    savePrefs: (cfg: AdminConfig, patch: Record<string, unknown>) =>
        api<{ ok: boolean; modules?: { navsite: boolean; ai: boolean; kbexport?: boolean } }>(cfg, '/settings/prefs', {
            method: 'PATCH',
            body: JSON.stringify(patch),
        }),
    bookmarksPage: (
        cfg: AdminConfig,
        q: { folderId?: string; status?: string; limit?: number; offset?: number },
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.folderId) p.set('folderId', q.folderId)
        if (q.status) p.set('status', q.status)
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<{ items: Types.Bookmark[]; total: number }>(cfg, `/bookmarks/page?${p}`, {
            headers: privateHeaders(),
            signal,
        })
    },
    bookmarkDetail: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        api<Types.BookmarkDetail>(cfg, `/bookmarks/${id}`, { signal }),
    /** D132：跨面使用计数（非核心装饰，fire-and-forget 不阻塞打开动作，D62）。所有打开书签的管理面共用此单点。 */
    recordBookmarkClick: (cfg: AdminConfig, id: string, opts?: { surface?: string; source?: string }) =>
        api<{ ok: boolean }>(cfg, `/bookmarks/${id}/click`, {
            method: 'POST',
            ...(opts ? { body: JSON.stringify(opts) } : {}),
        }).catch(() => undefined),
    inboxItems: (cfg: AdminConfig, signal?: AbortSignal, options?: { placedLimit?: number; placedOffset?: number }) => {
        const p = new URLSearchParams()
        if (options?.placedLimit !== undefined) p.set('placedLimit', String(options.placedLimit))
        if (options?.placedOffset !== undefined) p.set('placedOffset', String(options.placedOffset))
        return api<{ items: unknown[]; placed: Types.InboxPlaced[]; placedTotal: number; ambiguousCount: number }>(
            cfg,
            `/inbox/items${p.size ? `?${p}` : ''}`,
            { signal },
        )
    },
    snapshots: (cfg: AdminConfig, bookmarkId: string) =>
        api<{ snapshots: Array<{ id: string; created_at: string; size: number; via: string }> }>(
            cfg,
            `/snapshots?bookmarkId=${encodeURIComponent(bookmarkId)}`,
        ),
    snapshotViewUrl: (cfg: AdminConfig) => `${cfg.serverUrl}/api/v1/snapshots`,
    search: (cfg: AdminConfig, q: string, semantic?: 1, signal?: AbortSignal) =>
        api<{ results: Types.Bookmark[]; mode?: string }>(
            cfg,
            `/search?q=${encodeURIComponent(q)}${semantic ? '&semantic=1' : ''}`,
            { headers: privateHeaders(), signal },
        ),
    /** D175：统一检索（书签/资料/目录/快照）；旧 /search 保留给书签库批量管理 */
    searchBookmarkUrl: (cfg: AdminConfig, id: string) =>
        api<{ url: string }>(cfg, `/search/bookmarks/${encodeURIComponent(id)}`, { headers: privateHeaders() }),
    retrySnapshotIndex: (cfg: AdminConfig) =>
        api<{ queued: number }>(cfg, '/search/snapshots/retry', { method: 'POST' }),
    searchUnified: (
        cfg: AdminConfig,
        opts: { q: string; page?: number; pageSize?: number; semantic?: boolean; signal?: AbortSignal },
    ) => {
        const p = new URLSearchParams()
        p.set('q', opts.q)
        p.set('page', String(opts.page ?? 1))
        p.set('pageSize', String(opts.pageSize ?? 10))
        if (opts.semantic) p.set('semantic', '1')
        return api<Types.UnifiedSearchResponse>(cfg, `/search/unified?${p}`, {
            headers: privateHeaders(),
            signal: opts.signal,
        })
    },
    versions: (cfg: AdminConfig, opts?: { limit?: number; offset?: number; signal?: AbortSignal }) =>
        api<{ versions: Types.VersionRow[]; total?: number }>(
            cfg,
            `/organize/versions?limit=${opts?.limit ?? 50}&offset=${opts?.offset ?? 0}`,
            { headers: privateHeaders(), signal: opts?.signal },
        ),
    versionDetail: (
        cfg: AdminConfig,
        id: string,
        opts?: { limit?: number; offset?: number; signal?: AbortSignal },
    ) =>
        api<Types.VersionDetail>(
            cfg,
            `/organize/versions/${encodeURIComponent(id)}?limit=${opts?.limit ?? 10}&offset=${opts?.offset ?? 0}`,
            { headers: privateHeaders(), signal: opts?.signal },
        ),
    linkReport: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<Types.LinkCheckReport>(cfg, '/maintenance/report/latest?type=link_check', { signal }),
    linkStart: (cfg: AdminConfig, folderId?: string | null) =>
        api<{ task: Types.LinkCheckTaskView; created: boolean; existing: boolean }>(cfg, '/maintenance/links/run', {
            method: 'POST',
            body: JSON.stringify({ folderId: folderId ?? null }),
        }),
    linkSummary: (cfg: AdminConfig, folderId?: string, signal?: AbortSignal) =>
        api<Types.LinkSummary>(
            cfg,
            `/maintenance/links/summary${folderId ? `?folderId=${encodeURIComponent(folderId)}` : ''}`,
            { signal },
        ),
    linkStatus: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<Types.LinkCheckStatus>(cfg, '/maintenance/links/status', { signal }),
    linkStop: (cfg: AdminConfig) =>
        api<{ task: Types.LinkCheckTaskView | null }>(cfg, '/maintenance/links/stop', { method: 'POST' }),
    duplicates: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<Types.DupView>(cfg, '/maintenance/duplicates', { signal }),
    navSites: (cfg: AdminConfig) => api<Types.NavSite[]>(cfg, '/nav/sites'),
    navSiteDetail: (cfg: AdminConfig, slug: string) => api<Types.NavSiteDetail>(cfg, `/nav/sites/${slug}`),
    providers: (cfg: AdminConfig) => api<Types.ProviderConfigRow[]>(cfg, '/settings/providers'),
    tokens: (cfg: AdminConfig) => api<{ tokens: Types.TokenRow[] }>(cfg, '/auth/tokens'),
    entitlement: (cfg: AdminConfig) => api<Types.EntitlementView>(cfg, '/account/entitlement', undefined, 5000),
    revokeToken: (cfg: AdminConfig, tokenId: string) =>
        api<{ revoked: boolean }>(cfg, `/auth/tokens/${tokenId}`, { method: 'DELETE' }),
    privacyRules: (cfg: AdminConfig) => api<{ patterns: string[]; revision: number }>(cfg, '/privacy/rules'),
    sensitiveWords: (cfg: AdminConfig) =>
        api<{ words: Types.SensitiveWordRow[]; builtinCount: number }>(cfg, '/sensitive/words'),
    addSensitiveWord: (cfg: AdminConfig, pattern: string) =>
        api<{ id: string; pattern: string; created: boolean }>(cfg, '/sensitive/words', {
            method: 'POST',
            body: JSON.stringify({ pattern }),
        }),
    deleteSensitiveWord: (cfg: AdminConfig, id: string) =>
        api<{ ok: boolean }>(cfg, `/sensitive/words/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    sensitiveAudit: (cfg: AdminConfig, opts: { semantic?: boolean } = {}) =>
        api<Types.SensitiveAuditResult>(cfg, `/sensitive/audit${opts.semantic ? '?semantic=1' : ''}`, {
            headers: privateHeaders(),
        }),
    markSensitivePrivate: (cfg: AdminConfig, bookmarkIds: string[]) =>
        api<{ marked: number; versionId: string | null; folderName: string }>(cfg, '/sensitive/audit/mark', {
            method: 'POST',
            body: JSON.stringify({ bookmarkIds }),
        }),
    ignoreSensitive: (cfg: AdminConfig, bookmarkIds: string[]) =>
        api<{ ignored: number }>(cfg, '/sensitive/audit/ignore', {
            method: 'POST',
            body: JSON.stringify({ bookmarkIds }),
        }),
    materials: (
        cfg: AdminConfig,
        q: {
            type?: string
            q?: string
            category?: string
            uncategorized?: boolean
            limit?: number
            offset?: number
        } = {},
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams()
        if (q.type) p.set('type', q.type)
        if (q.q) p.set('q', q.q)
        if (q.category) p.set('category', q.category)
        if (q.uncategorized) p.set('uncategorized', '1')
        if (q.limit !== undefined) p.set('limit', String(q.limit))
        if (q.offset !== undefined) p.set('offset', String(q.offset))
        return api<Types.MaterialListResponse>(cfg, `/materials?${p}`, {
            headers: privateHeaders(),
            signal,
        })
    },
    materialFacets: (cfg: AdminConfig) =>
        api<Types.MaterialFacets>(cfg, '/materials/facets', { headers: privateHeaders() }),
    materialDetail: (cfg: AdminConfig, id: string) =>
        api<Types.MaterialDetail>(cfg, `/materials/${id}`, { headers: privateHeaders() }),
    materialCover: (cfg: AdminConfig, id: string) => apiDownload(cfg, `/materials/${id}/cover`),
    materialExport: (cfg: AdminConfig, id: string) => apiDownload(cfg, `/materials/${id}/export`),
    /** D167 单条查看凭证签发（Set-Cookie mf_view 8h 绑定租户；url 为稳定文档地址，无查询参数） */
    materialViewLink: (cfg: AdminConfig, id: string) =>
        api<{ url: string; expiresAt: number }>(cfg, `/materials/${encodeURIComponent(id)}/view-link`, {
            headers: privateHeaders(),
        }),
    /** D158/D160 知识库导出（产品插件 kbexport，唯一形态 = zip）：范围筛选由调用方拼装（空 = 全部资料） */
    materialKbExport: (cfg: AdminConfig, f: { type?: string; q?: string; category?: string; uncategorized?: boolean }) => {
        const p = new URLSearchParams()
        if (f.type) p.set('type', f.type)
        if (f.q) p.set('q', f.q)
        if (f.category) p.set('category', f.category)
        if (f.uncategorized) p.set('uncategorized', '1')
        return apiDownload(cfg, `/materials/export?${p}`)
    },
    materialDismiss: (cfg: AdminConfig, id: string) =>
        mutateMaterial(cfg, `/materials/${encodeURIComponent(id)}`, 'DELETE'),
    materialRestore: (cfg: AdminConfig, id: string) =>
        mutateMaterial(cfg, `/materials/${encodeURIComponent(id)}/restore`, 'POST'),
    /** D168 重新提取正文（服务端重抓 + 旧提纯作废；下一面查看自动重提纯） */
    materialRecapture: (cfg: AdminConfig, id: string) =>
        api<{ ok: true; textLength: number }>(cfg, `/materials/${encodeURIComponent(id)}/recapture`, {
            method: 'POST',
        }),
    /** D136：已移出清单与恢复（dismissed 可逆） */
    materialsDismissed: (cfg: AdminConfig) =>
        api<{ items: Types.MaterialDismissedItem[] }>(cfg, '/materials/dismissed'),
    materialReinstate: (cfg: AdminConfig, id: string) =>
        mutateMaterial(cfg, `/materials/${encodeURIComponent(id)}/reinstate`, 'POST'),
    organizeTaskCreate: (
        cfg: AdminConfig,
        target: { folderId?: string; scope?: Types.OrganizeTask['scope']; bookmarkIds?: string[] },
        requestId: string,
        opts: { preview?: boolean; categoryCount?: number } = {},
    ) =>
        taskRequest<{ task: Types.OrganizeTask; created: boolean; existing: boolean }>(cfg, '/organize/tasks', {
            method: 'POST',
            body: JSON.stringify({
                folderId: target.folderId,
                scope: target.scope ?? 'folder',
                requestId,
                preview: opts.preview === true,
                ...(target.bookmarkIds ? { bookmarkIds: target.bookmarkIds } : {}),
                ...(opts.categoryCount !== undefined ? { categoryCount: opts.categoryCount } : {}),
            }),
        }),
    organizeTasks: (cfg: AdminConfig, offset = 0, signal?: AbortSignal) =>
        taskRequest<Types.OrganizeTaskList>(cfg, `/organize/tasks?limit=10&offset=${offset}`, { signal }),
    organizeTask: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ task: Types.OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}`, { signal }),
    organizeTaskItems: (
        cfg: AdminConfig,
        id: string,
        opts: { result?: string; offset?: number; limit?: number } = {},
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams({
            limit: String(opts.limit ?? 10),
            offset: String(opts.offset ?? 0),
        })
        if (opts.result) p.set('result', opts.result)
        return taskRequest<Types.OrganizeTaskItemsPage>(cfg, `/organize/tasks/${encodeURIComponent(id)}/items?${p}`, {
            signal,
        })
    },
    organizeTaskFolders: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ folders: Types.OrganizeTaskFolder[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/folders?limit=50`,
            { signal },
        ),
    organizeTaskCategories: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ categories: Types.OrganizeTaskCategory[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/material-categories?limit=50`,
            { signal },
        ),
    organizeTaskStop: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: Types.OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/stop`, {
            method: 'POST',
            body: '{}',
        }),
    organizeTaskContinue: (cfg: AdminConfig, id: string, mode: 'remaining' | 'failed') =>
        taskRequest<{ task: Types.OrganizeTask; reopened: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/continue`,
            {
                method: 'POST',
                body: JSON.stringify({ mode }),
            },
        ),
    organizeTaskUndo: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: Types.OrganizeTask; pending: boolean }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/undo`,
            { method: 'POST', body: '{}', headers: privateHeaders() },
        ),
    organizePreview: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<Types.OrganizePreviewTree>(cfg, `/organize/tasks/${encodeURIComponent(id)}/preview`, { signal }),
    organizePreviewItems: (
        cfg: AdminConfig,
        id: string,
        node: string,
        view: 'in' | 'keep' | 'out',
        offset = 0,
        signal?: AbortSignal,
    ) => {
        const p = new URLSearchParams({ node, view, limit: '25', offset: String(offset) })
        return taskRequest<{ items: Types.OrganizePreviewItem[]; total: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/items?${p}`,
            { signal },
        )
    },
    organizePreviewSample: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<{ items: Types.OrganizePreviewItem[]; pool: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/sample?limit=10`,
            { signal },
        ),
    organizeReadiness: (cfg: AdminConfig, id: string, signal?: AbortSignal) =>
        taskRequest<Types.OrganizeReadiness>(cfg, `/organize/tasks/${encodeURIComponent(id)}/readiness`, { signal }),
    organizeReclassify: (cfg: AdminConfig, id: string, offset = 0, signal?: AbortSignal) =>
        taskRequest<{ items: Types.OrganizeReclassifyItem[]; total: number; applicable: number }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/reclassify?limit=10&offset=${offset}`,
            { signal },
        ),
    organizeRetarget: (cfg: AdminConfig, id: string, itemId: string, folderId: string | null) =>
        taskRequest<{ task: Types.OrganizeTask }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/target`,
            { method: 'PATCH', body: JSON.stringify({ folderId }) },
        ),
    organizeVerdict: (cfg: AdminConfig, id: string, itemId: string, verdict: 'ok' | 'wrong' | null) =>
        taskRequest<{ task: Types.OrganizeTask }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/verdict`,
            {
                method: 'PUT',
                body: JSON.stringify({ verdict }),
            },
        ),
    organizePreviewNodePatch: (
        cfg: AdminConfig,
        id: string,
        node: string,
        patch: { name?: string; rejected?: boolean },
    ) =>
        taskRequest<{ task: Types.OrganizeTask }>(
            cfg,
            `/organize/tasks/${encodeURIComponent(id)}/preview/node?${new URLSearchParams({ node })}`,
            { method: 'PATCH', body: JSON.stringify(patch) },
        ),
    organizeReviewPatch: (cfg: AdminConfig, id: string, skipConverts: boolean) =>
        taskRequest<{ task: Types.OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/review`, {
            method: 'PATCH',
            body: JSON.stringify({ skipConverts }),
        }),
    organizeApply: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: Types.OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/apply`, {
            method: 'POST',
            body: '{}',
        }),
    organizeDiscard: (cfg: AdminConfig, id: string) =>
        taskRequest<{ task: Types.OrganizeTask }>(cfg, `/organize/tasks/${encodeURIComponent(id)}/discard`, {
            method: 'POST',
            body: '{}',
        }),
    // ---------- D213 产品分析与使用反馈 ----------
    analyticsSettings: (cfg: AdminConfig, signal?: AbortSignal) =>
        api<AnalyticsPersonalSettings>(cfg, '/analytics/settings', { signal }),
    saveAnalyticsSettings: (
        cfg: AdminConfig,
        patch: {
            enabled?: boolean
            reportTimezone?: string
            categories?: Partial<{ product_usage: boolean; reliability: boolean; cost_capacity: boolean }>
        },
    ) =>
        api<{
            ok: boolean
            enabled: boolean
            updatedAt?: string
            reportTimezone: string
            categories?: { product_usage: boolean; reliability: boolean; cost_capacity: boolean }
        }>(cfg, '/analytics/settings', {
            method: 'PATCH',
            body: JSON.stringify(patch),
        }),
    clearAnalyticsData: (cfg: AdminConfig) =>
        api<{ ok: boolean; cleared: Record<string, number> }>(cfg, '/analytics/data', { method: 'DELETE' }),
    recordContentEvent: (
        cfg: AdminConfig,
        body: { name: 'summary_viewed'; bookmarkId: string; props: { expanded: boolean; surface: string } },
    ) =>
        api<{ recorded: boolean; excluded?: boolean }>(cfg, '/analytics/content-event', {
            method: 'POST',
            body: JSON.stringify(body),
        }).catch(() => undefined),
    analyticsReport: (
        cfg: AdminConfig,
        opts: {
            view: AnalyticsView
            scope: 'self' | 'instance'
            from?: string
            to?: string
            compare?: 'previous' | 'none'
            source?: string
            version?: string
            scale?: string
            deployment?: string
            signal?: AbortSignal
        },
    ) => {
        const p = new URLSearchParams({ view: opts.view, scope: opts.scope })
        if (opts.from) p.set('from', opts.from)
        if (opts.to) p.set('to', opts.to)
        if (opts.compare) p.set('compare', opts.compare)
        if (opts.source) p.set('source', opts.source)
        if (opts.version) p.set('version', opts.version)
        if (opts.scale) p.set('scale', opts.scale)
        if (opts.deployment) p.set('deployment', opts.deployment)
        return api<AnalyticsReport>(cfg, `/analytics/report?${p}`, { signal: opts.signal })
    },
}
