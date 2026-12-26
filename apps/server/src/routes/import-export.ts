/**
 * 批量导入与导出：/bookmarks/ingest、/bookmarks/ingest/html、/import/json、/export/*。
 * 导入不进收纳盒（红线 5）：直接落映射目录；/export/user 为显式「导出我的全部数据」（不含凭据）。
 */
import { recordFirstImport } from '../deployment/import-trial'
import type { Hono } from 'hono'
import {
    classifyBookmarkRoot,
    filterItemsByRootScope,
    ingestRequest,
    canonicalizeUrl,
    countBucket,
    isHttpUrl,
    parseNetscapeBookmarks,
    exportNetscapeHtml,
    normalizeFolderPath,
    PRODUCT_NAME_EN,
} from '@mf/shared'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { newId, now } from '../db/connection'
import { createImportedFolderSourceValidator } from '../db/store/folders'
import type { Store } from '../db/store'
import { currentUserId, runAsSyncDevice } from '../db/tenancy'
import { buildUserExport } from '../services/user-export'
import { newBookmarkCount } from '../deployment/guards'
import { clientKeyOf, privateVisible, safeUser, type RouteContext } from './context'
import { analyticsEventIdFor, recordServerEvent, trackOperationFinished } from '../services/analytics'

/** 导入条目按请求顺序记下目录链和书签 ID，供管理台在同步上报前跟随收藏夹位置。 */
function collectImportedOrder(
    store: Store,
    folderId: string | null | undefined,
    bookmarkId: string | null | undefined,
    folders: string[],
    bookmarks: string[],
): void {
    const lineage: string[] = []
    let current = folderId ? store.getFolder(folderId) : undefined
    const seen = new Set<string>()
    while (current && !seen.has(current.id)) {
        seen.add(current.id)
        if (current.is_system_inbox !== 1) lineage.push(current.id)
        current = current.parent_id ? store.getFolder(current.parent_id) : undefined
    }
    for (const id of lineage.reverse()) folders.push(id)
    if (bookmarkId) bookmarks.push(bookmarkId)
}

