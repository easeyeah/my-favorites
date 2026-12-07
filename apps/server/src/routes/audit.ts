/**
 * 操作审计日志（D58）：设置页「操作日志」分区数据源。
 * 认证 / 令牌 / 配置 / 发布类事件落 registry（主库）或用户库，这里合并后按页返回；只记事件绝不落凭据。
 */
import type { Hono } from 'hono'
import type { RouteContext } from './context'

export function mountAudit(api: Hono, ctx: RouteContext): void {
    const { store, registry } = ctx

    // ---------- 操作审计日志（D58：设置页「操作日志」分区数据源；走上方鉴权中间件） ----------
    api.get('/audit', c => {
        const positiveInt = (value: string | undefined, fallback: number, max: number): number => {
            const n = Number(value)
            return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback
        }
        const limit = positiveInt(c.req.query('limit'), 25, 500)
        const requestedPage = positiveInt(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
        // 每库保留 1000 条；多取一倍覆盖每日裁剪前的短暂增量。
        // 同库只读一次，异库保留独立标识，不按内容去重（重复失败也是有效审计）。
        const events = [
            ...registry.listAudit(2000).map(e => ({ ...e, eventId: `registry:${e.id}` })),
            ...(store.db === registry.db ? [] : store.listAudit(2000).map(e => ({ ...e, eventId: `user:${e.id}` }))),
        ].sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id || a.eventId.localeCompare(b.eventId))
        const total = events.length
        const totalPages = Math.max(1, Math.ceil(total / limit))
        const page = Math.min(requestedPage, totalPages)
        return c.json({
            events: events.slice((page - 1) * limit, page * limit),
            total,
            page,
            pageSize: limit,
            totalPages,
        })
    })
}
