/**
 * 收纳盒（D36 术语）：计数、面板、手动归位 / 按域名记忆、重试、投递口建立、投递映射、批量处理。
 * /inbox/map 是浏览器「丢进收纳盒」事件的入库口（幂等；已归位条目再投递 = 重新分类，D78）。
 */
import type { Hono } from 'hono'
import { canonicalizeUrl, classifyByRules, INBOX_FOLDER_TITLE } from '@mf/shared'
import { enqueueMirrorMoves } from '../services/organize/organize'
import { trackManualMove } from '../services/analytics'
import type { RouteContext } from './context'

export function mountInbox(api: Hono, ctx: RouteContext): void {
    const { store, pipeline } = ctx

    // ---------- F1.5 收纳盒（自动收纳；D36 术语） ----------
    api.get('/inbox/count', c => {
        const inbox = store.inboxFolder()
        if (!inbox) return c.json({ count: 0 })
        const rows = store.listInboxWithState()
        return c.json({ count: rows.length, ambiguous: rows.filter(r => r.state === 'ambiguous').length })
    })

    // 收纳盒面板（原型 06）：箱内条目 + 状态机（pending/处理中、ambiguous 歧义滞留、
    // privacy_hold 隐私、retry 失败重试）+ 最近已归位（撤销入口带版本）
    api.get('/inbox/items', c => {
        const items = store.listInboxWithState()
        const placedLimit = Math.min(200, Math.max(1, Math.trunc(Number(c.req.query('placedLimit')) || 10)))
        const placedOffset = Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('placedOffset')) || 0)))
        const placed = store.listInboxRecentPlaced(placedLimit, placedOffset)
        const domainRules = store.getDomainPlaceRules()
        const withSuggest = items.map(it => {
            const parsed = canonicalizeUrl(it.url_canonical)
            const rule = parsed ? classifyByRules(parsed.registrableDomain, it.title) : null
            return {
                ...it,
                suggestCategory: rule && rule.source !== 'none' ? rule.category : null,
                domainRuleFolderId: domainRules[parsed?.registrableDomain ?? ''] ?? null,
            }
        })
        return c.json({
            items: withSuggest,
            placed,
            placedTotal: store.countInboxRecentPlaced(),
            ambiguousCount: items.filter(i => i.state === 'ambiguous').length,
        })
    })

    // 手动选目录 / 改目录（D37：隐私条目「按域名记忆」本地规则可自动归位，不走 AI）
    api.post('/inbox/assign', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            bookmarkId?: string
            folderId?: string
            deviceId?: string
            rememberDomain?: boolean
        }
        if (!body.bookmarkId || !body.folderId) return c.json({ error: 'bookmarkId_folderId_required' }, 400)
        const bm = store.getBookmark(body.bookmarkId)
        const folder = store.getFolder(body.folderId)
        if (!bm || !folder) return c.json({ error: 'not_found' }, 404)
        if (bm.materialized_at) return c.json({ error: 'restore_first' }, 409)
        const prevFolderId = bm.folder_id
        store.moveBookmark(bm.id, folder.id)
        if (prevFolderId !== folder.id) trackManualMove(store, bm.id, folder.id, { toInbox: folder.is_system_inbox === 1 })
        store.clearInboxState(bm.id)
        if (body.deviceId) enqueueMirrorMoves(store, bm.id, folder.id, body.deviceId)
        if (body.rememberDomain) {
            const parsed = canonicalizeUrl(bm.url_canonical)
            if (parsed) store.setDomainPlaceRule(parsed.registrableDomain, folder.id)
        }
        return c.json({ ok: true, folderName: folder.name })
    })

    // 立即重试：清除重试计数 → 重新走流水线（复用 /inbox/process 单条路径）
    api.post('/inbox/retry', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { bookmarkId?: string; deviceId?: string }
        if (!body.bookmarkId) return c.json({ error: 'bookmarkId_required' }, 400)
        const bm = store.getBookmark(body.bookmarkId)
        if (!bm || bm.materialized_at) return c.json({ error: 'not_found' }, 404)
        store.upsertInboxState(bm.id, 'pending', null, null, 0)
        const inbox = store.inboxFolder()
        if (!inbox || bm.folder_id !== inbox.id) return c.json({ error: 'not_in_inbox' }, 400)
        const deviceId = body.deviceId ?? c.req.header('x-mf-device') ?? undefined
        const result = await pipeline.processInbox([bm.id], inbox.id, { deviceId })
        return c.json(result)
    })

    api.post('/inbox/setup', c => {
        const existing = store.inboxFolder()
        if (existing) {
            // D36 术语校准：旧库名「📥 自动整理」幂等改为「📥 收纳盒」
            if (existing.name !== INBOX_FOLDER_TITLE) {
                return c.json(store.renameSystemFolder(existing.id, INBOX_FOLDER_TITLE))
            }
            return c.json(existing)
        }
        const folder = store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        return c.json(folder, 201)
    })

    /**
     * A2-2 收件箱映射入库：浏览器事件携带 (deviceId, browserBookmarkId, url, title)。
     * 服务端按 canonical URL 幂等找/建应用库书签（收件箱目录），建立身份映射，
     * 返回应用库书签 ID。重复事件 → 同一 ID（幂等，不重复建书签/任务）。
     */
    api.post('/inbox/map', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            deviceId?: string
            browserBookmarkId?: string
            url?: string
            title?: string
        }
        if (!body.deviceId || !body.browserBookmarkId || !body.url) {
            return c.json({ error: 'deviceId_browserBookmarkId_url_required' }, 400)
        }
        const canon = canonicalizeUrl(body.url)
        if (!canon) return c.json({ error: 'invalid_url' }, 400)
        const existingAppId = store.findAppBookmarkId(body.deviceId, body.browserBookmarkId)
        const byCanonical = store.findByCanonical(canon.canonical)
        const existing = (existingAppId ? store.getBookmark(existingAppId) : undefined) ?? byCanonical
        store.ensureDevice(body.deviceId)
        const inbox = store.inboxFolder() ?? store.createFolder(INBOX_FOLDER_TITLE, null, 'user', true)
        const bm = existing ??
            store.createBookmark({
                folderId: inbox.id,
                urlRaw: body.url,
                urlCanonical: canon.canonical,
                urlKeyVersion: canon.rulesVersion,
                title: body.title ?? body.url,
            })
        store.upsertIdentity({
            deviceId: body.deviceId,
            browserBookmarkId: body.browserBookmarkId,
            appBookmarkId: bm.id,
        })
        // 隐藏资料只绑定入口身份，不能被迟到/重复的投递事件复活为书签。
        if (bm.materialized_at) return c.json({ bookmarkId: bm.id, mapped: true, duplicate: true, materialized: true })
        // D78：已归位条目被再次丢入投递口 = 用户「重新分类」意图 → 库条目移回收纳盒重走流水线。
        // 旧实现（D72）反向补「移出」镜像，把用户刚丢入的节点弹回原目录——投递口不收已归位条目，
        // 浏览器与管理台再次分叉。D72 滞留场景（镜像让位致节点 stuck 在盒内）由同步引擎
        // 身份收敛（②'）负责移出，不靠此处弹回。
        if (bm.folder_id !== inbox.id) {
            store.moveBookmark(bm.id, inbox.id)
            trackManualMove(store, bm.id, inbox.id, { toInbox: true })
            store.markInboxReentry(bm.id)
        }
        return c.json({ bookmarkId: bm.id, mapped: true, duplicate: byCanonical != null })
    })

    api.post('/inbox/process', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            bookmarkIds?: string[]
            /** A2-4 镜像模式：触发设备（用于把移动镜像回浏览器书签） */
            deviceId?: string
        }
        const inbox = store.inboxFolder()
        if (!inbox) return c.json({ error: 'inbox_not_setup' }, 400)
        const ids = body.bookmarkIds ?? []
        if (ids.length === 0) {
            for (const bm of store.listBookmarks({ folderId: inbox.id, limit: 100 })) {
                ids.push(bm.id)
            }
        }
        // DEV-08：镜像操作在流水线提交事务内入队（崩溃无「已提交但无镜像」空窗），
        // 不再事务外补排。
        const result = await pipeline.processInbox(ids, inbox.id, { deviceId: body.deviceId })
        return c.json(result)
    })
}
