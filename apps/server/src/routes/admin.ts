/**
 * 管理路由（D218）：
 *  - 自建：仅保留未初始化时的 POST /admin/setup（原子唯一账号）；用户管理 API 一律 410。
 *  - 官方云：/admin/* 整体不可用（403）；多用户靠自助注册，治理在运营仓。
 *  - MF_ENV=test：仅开放 POST /admin/users 供 E2E/集成夹具建号（非产品面）。
 */
import type { Hono } from 'hono'
import type { UserRole } from '../db/registry'
import { SELF_USER_ID, currentUserId } from '../db/tenancy'
import { adminSetup } from '../security/security'
import { authEnabled } from '../security/auth'
import { hashPassword } from '../security/password'
import { clientKeyOf, safeUser, type RouteContext } from './context'

const GONE = {
    error: 'instance_management_gone',
    hint: '实例管理面已拆除（D218）：自建为单用户（仅首启 setup）；云端账号由运营侧治理',
} as const

function isTestHarness(): boolean {
    const v = (process.env.MF_ENV ?? '').trim().toLowerCase()
    return v === 'test'
}

export function mountAdmin(api: Hono, ctx: RouteContext): void {
    const { registry, userDbs, adminPassword, dataDir, adminRequired } = ctx

    if (ctx.policy.isCloud) {
        api.all('/admin/*', c => {
            const denied = adminRequired(c)
            if (denied) return denied
            return c.json(
                {
                    error: 'instance_management_unavailable',
                    hint: '官方云不提供实例管理与首启初始化；账号与设备由「账号与安全」自助管理',
                },
                403,
            )
        })
        return
    }

    if (!authEnabled(adminPassword)) {
        api.post('/admin/setup', async c => {
            const body = (await c.req.json().catch(() => ({}))) as { password?: string }
            if (!body.password) return c.json({ error: 'password_required' }, 400)
            const bootstrap = c.req.header('x-mf-setup-token') ?? ''
            const result = await adminSetup(registry, body.password, bootstrap, dataDir)
            if ('error' in result)
                return c.json(
                    { error: result.error },
                    result.error === 'setup_token_required' || result.error === 'setup_token_invalid' ? 403 : 400,
                )
            registry.audit('setup.done', '管理员密码初始化完成（引导凭据已失效）', clientKeyOf(c), {
                scope: 'instance',
                actorUserId: SELF_USER_ID,
                subjectUserId: null,
                instanceId: ctx.instanceId,
            })
            return c.json(result)
        })
    }

    // E2E / 集成夹具：test 语义下允许建号，不恢复系统管理产品面
    if (isTestHarness()) {
        api.post('/admin/users', async c => {
            const body = (await c.req.json().catch(() => ({}))) as {
                username?: string
                password?: string
                displayName?: string
                role?: UserRole
            }
            if (!body.username || !body.password) {
                return c.json({ error: 'username_password_required' }, 400)
            }
            if (!/^[A-Za-z0-9_-]{3,32}$/.test(body.username)) {
                return c.json({ error: 'invalid_username', hint: '3-32 位字母/数字/-/_' }, 400)
            }
            if (body.password.length < 8) return c.json({ error: 'password_too_short_min_8' }, 400)
            if (body.role !== undefined && body.role !== 'admin' && body.role !== 'user') {
                return c.json({ error: 'invalid_role' }, 400)
            }
            if (registry.findUserByUsername(body.username)) {
                return c.json({ error: 'username_taken' }, 409)
            }
            const { hash } = await hashPassword(body.password)
            const user = registry.createUser(body.username, hash, body.displayName ?? null, body.role ?? 'user')
            userDbs.dbFor(user.id)
            registry.audit(
                'user.created',
                `测试夹具创建账号 ${user.username}`,
                clientKeyOf(c),
                {
                    scope: 'instance',
                    actorUserId: currentUserId(),
                    subjectUserId: user.id,
                    instanceId: ctx.instanceId,
                },
            )
            return c.json({ user: safeUser(user) }, 201)
        })
    }

    api.all('/admin/*', c => {
        if (c.req.path.endsWith('/admin/setup') && c.req.method === 'POST') {
            return c.json({ error: 'setup_unavailable', hint: '实例已完成初始化' }, 410)
        }
        return c.json(GONE, 410)
    })
}
