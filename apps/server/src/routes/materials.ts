/**
 * 资料库（D61）：列表 / 分面、显式转资料（D100）、目录资料扫描（SSE，D89）、封面、
 * Markdown 导出、移出（书签同事务回原目录）、恢复为书签，以及 MCP 端点（D64）。
 * 注意：/materials/facets 必须先于 /materials/:id 注册。
 */
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { currentUserId, runAsUser } from '../db/tenancy'
import { buildMaterialMarkdown, removeCoverFile } from '../services/materials/materials'
import { handleMcpRequest } from '../services/materials/mcp'
import { privateVisible, type RouteContext } from './context'

export function mountMaterials(api: Hono, ctx: RouteContext): void {
    const { store, pipeline, dataDir } = ctx

    // ---------- D61 资料库（收藏内容三级识别的实体面：文章已存全文显性化/视频元数据/图片主图） ----------
    api.get('/materials', c => {
        const filter = {
            type: c.req.query('type') || undefined,
            q: c.req.query('q') || undefined,
            tag: c.req.query('tag') || undefined,
            category: c.req.query('category') || undefined,
            uncategorized: c.req.query('uncategorized') === '1',
            folderId: c.req.query('folderId') || undefined,
            limit: Math.min(200, Math.max(1, Math.trunc(Number(c.req.query('limit')) || 10))),
            offset: Math.min(1_000_000_000, Math.max(0, Math.trunc(Number(c.req.query('offset')) || 0))),
            includePrivate: privateVisible(c),
        }
        return c.json({
            items: store.listMaterials(filter),
            counts: store.countMaterials(),
            total: store.countFilteredMaterials(filter),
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

    // Markdown 导出（D61 首发：零 API 依赖的通用笔记应用出口）
    api.get('/materials/:id/export', c => {
        const m = store.getMaterial(c.req.param('id'))
        if (!m) return c.json({ error: 'not_found' }, 404)
        if (m.is_private === 1 && !privateVisible(c)) return c.json({ error: 'not_found' }, 404)
        const md = buildMaterialMarkdown(m)
        const rawTitle =
            String(m.title ?? 'material')
                .replace(/[\\/:*?"<>|\s]+/g, '-')
                .slice(0, 60) || 'material'
        return new Response(md, {
            headers: {
                'content-type': 'text/markdown; charset=utf-8',
                'content-disposition': `attachment; filename="material-${m.id}.md"; filename*=UTF-8''${encodeURIComponent(`${rawTitle}.md`)}`,
                'x-content-type-options': 'nosniff',
            },
        })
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
        return c.json({ ok: true })
    })

    // ---------- D64 MCP 端点：资料库的 AI 一等消费面（鉴权随 /api/v1 中间件） ----------
    api.post('/mcp', c => handleMcpRequest(store, c))
}
