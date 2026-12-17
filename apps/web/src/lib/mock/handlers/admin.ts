/**
 * D218：?mock 不再提供系统管理；审计仅个人列表占位。
 */
import { db, type MockCtx } from '../db'

export function handleAdmin(method: string, path: string, seg: string[], ctx: MockCtx, _rawPath: string): unknown {
    if (path.startsWith('/admin')) {
        return {
            error: 'instance_management_gone',
            hint: '实例管理面已拆除（D218）',
        }
    }

    if (method === 'GET' && path === '/audit') {
        const scope = ctx.query.get('scope') ?? 'personal'
        if (scope !== 'personal') {
            return { error: 'instance_audit_gone', hint: '实例审计已拆除' }
        }
        const pageSize = Math.min(500, Math.max(1, Number(ctx.query.get('limit')) || 25))
        const total = db.audit.length
        const totalPages = Math.max(1, Math.ceil(total / pageSize))
        const page = Math.min(totalPages, Math.max(1, Number(ctx.query.get('page')) || 1))
        return {
            events: db.audit
                .slice((page - 1) * pageSize, page * pageSize)
                .map(e => ({ ...e, eventId: `registry:${e.id}`, scope: 'personal' })),
            total,
            page,
            pageSize,
            totalPages,
        }
    }
    void seg
    return undefined
}
