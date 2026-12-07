import { db, type MockCtx } from '../db'

export function handleAuth(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/auth/tokens') return { tokens: db.tokens }

    if (method === 'GET' && path === '/auth/me')
        return {
            userId: 'self',
            username: 'demo',
            displayName: '演示账号',
            role: 'admin',
            isAdmin: true,
            registrationOpen: db.registrationOpen,
            deployMode: 'unified',
        }

    // ---------- 认证 / 导入 ----------
    if (method === 'POST' && path === '/auth/logout') return { ok: true }

    if (method === 'POST' && path === '/auth/password') {
        const body = (ctx.body ?? {}) as { oldPassword?: string; newPassword?: string }
        if (!body.oldPassword || !body.newPassword) return { error: 'old_new_password_required' }
        if (body.newPassword.length < 8) return { error: 'password_too_short_min_8' }
        return { changed: true }
    }

    if (method === 'DELETE' && seg[0] === 'auth' && seg[1] === 'tokens' && seg.length === 3) {
        db.tokens = db.tokens.filter(t => t.token_id !== seg[2])
        return { ok: true }
    }
    return undefined
}
