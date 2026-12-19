import { defaultAuthCapabilities, type EntitlementView } from '@mf/shared'
import { mockDeploymentView, mockServerInfo } from '../../mock-mode'
import { db, type MockCtx } from '../db'

export function handleAuth(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'GET' && path === '/auth/tokens') return { tokens: db.tokens }

    if (method === 'GET' && path === '/auth/mcp-token') {
        const active = db.tokens.find(t => t.label === 'mcp' && !t.revoked_at)
        return {
            active: !!active,
            token_id: active?.token_id ?? null,
            created_at: active?.created_at ?? null,
            last_used_at: active?.last_used_at ?? null,
        }
    }
    if (method === 'POST' && path === '/auth/mcp-token') {
        db.tokens = db.tokens.map(t => (t.label === 'mcp' ? { ...t, revoked_at: new Date().toISOString() } : t))
        const row = {
            token_id: `mcp-${Date.now()}`,
            label: 'mcp',
            created_at: new Date().toISOString(),
            expires_at: null,
            revoked_at: null,
            last_used_at: null,
        }
        db.tokens = [row, ...db.tokens]
        return { token: 'mock-mcp-token', tokenId: row.token_id, expires_at: null }
    }
    if (method === 'DELETE' && path === '/auth/mcp-token') {
        db.tokens = db.tokens.map(t => (t.label === 'mcp' ? { ...t, revoked_at: new Date().toISOString() } : t))
        return { revoked: true }
    }

    if (method === 'GET' && path === '/auth/me') {
        const health = mockServerInfo()
        const cloud = health.deployment === 'cloud'
        return {
            userId: cloud ? 'demo-cloud' : 'self',
            username: 'demo',
            displayName: '演示账号',
            role: 'user',
            isAdmin: false,
            registrationOpen: health.registrationOpen,
            deployMode: health.deployMode,
            deployment: health.deployment,
            capabilities: defaultAuthCapabilities({ viewSubscription: cloud, officialAi: cloud }),
        }
    }

    if (method === 'GET' && path === '/account/entitlement') {
        const mode = mockDeploymentView()
        if (mode === 'selfhosted') return { deployment: 'selfhosted', subscription: null } satisfies EntitlementView
        const expired = mode === 'cloud-expired'
        return {
            deployment: 'cloud',
            source: 'live',
            subscription: {
                userId: 'demo-cloud', plan: 'pro', pro: true,
                hostingState: expired ? 'expired' : 'active', readOnly: expired,
                hostingExpiresAt: new Date(Date.now() + (expired ? -30 : 30) * 86_400_000).toISOString(),
                bookmarkLimit: null, snapshotLimitBytes: 1_000_000_000, navSiteLimit: 5, aiPoints: 128,
                updatedAt: new Date().toISOString(), validUntil: new Date(Date.now() + 60_000).toISOString(),
            },
        } satisfies EntitlementView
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
