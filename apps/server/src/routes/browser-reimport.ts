/** D151：浏览器重新导入薄路由；校验参数，业务/备份走服务层，SQL/事务走 Store。 */
import { recordFirstImport } from '../deployment/import-trial'
import type { Hono } from 'hono'
import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import { ingestRequest, type BrowserReimportScope } from '@mf/shared'
import type { RouteContext } from './context'

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function mountBrowserReimport(api: Hono, ctx: RouteContext): void {
    const service = ctx.browserReimport
    const prefix = '/bookmarks/reimport'
    api.use(`${prefix}/*`, async (c, next) => {
        c.header('cache-control', 'no-store')
        await next()
    })

    api.get(`${prefix}/preflight`, c => c.json(service.preflight()))

    api.post(`${prefix}/tasks`, async c => {
        const body: unknown = await c.req.json().catch(() => null)
        if (!record(body) || body.confirm !== true) {
            return c.json({ error: 'confirm_required', hint: '请先核对整库替换范围，并明确确认重新导入' }, 400)
        }
        if (
            typeof body.deviceId !== 'string' || body.deviceId.length < 8 || body.deviceId.length > 64 ||
            !['all', 'bar', 'other'].includes(String(body.scope)) ||
            typeof body.total !== 'number' || !Number.isSafeInteger(body.total) || body.total < 1 ||
            typeof body.revision !== 'string' || body.revision.length === 0 || body.revision.length > 512 ||
            typeof body.idempotencyKey !== 'string' || body.idempotencyKey.length < 8 || body.idempotencyKey.length > 128
        ) {
            return c.json({ error: 'invalid_request', hint: '来源、设备、条数或预检版本不完整，请重新读取浏览器书签' }, 400)
        }
        const task = service.create({
            deviceId: body.deviceId,
            scope: body.scope as BrowserReimportScope,
            total: body.total,
            revision: body.revision,
            clientKey: body.idempotencyKey,
        })
        return c.json(task, 201)
    })

    // 静态 current 必须先于 :id。
    api.get(`${prefix}/tasks/current`, c => {
        const deviceId = c.req.query('deviceId')
        if (!deviceId || deviceId.length < 8 || deviceId.length > 64) {
            return c.json({ error: 'invalid_request', hint: '缺少有效的本机设备标识' }, 400)
        }
        return c.json({ task: service.current(deviceId) })
    })

    api.get(`${prefix}/tasks/:id`, c => c.json(service.get(c.req.param('id'))))

    api.post(`${prefix}/tasks/:id/batches`, async c => {
        const body: unknown = await c.req.json().catch(() => null)
        if (!record(body) || typeof body.offset !== 'number' || !Number.isSafeInteger(body.offset) || body.offset < 0) {
            return c.json({ error: 'invalid_request', hint: '上传批次缺少有效的起始位置' }, 400)
        }
        // 与原导入同一 schema，避免统一重导复制一套标题/目录/日期边界。
        const parsed = ingestRequest.safeParse({ items: body.items, idempotencyKey: 'browser-reimport-batch' })
        if (!parsed.success) {
            return c.json({ error: 'invalid_request', hint: '本批书签字段不符合导入要求，原书签库未改动', detail: parsed.error.issues }, 400)
        }
        return c.json(service.stage(c.req.param('id'), body.offset, parsed.data.items))
    })

    api.post(`${prefix}/tasks/:id/commit`, async c => {
        const body: unknown = await c.req.json().catch(() => null)
        if (!record(body) || body.confirm !== true) {
            return c.json({ error: 'confirm_required', hint: '提交替换需要这次重新导入的明确确认' }, 400)
        }
        const task = service.commit(c.req.param('id'))
        recordFirstImport(ctx.registry, task.report?.imported ?? 0)
        return c.json(task)
    })

    api.post(`${prefix}/tasks/:id/cancel`, c => c.json(service.cancel(c.req.param('id'))))

    api.get(`${prefix}/tasks/:id/backup`, c => {
        const { file, filename } = service.backup(c.req.param('id'))
        c.header('content-type', 'application/json; charset=utf-8')
        c.header('content-disposition', `attachment; filename="${filename}"`)
        c.header('cache-control', 'private, no-store')
        return c.body(Readable.toWeb(createReadStream(file)) as ReadableStream)
    })
}
