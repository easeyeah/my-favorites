/**
 * 资料库（D61）：列表 / 分面、显式转资料（D100）、目录资料扫描（SSE，D89）、封面、
 * Markdown 导出、移出（书签同事务回原目录）、恢复为书签，以及 MCP 端点（D64）。
 * 注意：/materials/facets 必须先于 /materials/:id 注册。
 */
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { currentUserId, runAsUser } from '../db/tenancy'
import type { MaterialFilter } from '../db/store/rows'
import { buildMaterialMarkdown, removeCoverFile } from '../services/materials/materials'
import { buildMaterialCleaningPage, buildMaterialViewHtml, materialReadingSnapshot, kbZipChunks } from '../services/materials/kb-export'
import { MATERIAL_VIEW_COOKIE, materialViewErrorHtml, readViewCookie, signMaterialView, verifyMaterialView } from '../security/material-view'
import { entitlementJson } from '../deployment/guards'
import { handleMcpGet, handleMcpRequest } from '../services/materials/mcp'
import { confirmPendingDelete, dismissPendingDelete, listPendingDeletes } from '../services/materials/mcp-library'
import { privateVisible, type RouteContext } from './context'
import { contentEligible, recordServerEvent, trackFeatureUsed } from '../services/analytics'

/** 列表与知识库导出共用的筛选解析（D158；单一来源——两个消费面不允许各写一遍，D103） */
function materialFilterFromQuery(c: {
    req: { query: (n: string) => string | undefined; header: (n: string) => string | undefined }
}): MaterialFilter {
    return {
        type: c.req.query('type') || undefined,
        q: c.req.query('q') || undefined,
        tag: c.req.query('tag') || undefined,
        category: c.req.query('category') || undefined,
        uncategorized: c.req.query('uncategorized') === '1',
        folderId: c.req.query('folderId') || undefined,
        includePrivate: privateVisible(c),
    }
}

