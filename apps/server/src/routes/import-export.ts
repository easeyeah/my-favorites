/**
 * 批量导入与导出：/bookmarks/ingest、/bookmarks/ingest/html、/import/json、/export/*。
 * 导入不进收纳盒（红线 5）：直接落映射目录；/export/user 为显式「导出我的全部数据」（不含凭据）。
 */
import type { Hono } from 'hono'
import {
    ingestRequest,
    canonicalizeUrl,
    isHttpUrl,
    parseNetscapeBookmarks,
    exportNetscapeHtml,
    normalizeFolderPath,
} from '@mf/shared'
import { newId, now } from '../db/connection'
import { currentUserId } from '../db/tenancy'
import { buildUserExport } from '../services/user-export'
import { clientKeyOf, privateVisible, safeUser, type RouteContext } from './context'

export function mountImportExport(api: Hono, ctx: RouteContext): void {
    const { store, registry, listVisibleBookmarks } = ctx

    // ---------- F1.1 导入（幂等 + 去重 + 目录树映射） ----------
    api.post('/bookmarks/ingest', async c => {
        const body = await c.req.json().catch(() => null)
        const parsed = ingestRequest.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'invalid_request', detail: parsed.error.issues }, 400)
        }
        const key = c.req.header('Idempotency-Key') ?? parsed.data.idempotencyKey
        const cached = store.getIdempotent(key)
        if (cached) {
            return c.json({ ...(cached as object), idempotent_replay: true })
        }
        let imported = 0
        let skippedDuplicate = 0
        let skippedInvalid = 0
        const batchSeen = new Set<string>()
        // D44：导入即建浏览器身份映射（deviceId + browserId → 应用库书签），
        // 之后管理台删除才能精确镜像 remove 浏览器节点（无映射则不动浏览器）
        const deviceId = parsed.data.deviceId
        if (deviceId) store.ensureDevice(deviceId)
        for (const item of parsed.data.items) {
            const canon = canonicalizeUrl(item.url)
            if (!canon) {
                skippedInvalid++
                continue
            }
            const existing = store.findByCanonical(canon.canonical)
            if (batchSeen.has(canon.canonical) || existing) {
                // 重复 URL 也回填身份（同浏览器节点重复导入幂等；跨设备同 URL 指向同一条应用库书签）
                if (deviceId && item.browserId && existing) {
                    store.upsertIdentity({ deviceId, browserBookmarkId: item.browserId, appBookmarkId: existing.id })
                }
                skippedDuplicate++
                continue
            }
            batchSeen.add(canon.canonical)
            // 导入不进收件箱（AGENTS.md 红线 5）：直接落映射目录
            const folder = store.ensurePath(item.folderPath)
            const bm = store.createBookmark({
                folderId: folder.id,
                urlRaw: item.url,
                urlCanonical: canon.canonical,
                urlKeyVersion: canon.rulesVersion,
                title: item.title,
                addedAt: item.addedAt,
            })
            if (deviceId && item.browserId) {
                store.upsertIdentity({ deviceId, browserBookmarkId: item.browserId, appBookmarkId: bm.id })
            }
            imported++
        }
        const result = {
            imported,
            skipped_duplicate: skippedDuplicate,
            skipped_invalid: skippedInvalid,
            total: parsed.data.items.length,
        }
        store.saveIdempotent(key, result)
        return c.json(result)
    })

    api.post('/bookmarks/ingest/html', async c => {
        const html = await c.req.text()
        if (!html.includes('<A ')) {
            return c.json({ error: 'invalid_netscape_html' }, 400)
        }
        const items = parseNetscapeBookmarks(html)
        // D116：与扩展树通道同一套虚拟根语义（shared normalizeFolderPath）——第一层「收藏夹栏/书签栏」
        // 是容器名不是用户目录，原样入库会凭空建壳目录（第 2 层同名目录保留，D55）
        const normalized = items.map(it => ({ ...it, folderPath: normalizeFolderPath(it.folderPath) }))
        const key = c.req.header('Idempotency-Key') ?? newId()
        const cached = store.getIdempotent(key)
        if (cached) {
            return c.json({ ...(cached as object), idempotent_replay: true })
        }
        let imported = 0
        let skippedDuplicate = 0
        for (const item of normalized) {
            const canon = canonicalizeUrl(item.url)
            if (!canon || store.findByCanonical(canon.canonical)) {
                skippedDuplicate++
                continue
            }
            const folder = store.ensurePath(item.folderPath)
            store.createBookmark({
                folderId: folder.id,
                urlRaw: item.url,
                urlCanonical: canon.canonical,
                urlKeyVersion: canon.rulesVersion,
                title: item.title,
                addedAt: item.addedAt,
            })
            imported++
        }
        const result = { imported, skipped_duplicate: skippedDuplicate, total: items.length }
        store.saveIdempotent(key, result)
        return c.json(result)
    })

    // ---------- F1.6 导出 / M3 迁移回灌（F6.2 迁移工具） ----------
    api.get('/export/json', c => {
        const folders = store.listFolders()
        // D127：导出必须全量。此前走 listVisibleBookmarks（默认 LIMIT 1000），大库静默截断。
        const all = store.listBookmarks({ limit: 'all' })
        const bookmarks = privateVisible(c) ? all : all.filter(b => !b.is_private)
        return c.json({
            exported_at: new Date().toISOString(),
            folders,
            bookmarks,
            caches: bookmarks.map(b => store.getCache(b.id)).filter(Boolean),
        })
    })

    // D73：显式「导出我的全部数据」与旧隐私过滤导出分开；包含私密/软归档内容，但绝不含凭据。
    api.get('/export/user', c => {
        const user = registry.findUserById(currentUserId())
        const payload = buildUserExport(store.db, user ? safeUser(user) : null)
        const name = user?.username ?? 'owner'
        c.header('content-disposition', `attachment; filename="my-favorites-${name}-export.json"`)
        store.audit('data.exported', '导出当前账号全部数据', clientKeyOf(c))
        return c.json(payload)
    })

    api.post('/import/json', async c => {
        const body = (await c.req.json().catch(() => null)) as {
            folders?: Array<{
                id: string
                parent_id: string | null
                name: string
                source?: string
                is_system_inbox?: number
                sort?: number
                root?: string
                rev?: number
            }>
            bookmarks?: Array<Record<string, unknown>>
            caches?: Array<Record<string, unknown>>
            materials?: Array<Record<string, unknown>>
            inbox?: Array<Record<string, unknown>>
        } | null
        if (!body?.bookmarks || !Array.isArray(body.bookmarks)) {
            return c.json({ error: 'invalid_export_format' }, 400)
        }
        const str = (v: unknown): string | null => (v === undefined || v === null ? null : String(v))
        let restored = 0
        let skipped = 0
        let invalidUrls = 0
        let inboxConflicts = 0
        for (const f of body.folders ?? []) {
            // D136：保留 sort/root/rev；系统收纳盒唯一（第二个拒收，不再造出双盒）
            const status = store.insertImportedFolder({
                id: String(f.id),
                parent_id: f.parent_id ?? null,
                name: String(f.name),
                source: f.source ?? 'imported',
                is_system_inbox: f.is_system_inbox ?? 0,
                sort: f.sort,
                root: f.root,
                rev: f.rev,
            })
            if (status === 'inbox_conflict') inboxConflicts++
        }
        for (const b of body.bookmarks) {
            // D134：导入通道与 POST /bookmarks 同一 scheme 边界——非 http(s) 不得入库：
            // 公开导航渲染用 url_raw，恶意/损坏导出文件不能把 javascript: 等带进公开页与浏览器镜像
            if (!isHttpUrl(b.url_raw) || !isHttpUrl(b.url_canonical)) {
                invalidUrls++
                continue
            }
            const inserted = store.insertImportedBookmark({
                id: String(b.id),
                folder_id: String(b.folder_id),
                url_raw: String(b.url_raw),
                url_canonical: String(b.url_canonical),
                title: String(b.title),
                description: str(b.description),
                status: str(b.status) ?? 'normal',
                favicon_url: str(b.favicon_url),
                cover_url: str(b.cover_url),
                added_at: String(b.added_at),
                last_checked_at: str(b.last_checked_at),
                pinned: Number(b.pinned ?? 0),
                is_private: Number(b.is_private ?? 0),
                created_at: String(b.created_at ?? now()),
                // D136：生命周期列原样回灌——软归档/已转资料书签不再复活、修订基线不归零
                archived_into: str(b.archived_into),
                materialized_at: str(b.materialized_at),
                materialized_from_folder_id: str(b.materialized_from_folder_id),
                materialized_generation: Number(b.materialized_generation ?? 0),
                materialized_version_id: str(b.materialized_version_id),
                content_revision: Number(b.content_revision ?? 1),
                site_type: str(b.site_type),
                suspect_streak: Number(b.suspect_streak ?? 0),
                last_fail_reason: str(b.last_fail_reason),
                url_key_version: Number(b.url_key_version ?? 2),
            })
            if (inserted) restored++
            else skipped++
        }
        // D136：caches/materials/inbox_state 随导出回灌（只接受书签已存在的行）
        const extras = store.restoreImportedExtras({
            caches: body.caches,
            materials: body.materials,
            inbox: body.inbox,
        })
        // 不在回灌范围的类别如实报告（凭据绝不导出；版本/偏好跨库语义复杂，见 01 篇 §2.10）
        const raw = body as Record<string, unknown>
        const skippedCategories = [
            'organize_versions',
            'organize_sessions',
            'preferences',
            'privacy_domains',
            'providers',
        ].filter(k => Array.isArray(raw[k]) && (raw[k] as unknown[]).length > 0)
        return c.json({
            restored,
            skipped,
            invalid_urls: invalidUrls,
            ...(inboxConflicts > 0 ? { inbox_conflicts: inboxConflicts } : {}),
            caches_restored: extras.caches,
            materials_restored: extras.materials,
            inbox_restored: extras.inbox,
            ...(skippedCategories.length > 0 ? { skipped_categories: skippedCategories } : {}),
        })
    })

    api.get('/export/html', c => {
        // D136：完整目录层级（此前单层 folderPath + 时间序打散成上千段同名 H3，
        // 与「可直接导入任何浏览器」承诺落差）；按路径聚组排序；默认滤私密（与 /export/json 同口径，
        // 完整备份走 /export/user）；无条数窗口（D104）
        const items = store
            .listBookmarks({ limit: 'all', includePrivate: false })
            .map(b => ({
                url: b.url_raw,
                title: b.title,
                folderPath: store.folderPath(b.folder_id),
                addedAt: b.added_at,
            }))
            .sort(
                (a, b) =>
                    a.folderPath.join('/').localeCompare(b.folderPath.join('/')) ||
                    a.addedAt.localeCompare(b.addedAt),
            )
        c.header('content-type', 'text/html; charset=utf-8')
        c.header('content-disposition', 'attachment; filename=bookmarks.html')
        return c.body(exportNetscapeHtml(items))
    })
}
