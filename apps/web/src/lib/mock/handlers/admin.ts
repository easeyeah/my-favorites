import type { SystemUser } from '../../api'
import { db, nid, now, type MockCtx } from '../db'

export function handleAdmin(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/admin/system') {
        return { registrationOpen: db.registrationOpen, users: db.users }
    }

    if (method === 'PATCH' && path === '/admin/system') {
        const body = (ctx.body ?? {}) as { registrationOpen?: boolean }
        if (typeof body.registrationOpen === 'boolean') db.registrationOpen = body.registrationOpen
        return { registrationOpen: db.registrationOpen }
    }

    if (method === 'POST' && path === '/admin/users') {
        const body = (ctx.body ?? {}) as { username?: string; role?: 'admin' | 'user' }
        const user: SystemUser = {
            id: nid('user'),
            username: body.username ?? 'new-user',
            display_name: null,
            role: body.role ?? 'user',
            disabled_at: null,
            created_at: now(),
        }
        db.users.push(user)
        return { user }
    }

    if (method === 'PATCH' && seg[0] === 'admin' && seg[1] === 'users' && seg.length === 3) {
        const user = db.users.find(item => item.id === seg[2])
        if (!user) return undefined
        const body = (ctx.body ?? {}) as { disabled?: boolean; role?: 'admin' | 'user'; newPassword?: string }
        if (body.role) user.role = body.role
        if (body.disabled !== undefined) user.disabled_at = body.disabled ? now() : null
        return { user, revokedTokens: body.newPassword || body.disabled ? 1 : 0 }
    }

    if (method === 'GET' && path === '/audit') {
        const pageSize = Math.min(500, Math.max(1, Number(ctx.query.get('limit')) || 25))
        const total = db.audit.length
        const totalPages = Math.max(1, Math.ceil(total / pageSize))
        const page = Math.min(totalPages, Math.max(1, Number(ctx.query.get('page')) || 1))
        return {
            events: db.audit
                .slice((page - 1) * pageSize, page * pageSize)
                .map(e => ({ ...e, eventId: `registry:${e.id}` })),
            total,
            page,
            pageSize,
            totalPages,
        }
    }
    return undefined
}
