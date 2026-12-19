/**
 * 书签与目录：目录树 CRUD、书签 CRUD、按 URL 查重、归位建议、点击计数、搜索（全文 + 语义）。
 * 注意：/bookmarks/top、/bookmarks/by-url 必须先于 /bookmarks/:id 注册，否则被当作 id 匹配。
 */
import type { Hono } from 'hono'
import { canonicalizeUrl, INBOX_FOLDER_TITLE } from '@mf/shared'
import type { Store } from '../db/store'
import { mergeFolders } from '../services/folders/merge'
import { runSynonymPatrol } from '../services/folders/synonym-patrol'
import { clientKeyOf, privateVisible, type RouteContext } from './context'
import { trackBookmarkOpen, trackFeatureUsed, trackFolderChanged, trackManualMove, trackPlacementTruncated } from '../services/analytics'

export function mountBookmarks(api: Hono, ctx: RouteContext): void {
    const { store, pipeline, semantic, listVisibleBookmarks } = ctx

    // ---------- F1.3 目录与书签 CRUD ----------
    api.get('/folders', c => c.json(store.listFolders()))

    // 目录树 + 计数聚合（服务端 GROUP BY，客户端不拉全量数数）
    api.get('/folders/tree', c => c.json(store.folderTree(!privateVisible(c))))

    // ---------- D156 分类池膨胀治理（合并建议 + 显式合并） ----------
    // 注意：静态段必须注册在 /folders/:id 之前（本文件后续才有 :id 路由）
    api.get('/folders/synonym-suggestions', c => c.json({ suggestions: store.listFolderMergeSuggestions() }))

    // 手动触发一轮体检（?mock / 排障 / 用户点「重新体检」都走这里；幂等可重跑）
    // 静态段「scan」必须先于「:id/dismiss」注册（同一后缀两段，显式排序防歧义）
    api.post('/folders/synonym-suggestions/scan', c => {
        const r = runSynonymPatrol(store)
        return c.json({ ok: true, ...r, suggestions: store.listFolderMergeSuggestions() })
    })

    api.post('/folders/synonym-suggestions/:id/dismiss', c => {
        const ok = store.dismissFolderMergeSuggestion(c.req.param('id'))
        if (!ok) return c.json({ error: 'not_found', hint: '建议不存在或已处理。' }, 404)
        return c.json({ ok: true })
    })

    // 合并（用户显式确认；永不自动）：同事务写版本，撤销走 /organize/rollback
    api.post('/folders/merge', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { fromFolderId?: string; toFolderId?: string }
        const r = mergeFolders(store, body)
        if (!r.ok) return c.json({ error: r.error, hint: r.hint }, r.status)
        trackFeatureUsed(store, 'merge', 'manual')
        trackFolderChanged(store, 'merged', 'manual', (r.movedBookmarks ?? 0) + (r.removedFolders ?? 0))
        return c.json(r)
    })

    // 按 URL 精确查重（索引命中 O(1)，替代拉列表遍历）
    api.get('/bookmarks/by-url', c => {
        const raw = c.req.query('url')
        if (!raw) return c.json({ error: 'url_required' }, 400)
        const canon = canonicalizeUrl(raw)
        if (!canon)
            return c.json(
                { error: 'invalid_url', hint: '请使用以 http:// 或 https:// 开头的完整网址，修改后可直接重试' },
                400,
            )
        const bm = store.findByCanonical(canon.canonical)
        if (!bm) return c.json({ found: false })
        if (bm.is_private && !privateVisible(c)) return c.json({ found: false })
        return c.json({ found: true, bookmark: bm })
    })
    api.post('/folders', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            name?: string
            parentId?: string
            isSystemInbox?: boolean
        }
        if (!body.name) return c.json({ error: 'name_required' }, 400)
        try {
            const folder = store.createFolder(body.name, body.parentId ?? null, 'user', body.isSystemInbox === true)
            return c.json(folder, 201)
        } catch (err) {
            if (err instanceof Error && err.message === 'virtual_root_folder') {
                return c.json({ error: 'virtual_root_folder', hint: '浏览器收藏夹栏、其他收藏夹和移动收藏夹是系统容器，不能建成普通目录' }, 400)
            }
            throw err
        }
    })

    // 目录重命名 / 搬家（D81 §3-A：parentId 触发 reparent，校验父存在+禁止成环；收纳盒等系统目录拒绝）
    api.patch('/folders/:id', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { name?: string; parentId?: string | null }
        const id = c.req.param('id')
        let folder = store.getFolder(id)
        if (!folder) return c.json({ error: 'not_found_or_system' }, 400)
        const originalName = folder.name
        if (body.parentId !== undefined) {
            const moved = store.moveFolder(id, body.parentId || null)
            if (!moved) return c.json({ error: 'invalid_move', hint: '目标父目录不存在、成环或系统目录' }, 400)
            folder = moved
        }
        const name = body.name?.trim()
        if (name) {
            const renamed = store.renameFolder(id, name)
            if (!renamed) return c.json({ error: 'not_found_or_system' }, 400)
            folder = renamed
        }
        if (body.parentId === undefined && !name) return c.json({ error: 'name_or_parentId_required' }, 400)
        if (name && name !== originalName) trackFolderChanged(store, 'renamed', 'manual', 1)
        return c.json(folder)
    })

    // 删除目录：仅允许空目录（无子目录且无书签）——数据安全兜底
    api.delete('/folders/:id', async c => {
        const id = c.req.param('id')
        const folder = store.getFolder(id)
        if (!folder) return c.json({ error: 'not_found' }, 404)
        if (folder.is_system_inbox === 1) return c.json({ error: 'system_folder' }, 400)
        // D73：目录删除升级为树删（目录 + 全部子书签/子目录），完整同步到浏览器——
        // 此前仅支持空目录（非空 400 不产生变更），用户删了目录浏览器永远残留。
        // 镜像链：子书签 deleteBookmark 逐条 remove 镜像；目录删除事件带目录名，
        // 同步引擎按名移除浏览器对应目录壳（空）；sync-apply 回执cancelled 同旧口径。
        const acc = store.deleteFolderTree(id)
        trackFolderChanged(store, 'deleted', 'manual', acc.bookmarks + acc.folders)
        return c.json({ ok: true, folders: acc.folders, bookmarks: acc.bookmarks })
    })

    api.get('/bookmarks', c => c.json(listVisibleBookmarks(c)))

    // D127：手工批量移动（一次事务 + 一条版本，整批可撤销）。
    api.post('/bookmarks/batch-move', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { ids?: string[]; folderId?: string }
        if (!Array.isArray(body.ids) || body.ids.length === 0 || !body.folderId) {
            return c.json({ error: 'invalid_request', hint: '需要 ids 与 folderId' }, 400)
        }
        try {
            if (store.getPref('learning_enabled') !== false) {
                for (const id of body.ids.slice(0, 1000)) {
                    const bm = store.getBookmark(id)
                    if (bm)
                        store.recordLearningSignal({
                            bookmarkId: id,
                            fromFolderId: bm.folder_id,
                            toFolderId: body.folderId,
                            kind: 'batch_move',
                            source: 'web',
                        })
                }
            }
            const result = store.batchMoveBookmarks(body.ids.slice(0, 1000), body.folderId)
            const targetFolder = store.getFolder(body.folderId)
            const toInbox = targetFolder?.is_system_inbox === 1
            for (const id of result.movedIds) {
                trackManualMove(store, id, body.folderId, { toInbox })
            }
            // D78：管理台批量移入收纳盒 = 重新分类意图，异步重走归位流水线（与 /inbox/map 同语义）
            if (toInbox && result.movedIds.length > 0) pipeline.enqueueInboxProcess(result.movedIds)
            return c.json({ ...result, requested: body.ids.length })
        } catch (err) {
            if (String(err).includes('invalid_target_folder')) {
                return c.json({ error: 'invalid_target_folder', hint: '目标目录不存在或不可作为移动目标' }, 400)
            }
            throw err
        }
    })

    // D127：带总数的页码分页（管理台主列表）。/bookmarks 保持数组契约给存量调用方。
    // D135：SQL 层 LIMIT/OFFSET + 同口径 COUNT（此前 limit:'all' 全表取回 JS 过滤切片，O(N)/请求）；
    // 私密可见性进 WHERE（此前 LIMIT 后 JS 过滤，含私密库的页实际条数缩水）。
    api.get('/bookmarks/page', c => {
        const filter = {
            folderId: c.req.query('folderId'),
            status: c.req.query('status'),
            siteType: c.req.query('siteType') || undefined,
            hasSnapshot: c.req.query('hasSnapshot') === '1',
            includePrivate: privateVisible(c),
        }
        const rawLimit = Number(c.req.query('limit'))
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 200) : 10
        const rawOffset = Number(c.req.query('offset'))
        const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
        return c.json({
            items: store.listBookmarks({ ...filter, browserOrder: true, limit, offset }),
            total: store.countBookmarksPage(filter),
        })
    })

    // 注意：必须先于 /bookmarks/:id 注册，否则 "top" 会被当作 id 匹配（404）
    api.get('/bookmarks/top', c => {
        // D135：非数字 limit 兜底默认值（此前 Number('abc')=NaN 直进 SQL）
        const raw = Number(c.req.query('limit') ?? 8)
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 24) : 8
        return c.json(store.ntpTiles(limit))
    })

    api.get('/bookmarks/:id', c => {
        const bm = store.getBookmark(c.req.param('id'))
        if (!bm || bm.materialized_at) return c.json({ error: 'not_found' }, 404)
        if (bm.is_private && !privateVisible(c)) {
            return c.json({ error: 'private_bookmark' }, 403)
        }
        return c.json({ ...bm, cache: store.getCache(bm.id) ?? null })
    })

    api.post('/bookmarks', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            url?: string
            title?: string
            folderId?: string
            folderPath?: string[]
            /** 原型 02 popup「为什么收藏它？」备注 */
            description?: string
            /** 用户在 popup 候选分类中明确点选；用于本机分类学习反馈 */
            userChoice?: boolean
        }
        if (!body.url) return c.json({ error: 'url_required' }, 400)
        const canon = canonicalizeUrl(body.url)
        if (!canon) {
            return c.json(
                { error: 'invalid_url', hint: '请使用以 http:// 或 https:// 开头的完整网址，修改后可直接重试' },
                400,
            )
        }
        const existing = store.findByCanonical(canon.canonical)
        if (existing) {
            const materialized = Boolean(existing.materialized_at)
            // 返工 E1：与 by-url 同口径——无私密可见权时不得回传隐藏标题/ID/路径
            if (existing.is_private && !privateVisible(c)) {
                return c.json(
                    {
                        duplicate: true,
                        private: true,
                        materialized,
                        // 占位字段兼容旧客户端读 title，不得为真实私密标题
                        title: materialized ? '已在资料库' : '已收藏（私密）',
                        id: '',
                    },
                    200,
                )
            }
            // D91：命中已转资料的隐藏行 → 告诉收藏方「已在资料库」，不复活书签
            return c.json({ ...existing, duplicate: true, materialized }, 200)
        }
        const suggest = pipeline.suggest(body.url, body.title ?? body.url)
        const folderIdForced = body.folderId && store.getFolder(body.folderId) ? body.folderId : undefined
        const folderId =
            folderIdForced ?? (store.inboxFolder() ?? store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)).id
        const bm = store.createBookmark({
            folderId,
            urlRaw: body.url,
            urlCanonical: canon.canonical,
            urlKeyVersion: canon.rulesVersion,
            title: body.title ?? body.url,
            ...(body.description ? { description: body.description.slice(0, 500) } : {}),
        })
        if (body.userChoice && body.folderId && store.getPref('learning_enabled') !== false) {
            store.recordLearningSignal({
                bookmarkId: bm.id,
                fromFolderId: null,
                toFolderId: body.folderId,
                kind: 'explicit',
                source: 'extension',
            })
        }
        // D143 A2：创建后置动作收口 pipeline 单点（webhook + 媒体物化 + 无扩展捕获触发）——
        // 与 MCP bookmarks_add 共用，路由层不再内联任何后置逻辑。
        await pipeline.onBookmarkCreated(bm)
        // D101 形态级资料可能已移至锚点。响应使用创建后置动作完成时的实际位置。
        const saved = store.getBookmark(bm.id) ?? bm
        return c.json({ ...saved, suggest, materialized: Boolean(saved.materialized_at) }, 201)
    })

    api.patch('/bookmarks/:id', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            title?: string
            folderId?: string
            status?: string
            pinned?: boolean
            isPrivate?: boolean
            /** D52：编辑 URL = 换资源，重算查重键；正文缓存随之作废 */
            url?: string
            /** D52：备注（为什么收藏它） */
            description?: string
        }
        const id = c.req.param('id')
        const bm = store.getBookmark(id)
        if (!bm) return c.json({ error: 'not_found' }, 404)
        if (bm.materialized_at && body.folderId !== undefined) return c.json({ error: 'restore_first' }, 409)
        const target =
            body.folderId !== undefined && body.folderId !== bm.folder_id ? store.getFolder(body.folderId) : undefined
        if (body.folderId !== undefined && body.folderId !== bm.folder_id && !target) {
            return c.json({ error: 'invalid_target_folder', hint: '目标目录不存在或不可作为移动目标' }, 400)
        }
        const toInbox = target?.is_system_inbox === 1
        const fields: Parameters<Store['updateBookmark']>[1] = {
            ...(body.title !== undefined ? { title: body.title } : {}),
            ...(body.folderId !== undefined ? { folder_id: body.folderId } : {}),
            ...(body.status !== undefined ? { status: body.status } : {}),
            ...(body.pinned !== undefined ? { pinned: body.pinned ? 1 : 0 } : {}),
            ...(body.isPrivate !== undefined ? { is_private: body.isPrivate ? 1 : 0 } : {}),
            ...(body.description !== undefined ? { description: body.description.slice(0, 2000) } : {}),
        }
        // D77：手动改到普通目录 = 用户意图神圣 → 清自动归位状态。
        // D78：移入收纳盒 = 重新分类意图 → 不清除，随后标 pending 并触发归位。
        if (body.folderId !== undefined && body.folderId !== bm.folder_id && !toInbox) store.clearInboxState(id)
        if (body.url !== undefined && body.url !== bm.url_raw) {
            const canon = canonicalizeUrl(body.url)
            if (!canon)
                return c.json(
                    {
                        error: 'invalid_url',
                        hint: '请使用以 http:// 或 https:// 开头的完整网址，修改后可直接重试',
                    },
                    400,
                )
            const dup = store.findByCanonical(canon.canonical)
            if (dup && dup.id !== id) return c.json({ error: 'duplicate_url', existing_id: dup.id }, 409)
            Object.assign(fields, {
                url_raw: body.url,
                url_canonical: canon.canonical,
                url_key_version: canon.rulesVersion,
            })
            store.clearCache(id) // 内容归属旧 URL，快照保留（历史资产）
        }
        store.updateBookmark(id, fields)
        if (toInbox) {
            store.markInboxReentry(id)
            pipeline.enqueueInboxProcess([id])
        }
        const updated = store.getBookmark(c.req.param('id'))
        if (updated?.is_private) {
            // 私密书签不参与内容抓取/AI（隐私红线）
            store.upsertCache({
                bookmarkId: updated.id,
                fetchedVia: 'extension_capture',
                failReason: 'privacy_domain_skipped',
            })
        }
        if (
            store.getPref('learning_enabled') !== false &&
            body.folderId !== undefined &&
            body.folderId !== bm.folder_id
        ) {
            store.recordLearningSignal({
                bookmarkId: id,
                fromFolderId: bm.folder_id,
                toFolderId: body.folderId,
                kind: 'move',
                source: 'web',
            })
        }
        if (body.folderId !== undefined && body.folderId !== bm.folder_id) {
            trackManualMove(store, id, body.folderId, { toInbox })
        }
        return c.json(updated)
    })

    api.delete('/bookmarks/:id', c => {
        // 删除由用户显式发起（红线 3：AI 只出建议清单，不自动删除）
        const bm = store.getBookmark(c.req.param('id'))
        if (!bm) return c.json({ error: 'not_found' }, 404)
        // D79：盒内待分类条目取消（浏览器删盒内节点）——仅当条目仍在盒内才允许删，
        // 防止与归位流水线竞态窗口误删已归位条目（归位后删除走普通双向同步）
        if (c.req.query('ifInbox') === '1') {
            const inbox = store.inboxFolder()
            if (bm.materialized_at || !inbox || bm.folder_id !== inbox.id) return c.json({ error: 'not_in_inbox' }, 409)
        }
        const deleted = store.deleteBookmark(c.req.param('id'))
        if (!deleted) return c.json({ error: 'not_found' }, 404)
        trackPlacementTruncated(store, deleted.id, 'bookmark_deleted')
        return c.json({ deleted: deleted.id })
    })

    // ---------- 一键归档失效（D108）：按实时状态取范围内全部确认失效书签，软归档可恢复 ----------
    api.post('/bookmarks/archive-dead', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { folderId?: string | null }
        const archived = store.archiveDead(body.folderId || undefined)
        if (archived > 0) {
            trackFeatureUsed(store, 'link_process', 'manual')
            store.audit(
                'bookmarks.dead_archived',
                `一键归档 ${archived} 条失效书签（范围：${body.folderId ? '所选目录' : '全部书签'}；可在「已归档」恢复）`,
                clientKeyOf(c),
            )
        }
        return c.json({ archived })
    })

    // ---------- 清空已归档（D108）：不可恢复的批量删除——必须显式确认，且留审计 ----------
    api.post('/bookmarks/purge-archived', async c => {
        const body = (await c.req.json().catch(() => null)) as { confirm?: boolean } | null
        // D108 事故：一次被当作「端点存在性验证」的裸调用清空了 63 条归档——缺的就是这道门
        if (body?.confirm !== true) {
            return c.json(
                {
                    error: 'confirm_required',
                    hint: '清空归档不可恢复，请求体必须带 confirm: true（管理台弹窗确认后会带上）',
                },
                400,
            )
        }
        const r = store.purgeArchived()
        store.audit(
            'bookmarks.purge_archived',
            `清空归档：彻底删除 ${r.deleted} 条书签${r.freedSnapshots > 0 ? `（含 ${r.freedSnapshots} 份快照记录）` : ''}`,
            clientKeyOf(c),
        )
        return c.json({ deleted: r.deleted, freedSnapshots: r.freedSnapshots })
    })

    // ---------- F1.4 即时归位建议 ----------
    api.post('/bookmarks/suggest', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { url?: string; title?: string }
        if (!body.url) return c.json({ error: 'url_required' }, 400)
        return c.json(await pipeline.suggestWithLlmFallback(body.url, body.title ?? ''))
    })

    // ---------- D29 最常访问（应用内点击计数）+ D213 主动打开事实 ----------
    api.post('/bookmarks/:id/click', async c => {
        const id = c.req.param('id')
        store.recordBookmarkClick(id)
        const body = (await c.req.json().catch(() => ({}))) as { surface?: string; source?: string }
        const surfaces = ['newtab', 'web', 'library', 'popup', 'nav', 'search', 'other'] as const
        const sources = ['top', 'search', 'library', 'nav', 'other'] as const
        const surface = surfaces.includes(body.surface as (typeof surfaces)[number])
            ? (body.surface as (typeof surfaces)[number])
            : 'web'
        const source = sources.includes(body.source as (typeof sources)[number])
            ? (body.source as (typeof sources)[number])
            : 'library'
        trackBookmarkOpen(store, id, { surface, source })
        return c.json({ ok: true })
    })

    // ---------- F7 搜索（全文 + 语义） ----------
    api.get('/search', async c => {
        const q = c.req.query('q')?.trim()
        if (!q) return c.json({ results: [] })
        if (c.req.query('semantic') === '1') {
            // D135：mode 如实报告（回退全文不再冒充 semantic）；truncated 透传扫描上限信号
            const { items, mode, truncated } = await semantic.search(q, 20, { includePrivate: privateVisible(c) })
            return c.json({ results: items, mode, ...(truncated ? { truncated: true } : {}) })
        }
        // DEV-02：关键词搜索默认排除私密；X-MF-Private 为已鉴权管理面的显式显示开关
        return c.json({ results: store.search(q, 50, { includePrivate: privateVisible(c) }), mode: 'fulltext' })
    })
}
