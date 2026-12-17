/**
 * 快照：上传（MHTML 魔数校验 + 配额）、版本列表、净化查看（禁脚本 / 禁外联）、受控下载。
 * 隐私域 / 私密书签的快照一律不收不看（A4-4、A4-5）；旧直读接口已封堵（410）。
 */
import { SNAPSHOT_MAX_BYTES } from '../services/search/mhtml-text'
import type { Hono } from 'hono'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { newId } from '../db/connection'
import { currentUserId } from '../db/tenancy'
import { entitlementJson, snapshotCapacityFailure } from '../deployment/guards'
import { buildSnapshotView } from '../views/snapshot'
import type { RouteContext } from './context'
import { sizeBucket } from '@mf/shared'
import { contentEligible, recordServerEvent, trackFeatureUsed, trackOperationFinished } from '../services/analytics'

export function mountSnapshots(api: Hono, ctx: RouteContext): void {
    const { store, pipeline, dataDir } = ctx

    // ---------- F2.4 快照（配额管控） ----------
    api.post('/snapshots', async c => {
        const started = Date.now()
        const bookmarkId = c.req.query('bookmarkId')
        const bm = bookmarkId ? store.getBookmark(bookmarkId) : undefined
        if (!bookmarkId || !bm) {
            return c.json({ error: 'bookmark_not_found' }, 404)
        }
        // A1-3 服务端纵深校验：隐私域/私密书签不接受快照上传
        const decision = pipeline.serverDecide('snapshot', bm.url_canonical, {
            isPrivateBookmark: bm.is_private === 1,
        })
        if (!decision.allowed) {
            trackOperationFinished(store, 'snapshot', Date.now() - started, false, { errorCode: 'privacy_blocked' })
            return c.json({ error: 'privacy_blocked', reason: decision.reason }, 403)
        }
        const buf = await c.req.arrayBuffer()
        if (!buf || buf.byteLength === 0) return c.json({ error: 'empty_body' }, 400)
        // A4-4 前置：MHTML 格式 magic 校验（捕获失败/不完整文件不记为成功）
        const head = new TextDecoder('latin1').decode(buf.slice(0, 512))
        if (!/content-type:\s*multipart\/related/i.test(head) && !/^mime-version:/im.test(head)) {
            return c.json({ error: 'invalid_mhtml_format' }, 400)
        }
        const live = store.getBookmark(bookmarkId)
        if (!live || live.url_canonical !== bm.url_canonical ||
            !pipeline.serverDecide('snapshot', live.url_canonical, { isPrivateBookmark: live.is_private === 1 }).allowed)
            return c.json({ error: 'snapshot_source_changed', hint: '书签或隐私设置已变化，请刷新后重试' }, 403)
        if (buf.byteLength > SNAPSHOT_MAX_BYTES) return c.json({ error: 'snapshot_too_large', maxBytes: SNAPSHOT_MAX_BYTES }, 413)
        // D214：云端按套餐校验快照总量（到期只读/超额暂停新增；查看与导出不受影响）
        const cloudCapacity = snapshotCapacityFailure(
            store,
            ctx.entitlements,
            currentUserId(),
            buf.byteLength,
        )
        if (cloudCapacity) return entitlementJson(c, cloudCapacity)
        // 配额（技术方案 §7.2）：snapshot_quota_bytes 未设置 = 不限（自建）；云端按套餐
        const quota = Number(store.getSetting('snapshot_quota_bytes') ?? 0)
        if (quota > 0 && store.snapshotUsageBytes() + buf.byteLength > quota) {
            return c.json({ error: 'quota_exceeded', used: store.snapshotUsageBytes(), quota }, 402)
        }
        const id = newId()
        const dir = path.join(dataDir, 'snapshots')
        mkdirSync(dir, { recursive: true })
        const file = path.join(dir, `${id}.mhtml`)
        writeFileSync(file, Buffer.from(buf))
        store.insertSnapshot(id, bookmarkId, file, buf.byteLength)
        trackFeatureUsed(store, 'snapshot', 'auto')
        trackOperationFinished(store, 'snapshot', Date.now() - started, true)
        return c.json({ id, size: buf.byteLength, usageBytes: store.snapshotUsageBytes() }, 201)
    })

    // A4-4/A4-5：快照查看（净化视图，禁脚本/禁外联）与受控下载分开
    // 快照版本列表（原型 08/11：查看器版本 tabs + 书签详情抽屉；仅元数据不含内容）
    api.get('/snapshots', c => {
        const bookmarkId = c.req.query('bookmarkId')
        if (!bookmarkId) return c.json({ error: 'bookmarkId_required' }, 400)
        if (!store.getBookmark(bookmarkId)) return c.json({ error: 'bookmark_not_found' }, 404)
        return c.json({ snapshots: store.listSnapshots(bookmarkId) })
    })

    api.get('/snapshots/:id/view', c => {
        const row = store.getSnapshotWithBookmark(c.req.param('id'))
        if (!row) return c.json({ error: 'not_found' }, 404)
        // 隐私域/私密书签：下载执行隐私检查（A4-5），查看同样受控
        const decision = pipeline.serverDecide('snapshot', row.url_canonical, {
            isPrivateBookmark: row.is_private === 1,
        })
        if (!decision.allowed) return c.json({ error: 'privacy_blocked' }, 403)
        try {
            const mhtml = readFileSync(row.path, 'utf8')
            const view = buildSnapshotView(mhtml, { snapshotId: row.id, title: row.title })
            if (!view.ok || !view.viewer) {
                // 无法安全内嵌：给出受控下载路径与说明（A4-5：不假装可显示）
                return c.html(
                    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>快照无法在线显示</title></head><body style="font:14px/1.6 -apple-system,sans-serif;max-width:560px;margin:15vh auto;padding:0 24px"><h2>该快照无法安全在线显示</h2><p>此 MHTML 不包含可净化的 HTML 部分，或解码失败。你可以下载原始文件后用浏览器打开，注意其中可能包含原始页面的脚本与外部引用。</p><p><a href="/api/v1/snapshots/${row.id}/download">下载原始 MHTML</a></p></body></html>`,
                )
            }
            if (contentEligible(store, { id: row.id, is_private: row.is_private, url_raw: row.url_canonical })) {
                recordServerEvent(
                    store,
                    'snapshot_viewed',
                    { format: 'mhtml', ok: true, size: sizeBucket(mhtml.length) },
                    { requireContentPolicy: true },
                )
                trackFeatureUsed(store, 'snapshot', 'manual')
            }
            c.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
            c.header('content-type', 'text/html; charset=utf-8')
            return c.body(view.viewer)
        } catch {
            return c.json({ error: 'file_missing' }, 500)
        }
    })

    // 受控下载：鉴权（API 中间件已保证）+ 隐私检查 + attachment（不内联执行）
    api.get('/snapshots/:id/download', c => {
        const row = store.getSnapshotWithBookmark(c.req.param('id'))
        if (!row) return c.json({ error: 'not_found' }, 404)
        const decision = pipeline.serverDecide('snapshot', row.url_canonical, {
            isPrivateBookmark: row.is_private === 1,
        })
        if (!decision.allowed) return c.json({ error: 'privacy_blocked' }, 403)
        try {
            const data = readFileSync(row.path)
            c.header('content-type', 'application/octet-stream') // 不用 message/rfc822 内联
            c.header('content-disposition', `attachment; filename="snapshot-${row.id}.mhtml"`)
            c.header('x-content-type-options', 'nosniff')
            return c.body(data)
        } catch {
            return c.json({ error: 'file_missing' }, 500)
        }
    })

    // DEV-02：旧快照直读接口已封堵——它绕过受控下载头/隐私检查（message/rfc822 可被内联渲染）。
    // 迁移指引：净化查看 /view，原始文件受控下载 /download（均鉴权 + 隐私检查）。
    api.get('/snapshots/:id', c => {
        void c.req.param('id')
        return c.json(
            {
                error: 'endpoint_removed',
                hint: '旧快照直读已下线。净化查看: GET /api/v1/snapshots/:id/view；受控下载: GET /api/v1/snapshots/:id/download',
            },
            410,
        )
    })
}