export function mountMaterials(api: Hono, ctx: RouteContext): void {
    const { store, pipeline, dataDir } = ctx

    // ---------- D61 资料库（收藏内容三级识别的实体面：文章已存全文显性化/视频元数据/图片主图） ----------
    api.get('/materials', c => {
        const filter: MaterialFilter = {
            ...materialFilterFromQuery(c),
            limit: Math.min(200, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 10))),
            offset: Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0))),
        }
        return c.json({
            items: store.listMaterials(filter),
            // G：chips 计数与列表/分面同一私密口径（此前恒排私密，开「显示私密」时对不上行数）
            counts: store.countMaterials(privateVisible(c)),
            total: store.countFilteredMaterials(filter),
        })
    })

    // D158 知识库导出（产品插件 kbexport 的服务端实现；D127 中间件按开关拒入口）：
    // 唯一形态 = Markdown 压缩包（每条一个 .md 按 AI 分类分目录 + index 索引；D160 起批量
    // 预览/合并文档撤净，在线查看收口到单条 /materials/:id/export?format=html）。
    // 必须先于 /materials/:id 注册（静态段规则）；流式响应，断开即停。
    api.get('/materials/export', c => {
        const filter = materialFilterFromQuery(c)
        if (store.countFilteredMaterials(filter) === 0) {
            return c.json(
                { error: 'nothing_to_export', hint: '没有符合条件的数据资料可导出（已移出与私密资料不包含）' },
                400,
            )
        }
        const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, '')
        const nodeStream = Readable.from(kbZipChunks(store, filter))
        return new Response(Readable.toWeb(nodeStream) as unknown as ReadableStream, {
            headers: {
                'content-type': 'application/zip',
                'content-disposition': `attachment; filename="materials-kb-${ymd}.zip"`,
                'x-content-type-options': 'nosniff',
            },
        })
    })

    // 分面统计（左侧双维度面板：分类树计数 + AI 标签频次榜）——先于 /materials/:id 注册避免被截胡
    api.get('/materials/facets', c => c.json(store.materialFacets(privateVisible(c))))

    // D136：已移出清单与恢复（dismissed 此前不可逆且失败文案谎称「可在资料页恢复」）——
    // 静态段先于 /materials/:id 注册
    api.get('/materials/dismissed', c => {
        const raw = Number(c.req.query('limit'))
        const limit = Number.isFinite(raw) && raw > 0 ? Math.min(Math.floor(raw), 200) : 100
        return c.json({ items: store.listDismissedMaterials(limit) })
    })
    api.post('/materials/:id/reinstate', c => {
        const ok = store.reinstateMaterial(c.req.param('id'))
        return ok === 'ok'
            ? c.json({ ok: true })
            : c.json({ error: 'not_found', hint: '资料不存在或不是已移出状态' }, 404)
    })

    // D100 显式即入库：用户显式「转资料」→ 跳过内容判定直接物化（meta.user_forced，
    // 可从资料页移出撤销）；正文不足/隐私/已移出等失败原因如实返回，绝不凭空造资料
    api.post('/materials/convert', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { bookmarkId?: string }
        if (!body.bookmarkId) return c.json({ error: 'bookmark_id_required' }, 400)
        const result = await pipeline.convertExplicit(body.bookmarkId)
        if (result.status === 'failed') {
            // hint 带失败原因码：ApiError.message = hint，前端 toast 才能显示「为什么失败」而非裸 HTTP 400
            return c.json({ ...result, error: 'convert_failed', hint: result.reason }, 400)
        }
        if (contentEligible(store, body.bookmarkId)) {
            trackFeatureUsed(store, 'material_convert', 'manual')
            recordServerEvent(
                store,
                'material_lifecycle',
                { action: 'convert', surface: 'web' },
                { requireContentPolicy: true },
            )
        }
        return c.json(result, result.status === 'created' ? 201 : 200)
    })

    // D89 目录资料扫描（SSE 逐条进度；断开即停）：内容页书签抓正文入资料库，
    // 抓取失败条目随 done 事件返回「建议丢弃」清单（只建议——归档/删除由用户确认，红线③）
    api.get('/materials/scan/stream', c => {
        const folderId = c.req.query('folderId')
        if (!folderId) return c.json({ error: 'folderId_required' }, 400)
        const includeSubfolders = c.req.query('includeSubfolders') !== '0'
        const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 30) || 30, 1), 60)
        const uid = currentUserId()
        return streamSSE(c, async stream => {
            await stream.writeSSE({ event: 'start', data: JSON.stringify({ limit }) })
            try {
                const result = await runAsUser(uid, () =>
                    pipeline.scanFolderForMaterials(folderId, {
                        includeSubfolders,
                        limit,
                        onItem: (item, done, total) => {
                            if (stream.aborted) return false // 客户端断开 → 停止后续抓取
                            void stream.writeSSE({ event: 'item', data: JSON.stringify({ ...item, done, total }) })
                            return true
                        },
                    }),
                )
                await stream.writeSSE({ event: 'done', data: JSON.stringify(result) })
            } catch (err) {
                await stream.writeSSE({ event: 'error', data: JSON.stringify({ error: String(err).slice(0, 200) }) })
            }
        })
    })

    api.get('/materials/:id', c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        return c.json(m)
    })

    // 封面文件（魔数嗅探后落盘的本地图）：nosniff + private 缓存；路径纵深校验防 traversal
    api.get('/materials/:id/cover', c => {
        const ref = store.getMaterialCoverPath(c.req.param('id'))
        if (!ref) return c.json({ error: 'not_found' }, 404)
        const base = path.resolve(dataDir, 'materials')
        const abs = path.resolve(dataDir, ref.relPath)
        if (!abs.startsWith(base + path.sep) || !existsSync(abs)) {
            return c.json({ error: 'not_found' }, 404)
        }
        const buf = readFileSync(abs)
        return new Response(new Uint8Array(buf), {
            headers: {
                'content-type': ref.mime,
                'cache-control': 'private, max-age=86400',
                'x-content-type-options': 'nosniff',
            },
        })
    })

    // Markdown 导出（D61 首发：零 API 依赖的通用笔记应用出口）。在线查看不在 /api/v1——
    // 在线查看文档走根级签名 Cookie 路由（mountMaterialView，D167）；本端点保持 .md 附件下载。
    api.get('/materials/:id/export', c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        const rawTitle =
            String(m.title ?? 'material')
                .replace(/[\\/:*?"<>|\s]+/g, '-')
                .slice(0, 60) || 'material'
        return new Response(buildMaterialMarkdown(m), {
            headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'content-disposition': `attachment; filename="material-${m.id}.md"; filename*=UTF-8''${encodeURIComponent(`${rawTitle}.md`)}`,
                'x-content-type-options': 'nosniff',
            },
        })
    })

    // D167 查看凭证签发（已鉴权）：Set-Cookie 签发 8 小时访问凭证（HttpOnly，绑定租户）+
    // 返回稳定文档 URL（无查询参数，可收藏可粘贴——同浏览器凭证有效期内长期有效；
    // 过期后回资料库重新打开自动续期）。新页签导航带不上 Bearer，凭证走 Cookie。
    api.get('/materials/:id/view-link', c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        if (contentEligible(store, String(m.bookmark_id))) {
            recordServerEvent(
                store,
                'material_lifecycle',
                { action: 'read', surface: 'web' },
                { requireContentPolicy: true },
            )
            trackFeatureUsed(store, 'material_read', 'manual')
        }
        const token = signMaterialView(store, ctx.registry, currentUserId())
        c.header(
            'Set-Cookie',
            `${MATERIAL_VIEW_COOKIE}=${token.value}; Path=/materials; Max-Age=${token.maxAge}; HttpOnly; SameSite=Lax`,
        )
        return c.json({ url: `/materials/${encodeURIComponent(String(m.id))}/view`, expiresAt: token.expiresAt })
    })

    api.on(['GET', 'POST'], '/materials/:id/reformat', c => {
        c.header('Cache-Control', 'private, no-store')
        const owner = c.req.header('X-MF-Preview-Owner')
        if (owner && owner !== currentUserId()) return c.json({ error: 'account_changed', hint: '当前登录账号与预览资料的账号不同，请切回原账号。' }, 403)
        const m = store.getMaterial(c.req.param('id'))
        if (!m || (m.is_private === 1 && !privateVisible(c))) return c.json({ error: 'not_found' }, 404)
        if (m.type !== 'article' || !String(m.l2_text ?? '').trim()) {
            return c.json({ error: 'missing_body', hint: '缺少可整理的正文，请先重新提取正文' }, 422)
        }
        const id = String(m.bookmark_id)
        if (c.req.method === 'GET') {
            const result = pipeline.contentCleanState(id)
            return c.json(result.state === 'clean' ? { ...result, ...materialReadingSnapshot(m) } : result)
        }
        pipeline.startContentClean(id, true)
        const result = pipeline.contentCleanState(id)
        if (result.state === 'failed') return c.json({ error: 'clean_failed', hint: result.reason }, 422)
        return c.json(result, 202)
    })

    // D168 重新提取正文（用户显式单条动作）：已转资料的书签走 crawlOne 重抓通道
    // （allowMaterialized），新正文落库时旧 AI 提纯版同语句作废（store.upsertCache）——
    // 下一面查看自动触发重提纯（等待页）。存量旧提取（pre-D166 无链接）靠此补齐。
    api.post('/materials/:id/recapture', async c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        const result = await pipeline.crawlOne(String(m.bookmark_id), {
            allowMaterialized: true,
            skipMaterialize: true, // 资料已存在——只刷新正文，不走物化/判定
            skipMeta: true, // 隐藏态书签不补写元数据（描述回填对已转资料条目无意义）
            budget: 'explicit', // 用户显式动作放宽抓取预算（D101 分级）
            fetchedVia: 'server_recapture',
        })
        if (!result.ok) {
            const hints: Record<string, string> = {
                not_found: '书签已不存在，无法重新提取',
                privacy: '该资料来自隐私域名或私密书签——永不服务端抓取',
                sensitive_content: '该资料命中敏感词表——已停止抓取以保护隐私边界',
                stale_candidate: '提取期间资料发生了变化，请稍后重试',
            }
            const hint = hints[result.reason ?? ''] ?? `提取失败：${result.detail ?? result.reason ?? '未知原因'}`
            return c.json({ error: result.reason ?? 'recapture_failed', hint }, 400)
        }
        return c.json({ ok: true, textLength: result.text?.length ?? 0 })
    })

    // 移出资料库：软删（防 capture/crawl 复活），封面文件即时清理。
    // D100 修订：书签已转资料（隐藏态）时同事务恢复回原目录——「资料删掉 + 书签回来」一步完成，
    // 取代旧的「先恢复再移出」两步约束（防书签滞留隐藏态的初衷不变，用户意图不再拆两半）。
    api.delete('/materials/:id', c => {
        const id = c.req.param('id')
        const result = store.dismissMaterialEntry(id)
        if (result.status !== 'ok') {
            return c.json({ error: result.status }, result.status === 'restore_conflict' ? 409 : 404)
        }
        // 封面文件清理（removeCoverFile 自吞缺失/越界异常，不会让已提交的移出回滚）
        if (result.coverRelPath) removeCoverFile(dataDir, result.coverRelPath)
        const dismissed = store.getMaterial(id)
        if (!dismissed || contentEligible(store, String(dismissed.bookmark_id))) {
            recordServerEvent(
                store,
                'material_lifecycle',
                { action: 'dismiss', surface: 'web' },
                { requireContentPolicy: true },
            )
        }
        return c.json({ ok: true, restoredBookmark: result.restoredBookmark })
    })

    // D91 恢复为书签：转资料条目回到书签体系（资料保留 = 双份并存，与主动收藏一致），
    // upsert change 驱动扩展 placeBookmark 重建浏览器收藏夹节点。用户直接操作不写版本。
    api.post('/materials/:id/restore', c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        const bookmarkId = String(m.bookmark_id)
        const bm = store.getBookmark(bookmarkId)
        if (!bm) return c.json({ error: 'not_found' }, 404)
        if (!bm.materialized_at) return c.json({ error: 'already_bookmark' }, 409)
        if (store.restoreMaterialEntry(bookmarkId) !== 'ok') return c.json({ error: 'already_bookmark' }, 409)
        if (contentEligible(store, bookmarkId)) {
            recordServerEvent(
                store,
                'material_lifecycle',
                { action: 'restore', surface: 'web' },
                { requireContentPolicy: true },
            )
        }
        return c.json({ ok: true })
    })

    // ---------- D64 MCP 端点：书签库与资料库的 AI 一等消费面（D143 扩展为书签读写；鉴权随 /api/v1 中间件） ----------
    // D240：待确认删除只给登录会话；MCP 令牌范围闸会拒绝这些路径。
    api.get('/mcp/pending-deletes', c => {
        const items = listPendingDeletes(store)
        return c.json({ items, total: items.length })
    })
    api.post('/mcp/pending-deletes/:id/confirm', c => {
        const out = confirmPendingDelete(store, c.req.param('id'))
        if (!out.ok) return c.json({ error: out.error, hint: out.hint }, out.error === 'not_found' ? 404 : 400)
        return c.json({ ok: true, deleted: out.deleted })
    })
    api.post('/mcp/pending-deletes/:id/dismiss', c => {
        if (!dismissPendingDelete(store, c.req.param('id'))) {
            return c.json({ error: 'not_found', hint: '待确认删除不存在或已处理。' }, 404)
        }
        return c.json({ ok: true })
    })
    api.get('/mcp', () => handleMcpGet())
    api.post('/mcp', async c => {
        const res = await handleMcpRequest(store, pipeline, c, async () => {
            const decision = await ctx.entitlements.checkWrite(currentUserId(), 'mcp.bookmarks_add')
            return decision.failure ? entitlementJson(c, decision.failure) : null
        })
        if (res.ok) trackFeatureUsed(store, 'mcp_call', 'auto')
        return res
    })
}