export function mountImportExport(api: Hono, ctx: RouteContext): void {
    const { store, registry, listVisibleBookmarks } = ctx
    /** D213：导入开始/完成事实（服务端权威；同一幂等键重试不重复计数） */
    const recordImport = (
        key: string,
        source: 'tree' | 'file' | 'api' | 'other',
        total: number,
        result: { imported: number; skipped: number; invalid: number },
        elapsedMs: number,
        importId?: string,
    ): void => {
        const scale = countBucket(total)
        if (!importId) recordServerEvent(
            store,
            'import_started',
            { source, scope: 'unknown', scale },
            { eventId: analyticsEventIdFor('ims', `${key}:start`) },
        )
        recordServerEvent(
            store,
            'import_completed',
            {
                source,
                scale,
                importId,
                imported: countBucket(result.imported),
                skipped: countBucket(result.skipped),
                invalid: countBucket(result.invalid),
                ok: true,
                durationMs: Math.max(0, Math.round(elapsedMs)),
            },
            { eventId: analyticsEventIdFor('imc', `${key}:done`) },
        )
    }

    // ---------- F1.1 导入（幂等 + 去重 + 目录树映射） ----------
    api.post('/bookmarks/ingest', async c => {
        const started = Date.now()
        const body = await c.req.json().catch(() => null)
        const parsed = ingestRequest.safeParse(body)
        if (!parsed.success) {
            return c.json({ error: 'invalid_request', hint: '导入字段无效；来源目录 ID 链需与路径对齐并带 root，请重新读取书签。', detail: parsed.error.issues }, 400)
        }
        // D152：整批来源图先验再写，避免第二条父/root/name 冲突时留下第一条的正式数据。
        const validateSource = createImportedFolderSourceValidator(parsed.data.deviceId)
        for (const item of parsed.data.items) validateSource(item)
        const key = c.req.header('Idempotency-Key') ?? parsed.data.idempotencyKey
        const cached = store.getIdempotent(key)
        if (cached) {
            return c.json({ ...(cached as object), idempotent_replay: true })
        }
        // D214：导入新增书签先按实际新增数校验云端配额（观察口径：现存去重后的新增条数）
        if (ctx.entitlements.kind === 'cloud') {
            const newCount = newBookmarkCount(store, parsed.data.items.map(item => item.url))
            store.assertBookmarkCapacity?.(newCount)
        }
        let imported = 0
        let skippedDuplicate = 0
        let skippedInvalid = 0
        const batchSeen = new Set<string>()
        // D44：导入即建浏览器身份映射（deviceId + browserId → 应用库书签），
        // 之后管理台删除才能精确镜像 remove 浏览器节点（无映射则不动浏览器）
        const deviceId = parsed.data.deviceId
        if (deviceId) store.ensureDevice(deviceId)
        const orderFolders: string[] = []
        const orderBookmarks: string[] = []
        for (const item of parsed.data.items) {
            const canon = canonicalizeUrl(item.url)
            if (!canon) {
                skippedInvalid++
                continue
            }
            // 可靠来源链即使 URL 重复也需绑定；旧纯路径重复导入仍不新建无来源空目录。
            const importedFolder = item.browserFolderIds !== undefined ? store.ensureImportedPath(item, deviceId) : undefined
            const existing = store.findByCanonical(canon.canonical)
            if (batchSeen.has(canon.canonical) || existing) {
                // 重复 URL 也回填身份（同浏览器节点重复导入幂等；跨设备同 URL 指向同一条应用库书签）
                if (deviceId && item.browserId && existing) {
                    store.upsertIdentity({ deviceId, browserBookmarkId: item.browserId, appBookmarkId: existing.id })
                }
                skippedDuplicate++
                collectImportedOrder(store, existing?.folder_id ?? importedFolder?.id, existing?.id, orderFolders, orderBookmarks)
                continue
            }
            batchSeen.add(canon.canonical)
            // 导入不进收件箱（AGENTS.md 红线 5）：直接落映射目录
            const folder = importedFolder ?? store.ensureImportedPath(item, deviceId)
            const bm = store.createBookmark({
                folderId: folder.id,
                urlRaw: item.url,
                urlCanonical: canon.canonical,
                batchCapacityChecked: true,
                urlKeyVersion: canon.rulesVersion,
                title: item.title,
                addedAt: item.addedAt,
            })
            if (deviceId && item.browserId) {
                store.upsertIdentity({ deviceId, browserBookmarkId: item.browserId, appBookmarkId: bm.id })
            }
            collectImportedOrder(store, folder.id, bm.id, orderFolders, orderBookmarks)
            imported++
        }
        store.rememberImportedBrowserOrder(orderFolders, orderBookmarks)
        const result = {
            imported,
            skipped_duplicate: skippedDuplicate,
            skipped_invalid: skippedInvalid,
            total: parsed.data.items.length,
        }
        recordFirstImport(ctx.registry, imported)
        store.saveIdempotent(key, result)
        const batch = parsed.data.importContext
        if (!batch || batch.last) {
            const totals = {
                imported: imported + (batch?.imported ?? 0),
                skipped: skippedDuplicate + (batch?.skipped ?? 0),
                invalid: skippedInvalid + (batch?.invalid ?? 0),
            }
            recordImport(key,batch?.source ?? 'api',totals.imported+totals.skipped+totals.invalid,totals,Date.now()-started,batch?.id)
        }
        trackOperationFinished(store, 'import', Date.now() - started, true)
        return c.json(result)
    })

    api.post('/bookmarks/ingest/html', async c => {
        const started = Date.now()
        const html = await c.req.text()
        if (!html.includes('<A ')) {
            return c.json({ error: 'invalid_netscape_html' }, 400)
        }
        const items = parseNetscapeBookmarks(html)
        // D145：导入范围——只导收藏夹栏 / 只导其他书签（按第一层容器名过滤，shared 同一口径）；
        // 收窄范围时裸链接（无容器）宁缺毋滥，只在 all 保留
        const scopeParam = c.req.query('scope')
        const scope = scopeParam === 'bar' || scopeParam === 'other' ? scopeParam : 'all'
        const scoped = filterItemsByRootScope(items, scope)
        // D116：与扩展树通道同一套虚拟根语义（shared normalizeFolderPath）——第一层「收藏夹栏/书签栏」
        // 是容器名不是用户目录，原样入库会凭空建壳目录（第 2 层同名目录保留，D55）
        const normalized = scoped.map(it => ({
            ...it,
            // D152：剥掉第一层容器名之前保留根语义；HTML 无可靠浏览器目录 ID，不伪造身份。
            root: classifyBookmarkRoot({ title: it.folderPath[0] }) ?? undefined,
            folderPath: normalizeFolderPath(it.folderPath),
        }))
        const key = c.req.header('Idempotency-Key') ?? newId()
        const cached = store.getIdempotent(key)
        if (cached) {
            return c.json({ ...(cached as object), idempotent_replay: true })
        }
        if (ctx.entitlements.kind === 'cloud') {
            const newCount = newBookmarkCount(store, normalized.map(item => item.url))
            store.assertBookmarkCapacity?.(newCount)
        }
        let imported = 0
        let skippedDuplicate = 0
        let skippedInvalid = 0
        const orderFolders: string[] = []
        const orderBookmarks: string[] = []
        for (const item of normalized) {
            const canon = canonicalizeUrl(item.url)
            if (!canon) {
                skippedInvalid++
                continue
            }
            const existing = store.findByCanonical(canon.canonical)
            if (existing) {
                skippedDuplicate++
                collectImportedOrder(store, existing.folder_id, existing.id, orderFolders, orderBookmarks)
                continue
            }
            const folder = store.ensureImportedPath(item)
            const bm = store.createBookmark({
                folderId: folder.id,
                urlRaw: item.url,
                urlCanonical: canon.canonical,
                batchCapacityChecked: true,
                urlKeyVersion: canon.rulesVersion,
                title: item.title,
                addedAt: item.addedAt,
            })
            collectImportedOrder(store, folder.id, bm.id, orderFolders, orderBookmarks)
            imported++
        }
        store.rememberImportedBrowserOrder(orderFolders, orderBookmarks)
        const result = {
            imported,
            skipped_duplicate: skippedDuplicate,
            skipped_invalid: skippedInvalid,
            total: scoped.length,
        }
        recordFirstImport(ctx.registry, imported)
        store.saveIdempotent(key, result)
        recordImport(key, 'file', scoped.length, {
            imported,
            skipped: skippedDuplicate,
            invalid: skippedInvalid,
        }, Date.now() - started)
        trackOperationFinished(store, 'import', Date.now() - started, true)
        return c.json(result)
    })

    // D151：独立结构重建退役；历史版本的 prune/recreate 逆放仍保留。
    api.post('/bookmarks/realign', c => c.json({
        error: 'realign_retired',
        hint: '此入口已合并为「从浏览器重新导入」，请重新加载扩展后使用新入口',
        replacement: '/api/v1/bookmarks/reimport/preflight',
    }, 410))

    /**
     * D148：全量重导第一步「清空库」（浏览器是数据源，随后扩展会把书签树整体灌回来）。
     * 安全网：① 必须 confirm:true（删除类操作永不隐式执行，红线③）；② 清空前服务端
     * 先落一份 pre-reset JSON 备份（DATA_DIR/backups/），响应回执文件名；③ 全程
     * runAsSyncDevice(deviceId) 包裹——变更日志被发起设备 pull 排除，删除绝不镜像回
     * 用户的浏览器收藏夹。
     */
    api.post('/bookmarks/reset-library', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { deviceId?: string; confirm?: boolean }
        if (body.confirm !== true) return c.json({ error: 'confirm_required', hint: '删除类操作需显式确认' }, 400)
        // D148 事故闸门：双向同步开着时清空/重建会与 sync-apply 写路径赛跑，各自建同名目录 → 顶级目录成对重复。
        // 服务端硬拒（不依赖客户端自觉）；调用方须先关同步再执行。
        if (body.deviceId && store.deviceSyncEnabled(body.deviceId)) {
            return c.json(
                { error: 'sync_enabled', hint: '请先在管理台「设置 → 浏览器与同步」关闭双向同步，再重新导入，避免建立重复目录。' },
                409,
            )
        }
        const user = registry.findUserById(currentUserId())
        let backupFile: string | null = null
        try {
            const dir = path.join(ctx.dataDir, 'backups')
            mkdirSync(dir, { recursive: true })
            backupFile = `pre-reset-${Date.now()}.json`
            writeFileSync(path.join(dir, backupFile), JSON.stringify(buildUserExport(store.db, user ? safeUser(user) : null)))
        } catch (err) {
            // 备份失败不放行删除——备份是这次破坏性操作的前置安全网
            return c.json({ error: 'backup_failed', hint: String(err).slice(0, 160) }, 500)
        }
        const report = runAsSyncDevice(body.deviceId ?? '', () => store.resetLibraryForReimport(body.deviceId))
        store.audit('data.reset_for_reimport', `全量重导清空：书签 ${report.bookmarks} · 目录 ${report.folders} · 资料 ${report.materials}`, clientKeyOf(c))
        return c.json({ ...report, backup: backupFile })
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
        c.header('content-disposition', `attachment; filename="${PRODUCT_NAME_EN.toLowerCase()}-${name}-export.json"`)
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
        // D214：JSON 回灌按新增可见书签 ID 校验，与 INSERT OR IGNORE 口径对齐
        if (ctx.entitlements.kind === 'cloud') {
            const added = new Set<string>()
            for (const b of body.bookmarks) {
                if (!isHttpUrl(b.url_raw) || !isHttpUrl(b.url_canonical)) continue
                if (b.archived_into != null || b.materialized_at != null) continue
                const id = String(b.id)
                if (!store.getBookmark(id)) added.add(id)
            }
            store.assertBookmarkCapacity?.(added.size)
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
        recordFirstImport(ctx.registry, restored)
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
