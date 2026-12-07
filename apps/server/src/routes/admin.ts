/**
 * 系统管理（D73）与首启引导：/admin/setup、注册开关、用户管理（增删角色 / 停用 / 重置密码 / 导出）。
 * 首启 setup 仅在「无环境变量密码」时挂载（legacy 兼容通道，仅一次）；其余全部管理员门槛。
 */
import type { Hono } from 'hono'
import type { UserRole } from '../db/registry'
import { runAsUser, SELF_USER_ID, currentUserId } from '../db/tenancy'
import { buildUserExport } from '../services/user-export'
import { adminSetup } from '../security/security'
import { authEnabled } from '../security/auth'
import { hashPassword } from '../security/password'
import { clientKeyOf, safeUser, type RouteContext } from './context'

export function mountAdmin(api: Hono, ctx: RouteContext): void {
    const { store, registry, userDbs, adminPassword, dataDir, adminRequired } = ctx

    if (!authEnabled(adminPassword)) {
        // 首启 setup（legacy 兼容通道；仅一次）。DEV-05：生产语义要求部署引导凭据，
        // 禁止暴露端口后任何人抢先设管理员（凭据来源：MF_SETUP_TOKEN env 或 dataDir 引导文件）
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
            store.audit('setup.done', '管理员密码初始化完成（引导凭据已失效）', clientKeyOf(c))
            return c.json(result)
        })
    }

    // ---------- D73 系统管理：统一部署唯一的注册策略与用户管理面 ----------
    api.get('/admin/system', c => {
        const denied = adminRequired(c)
        if (denied) return denied
        return c.json({ registrationOpen: registry.registrationOpen(), users: registry.listUsers() })
    })

    api.patch('/admin/system', async c => {
        const denied = adminRequired(c)
        if (denied) return denied
        const body = (await c.req.json().catch(() => ({}))) as { registrationOpen?: boolean }
        if (typeof body.registrationOpen !== 'boolean') {
            return c.json({ error: 'registration_open_boolean_required' }, 400)
        }
        const changed = registry.registrationOpen() !== body.registrationOpen
        registry.setRegistrationOpen(body.registrationOpen)
        if (changed)
            store.audit(
                'system.registration_changed',
                `${body.registrationOpen ? '开放' : '关闭'}公开注册`,
                clientKeyOf(c),
            )
        return c.json({ registrationOpen: registry.registrationOpen() })
    })

    api.post('/admin/users', async c => {
        const denied = adminRequired(c)
        if (denied) return denied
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
        store.audit(
            'user.created',
            `管理员创建账号 ${user.username}（${user.role === 'admin' ? '管理员' : '普通用户'}）`,
            clientKeyOf(c),
        )
        return c.json({ user: safeUser(user) }, 201)
    })

    api.patch('/admin/users/:id', async c => {
        const denied = adminRequired(c)
        if (denied) return denied
        const target = registry.findUserById(c.req.param('id'))
        if (!target) return c.json({ error: 'user_not_found' }, 404)
        const body = (await c.req.json().catch(() => ({}))) as {
            disabled?: boolean
            role?: UserRole
            newPassword?: string
        }
        if (body.disabled === undefined && body.role === undefined && body.newPassword === undefined) {
            return c.json({ error: 'empty_user_update' }, 400)
        }
        if (body.disabled !== undefined && typeof body.disabled !== 'boolean') {
            return c.json({ error: 'disabled_boolean_required' }, 400)
        }
        if (body.role !== undefined && body.role !== 'admin' && body.role !== 'user') {
            return c.json({ error: 'invalid_role' }, 400)
        }
        if (body.newPassword !== undefined && body.newPassword.length < 8) {
            return c.json({ error: 'password_too_short_min_8' }, 400)
        }
        const demoting = body.role === 'user' && target.role === 'admin'
        const disabling = body.disabled === true && !target.disabled_at
        if (target.id === SELF_USER_ID && (demoting || disabling)) {
            return c.json({ error: 'owner_immutable' }, 400)
        }
        if (target.id === currentUserId() && (demoting || disabling)) {
            return c.json({ error: 'cannot_disable_or_demote_self' }, 400)
        }
        if ((demoting || disabling) && !target.disabled_at && registry.countActiveAdmins(target.id) === 0) {
            return c.json({ error: 'last_admin_required' }, 400)
        }
        if (body.newPassword !== undefined && target.id === SELF_USER_ID) {
            return c.json({ error: 'owner_password_use_account_settings' }, 400)
        }
        if (body.role !== undefined) registry.setUserRole(target.id, body.role)
        if (body.disabled !== undefined) registry.setUserDisabled(target.id, body.disabled)
        let revokedTokens = 0
        if (body.newPassword !== undefined) {
            const { hash } = await hashPassword(body.newPassword)
            registry.updateUserPassword(target.id, hash)
        }
        if (body.newPassword !== undefined || disabling) {
            revokedTokens = registry.revokeAllTokensForUser(target.id)
        }
        store.audit(
            'user.updated',
            `管理员更新账号 ${target.username}${body.role !== undefined && body.role !== target.role ? `（角色改为${body.role === 'admin' ? '管理员' : '普通用户'}）` : ''}${disabling ? '（停用）' : ''}${body.disabled === false && target.disabled_at ? '（恢复使用）' : ''}${body.newPassword !== undefined ? '（重置密码）' : ''}`,
            clientKeyOf(c),
        )
        const updated = registry.findUserById(target.id)!
        return c.json({ user: safeUser(updated), revokedTokens })
    })

    api.get('/admin/users/:id/export', c => {
        const denied = adminRequired(c)
        if (denied) return denied
        const target = registry.findUserById(c.req.param('id'))
        if (!target) return c.json({ error: 'user_not_found' }, 404)
        const payload = runAsUser(target.id, () => buildUserExport(store.db, safeUser(target)))
        c.header('content-disposition', `attachment; filename="my-favorites-${target.username}-export.json"`)
        store.audit('user.exported', `管理员导出账号 ${target.username} 的数据`, clientKeyOf(c))
        return c.json(payload)
    })
}