/**
 * D161→D167 单条资料查看/下载的根级路由（挂在 /api/v1 之外——新页签直接打开真实 URL，
 * 浏览器导航带不上 Bearer，凭证 = view-link 端点签发的 HttpOnly Cookie mf_view）。
 * 凭证粒度 = 租户级（8 小时绑定 uid，不绑定单条资料/私密位）：私密资料的签发受
 * 「显示私密」闸（签发 404 即无凭证），有效期内属主查看自己的资料不再逐请求验位。
 */
export function mountMaterialView(root: Hono, ctx: RouteContext): void {
    const { store, registry, pipeline } = ctx

    // D167：访问凭证 = HttpOnly Cookie mf_view（view-link 签发，8 小时绑定租户）。
    // 校验通过 → 按属主上下文取资料；无效/过期 → 人话提示页（含回资料库入口）。
    const resolveUid = (c: { req: { header: (n: string) => string | undefined } }): string | Response => {
        const uid = verifyMaterialView(store, registry, readViewCookie(c.req.header('cookie')))
        if (!uid) {
            return new Response(materialViewErrorHtml('expired'), {
                status: 403,
                headers: { 'content-type': 'text/html; charset=utf-8' },
            })
        }
        return uid
    }

    // D162 提纯状态机（D167 重构时曾误删——查看即触发 AI 提纯的入口必须在此）：
    // 无提纯版且有全文 → 触发后台清洗 + 等待页（meta refresh 自动重开，完成后即干净版）；
    // 清洗失败 → 渲染原文 + 人话提示；成功/无需清洗 → 干净文档（含「已 AI 提纯」标识）。
    root.get('/materials/:id/view', async c => {
        const uidOr = resolveUid(c)
        if (uidOr instanceof Response) return uidOr
        const m = runAsUser(uidOr, () => store.getMaterial(c.req.param('id')))
        if (!m) {
            return new Response(materialViewErrorHtml('expired').replace('重新打开即可续期。', '资料不存在或已移出，请回资料库确认。'), {
                status: 404,
                headers: { 'content-type': 'text/html; charset=utf-8' },
            })
        }
        const mdHref = `/materials/${encodeURIComponent(c.req.param('id'))}/file`

        const hasClean = typeof m.l2_clean_text === 'string' && m.l2_clean_text.trim() !== ''
        const hasRaw = typeof m.l2_text === 'string' && m.l2_text.trim() !== ''
        const state = runAsUser(uidOr, () => pipeline.contentCleanState(String(m.bookmark_id)))
        if (hasRaw && (!hasClean || state.state === 'failed')) {
            let after = state
            if (state.state === 'raw') {
                const access = ctx.entitlements.kind === 'cloud' ? await ctx.entitlements.checkWrite(uidOr, 'material_clean') : null
                if (access && !access.allowed) after = { state: 'failed', reason: access.failure?.hint ?? '云端暂不可整理' }
                else after = runAsUser(uidOr, () => {
                    pipeline.startContentClean(String(m.bookmark_id))
                    return pipeline.contentCleanState(String(m.bookmark_id))
                })
            }
            if (after.state === 'failed') {
                const reason = after.reason.replace(/&/g, '&amp;').replace(/</g, '&lt;')
                const html = buildMaterialViewHtml(m, mdHref, uidOr, state.state === 'inflight').replace(
                    '<div class="kb-body">',
                    `<p class="kb-note">AI 提纯不可用：${reason}——${hasClean ? '以下保留上次阅读版' : '以下为原始提取内容'}。</p>\n<div class="kb-body">`,
                )
                return new Response(html, {
                    headers: {
                        'content-type': 'text/html; charset=utf-8',
                        'cache-control': 'private, no-store',
                        'x-content-type-options': 'nosniff',
                    },
                })
            }
            // 提纯进行中（或刚启动）→ 等待页：meta refresh 自动重开同一链接，提纯完成后即干净版
            return new Response(buildMaterialCleaningPage(String(m.title ?? '')), {
                headers: {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'private, no-store',
                    'x-content-type-options': 'nosniff',
                },
            })
        }
        return new Response(buildMaterialViewHtml(m, mdHref, uidOr, state.state === 'inflight'), {
            headers: {
                'content-type': 'text/html; charset=utf-8',
                'cache-control': 'private, no-store',
                'x-content-type-options': 'nosniff',
            },
        })
    })

    root.get('/materials/:id/file', c => {
        const uidOr = resolveUid(c)
        if (uidOr instanceof Response) return uidOr
        const m = runAsUser(uidOr, () => store.getMaterial(c.req.param('id')))
        if (!m) {
            return new Response(materialViewErrorHtml('expired').replace('重新打开即可续期。', '资料不存在或已移出，请回资料库确认。'), {
                status: 404,
                headers: { 'content-type': 'text/html; charset=utf-8' },
            })
        }
        const rawTitle =
            String(m.title ?? 'material')
                .replace(/[\/:*?"<>|\s]+/g, '-')
                .slice(0, 60) || 'material'
        return new Response(buildMaterialMarkdown(m), {
            headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'content-disposition': `attachment; filename="material-${c.req.param('id')}.md"; filename*=UTF-8''${encodeURIComponent(`${rawTitle}.md`)}`,
                'x-content-type-options': 'nosniff',
            },
        })
    })
}
