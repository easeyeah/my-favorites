import { mountBrowserLink } from './browser-link'
/**
 * 认证与账号：根级 /auth/login、/auth/register（公开）+ /api/v1/auth/*（令牌管理 / 改密 / 当前身份）。
 * D214 部署策略：
 *  - selfhosted：取消公开注册，仅保留管理员建号；旧单管理员密码登录作为兼容路径
 *  - cloud：自助注册只产生普通用户（首位注册者也无管理权）；无旧密码/首启提权路径
 * 登录三态入审计（D58）；D214 起事件写明范围/操作者/归属主体/实例。
 */
import type { Hono } from 'hono'
import type { AuditScope } from '@mf/shared'
import { MCP_TOKEN_LABEL, normalizeClientId } from '../db/registry'
import { currentUserId, SELF_USER_ID } from '../db/tenancy'
import { login, authEnabled } from '../security/auth'
import { hashPassword, verifyPasswordHash, passwordWithinLimit } from '../security/password'
import {
    isProductionLike,
    loginWithDbHash,
    setupRequired,
    loginRateLimited,
    recordLoginFailure,
    clearLoginFailures,
    registrationUserCap,
} from '../security/security'
import { clientKeyOf, type RouteContext } from './context'

function positiveInt(value: string | undefined, fallback: number, max: number): number {
    const n = Number(value)
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback
}

export function mountAuth(root: Hono, api: Hono, ctx: RouteContext): void {
    void positiveInt
    mountBrowserLink(root, api, ctx)
    const { store, registry, userDbs, adminPassword, dataDir } = ctx
    const meta = (scope: AuditScope, actor: string | null, subject: string | null) => ({
        scope,
        actorUserId: actor,
        subjectUserId: subject,
        instanceId: ctx.instanceId,
    })

    // ---------- 令牌管理（DEV-05：非密 ID 列表 / 按 ID 撤销 / logout 失效；D67 registry 承载） ----------
    api.get('/auth/tokens', c => {
        // 列表不含任何 token 原值/摘要；token_id 为随机非密 ID，可直接用于撤销。
        // D68：恒按当前用户过滤（owner 'self' 亦然；列表不含任何 token 原值/摘要）
        const raw = (c.req.header('authorization') ?? '').replace(/^Bearer /, '')
        const current = raw ? registry.resolveToken(raw) : undefined
        return c.json({
            tokens: registry.listTokens(currentUserId()).map(t => ({ ...t, current: t.token_id === current?.tokenId })),
        })
    })

    const currentResolved = (c: { req: { header: (n: string) => string | undefined } }) => {
        const raw = (c.req.header('authorization') ?? '').replace(/^Bearer /, '')
        return raw ? registry.resolveToken(raw) : undefined
    }

    const rejectMcpTokenIssuer = (c: {
        json: (body: { error: string; hint?: string }, status: 401 | 403) => Response
        req: { header: (n: string) => string | undefined }
    }) => {
        const current = currentResolved(c)
        if (!current || current.userId !== currentUserId()) return c.json({ error: 'unauthorized' }, 401)
        if (current.label === MCP_TOKEN_LABEL) {
            return c.json({ error: 'mcp_token_scope', hint: 'MCP 令牌不能签发或管理接入令牌' }, 403)
        }
        return null
    }

    api.get('/auth/mcp-token', c => {
        const denied = rejectMcpTokenIssuer(c)
        if (denied) return denied
        const active = registry.activeMcpToken(currentUserId())
        return c.json({
            active: !!active,
            token_id: active?.token_id ?? null,
            created_at: active?.created_at ?? null,
            last_used_at: active?.last_used_at ?? null,
        })
    })

    api.post('/auth/mcp-token', c => {
        const denied = rejectMcpTokenIssuer(c)
        if (denied) return denied
        const uid = currentUserId()
        registry.revokeMcpTokens(uid)
        const created = registry.createToken(uid, MCP_TOKEN_LABEL, null)
        registry.audit(
            'token.mcp_issued',
            '签发 MCP 接入令牌',
            clientKeyOf(c),
            meta('personal', uid, uid),
        )
        return c.json({ token: created.token, tokenId: created.tokenId, expires_at: null })
    })

    api.delete('/auth/mcp-token', c => {
        const denied = rejectMcpTokenIssuer(c)
        if (denied) return denied
        const uid = currentUserId()
        const revoked = registry.revokeMcpTokens(uid)
        if (revoked)
            registry.audit('token.revoked', '撤销 MCP 接入令牌', clientKeyOf(c), meta('personal', uid, uid))
        return c.json({ revoked: revoked > 0 })
    })

    api.post('/auth/tokens/revoke-others', c => {
        const raw = (c.req.header('authorization') ?? '').replace(/^Bearer /, '')
        const current = raw ? registry.resolveToken(raw) : undefined
        if (!current || current.userId !== currentUserId()) return c.json({ error: 'unauthorized' }, 401)
        const uid = currentUserId()
        const revoked = registry.revokeOtherTokens(uid, current.tokenId)
        if (revoked)
            registry.audit(
                'token.revoked',
                `撤销其他登录会话（${revoked} 个），保留当前会话`,
                clientKeyOf(c),
                meta('personal', uid, uid),
            )
        return c.json({ revoked })
    })

    api.delete('/auth/tokens/:tokenId', c => {
        const tokenId = c.req.param('tokenId')
        const uid = currentUserId()
        const mine = registry.listTokens(uid)
        const target = mine.find(t => t.token_id === tokenId)
        // 多用户边界：非本人的 tokenId 与不存在同等 404，绝不能凭 ID 撤销其他用户令牌。
        if (!target) return c.json({ error: 'not_found_or_already_revoked' }, 404)
        const ok = registry.revokeTokenById(tokenId)
        if (!ok) return c.json({ error: 'not_found_or_already_revoked' }, 404)
        registry.audit(
            'token.revoked',
            `撤销令牌「${target?.label ?? tokenId}」`,
            clientKeyOf(c),
            meta('personal', uid, uid),
        )
        return c.json({ revoked: true })
    })

    api.post('/auth/logout', c => {
        // 撤销当前请求使用的 token（摘要匹配）
        const uid = currentUserId()
        const header = c.req.header('authorization') ?? ''
        const token = header.startsWith('Bearer ') ? header.slice(7) : ''
        const revoked = token ? registry.revokeByRawToken(token) : false
        if (revoked)
            registry.audit(
                'token.revoked',
                '退出登录（撤销当前令牌）',
                clientKeyOf(c),
                meta('personal', uid, uid),
            )
        return c.json({ loggedOut: revoked })
    })

    // ---------- D67 账号安全：改密码 / 当前身份 ----------
    api.post('/auth/password', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { oldPassword?: string; newPassword?: string }
        if (!body.oldPassword || !body.newPassword) {
            return c.json({ error: 'old_new_password_required' }, 400)
        }
        if (body.newPassword.length < 8) return c.json({ error: 'password_too_short_min_8' }, 400)
        // 改密码是一次凭据校验 → 与登录同级的限速（key 区分场景）
        const key = `pw:${clientKeyOf(c)}`
        if (loginRateLimited(key)) return c.json({ error: 'rate_limited' }, 429)
        const uid = currentUserId()
        if (uid === SELF_USER_ID && authEnabled(adminPassword) && ctx.policy.isSelfhosted) {
            // owner + env 密码：凭据由部署环境管理，不提供在线改密
            return c.json(
                { error: 'env_password_managed_externally', hint: 'ADMIN_PASSWORD 由部署环境变量管理，请修改部署配置' },
                400,
            )
        }
        const owner = registry.findUserById(uid)
        if (!owner) return c.json({ error: 'unauthorized' }, 401)
        if (!(await verifyPasswordHash(body.oldPassword, owner.password_hash))) {
            recordLoginFailure(key)
            return c.json({ error: 'invalid_password' }, 401)
        }
        const newHash = (await hashPassword(body.newPassword)).hash
        registry.updateUserPassword(uid, newHash)
        if (uid === SELF_USER_ID) {
            // owner 双写：DB-hash 旧登录路径（{password}）与新用户名登录保持同一凭据
            registry.setSetting('admin_password_hash', newHash)
        }
        clearLoginFailures(key)
        // 红线：审计只记事件，绝不落密码
        registry.audit(
            'password.changed',
            `修改密码（${owner.username}）`,
            clientKeyOf(c),
            meta('personal', uid, uid),
        )
        return c.json({ changed: true })
    })

    api.get('/auth/me', async c => {
        const uid = currentUserId()
        const user = registry.findUserById(uid)
        const isAdmin = ctx.policy.canManageInstance(registry, uid)
        const capabilities = ctx.policy.authCapabilities(registry, uid)
        if (ctx.deployment.kind === 'cloud') {
            const snap = await ctx.entitlements.getSnapshot(uid)
            capabilities.officialAi = snap.snapshot?.officialAi === true
        }
        return c.json({
            userId: uid,
            username: user?.username ?? null,
            displayName: user?.display_name ?? null,
            role: ctx.policy.isCloud ? 'user' : (user?.role ?? (uid === SELF_USER_ID ? 'admin' : 'user')),
            isAdmin,
            registrationOpen: ctx.policy.registrationOpen(registry),
            deployMode: 'unified',
            deployment: ctx.deployment.kind,
            capabilities,
        })
    })

    // F6.2/A4-1 + DEV-05 登录：用户名登录对两种部署统一；旧无用户名密码路径仅自建兼容
    root.post('/auth/login', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            username?: string
            password?: string
            label?: string
            clientId?: string
        }
        if (!body.password) return c.json({ error: 'password_required' }, 400)
        const clientKey = clientKeyOf(c)
        const label = body.label ?? 'device'
        const clientId = normalizeClientId(body.clientId) ?? normalizeClientId(c.req.header('x-mf-device'))
        // D68 统一：username + password 是一切部署形态的默认登录（自托管=官方云，仅地址不同）
        if (body.username) {
            const key = `user:${body.username}:${clientKey}`
            if (loginRateLimited(key)) {
                const known = registry.findUserByUsername(body.username)
                store.audit(
                    'auth.rate_limited',
                    `登录被限速：${body.username}`,
                    clientKey,
                    known ? meta('personal', known.id, known.id) : meta('restricted', null, null),
                )
                return c.json({ error: 'rate_limited' }, 429)
            }
            const user = registry.findUserByUsername(body.username)
            if (!user || !(await verifyPasswordHash(body.password, user.password_hash))) {
                recordLoginFailure(key)
                // 用户不存在与密码错误同一响应：不暴露账号是否存在；但已知账号的失败可归属到本人安全记录，
                // 未知用户名的匿名失败只进入受限审计（禁止靠文本猜测归属）
                store.audit(
                    'auth.failed',
                    `登录失败：${body.username}（${label}）`,
                    clientKey,
                    user ? meta('personal', user.id, user.id) : meta('restricted', null, null),
                )
                return c.json({ error: 'invalid_password' }, 401)
            }
            if (user.disabled_at) {
                store.audit(
                    'auth.failed',
                    `停用账号尝试登录：${body.username}（${label}）`,
                    clientKey,
                    meta('personal', user.id, user.id),
                )
                return c.json({ error: 'account_disabled' }, 403)
            }
            clearLoginFailures(key)
            const created = registry.createToken(user.id, label, undefined, clientId)
            store.audit(
                'auth.login',
                `登录成功：${body.username}（${label}）`,
                clientKey,
                meta('personal', user.id, user.id),
            )
            return c.json({
                token: created.token,
                tokenId: created.tokenId,
                username: user.username,
                displayName: user.display_name,
            })
        }
        // 兼容：无 username = 旧单管理员密码登录（仅自建；官方云无此路径）
        if (!ctx.policy.legacyPasswordLoginAllowed() || ctx.policy.isCloud) {
            return c.json({ error: 'auth_disabled', hint: '请使用用户名和密码登录' }, 400)
        }
        if (authEnabled(adminPassword)) {
            const key = `admin-env:${clientKey}`
            if (loginRateLimited(key)) {
                store.audit('auth.rate_limited', '登录被限速（env 模式）', clientKey, meta('restricted', null, null))
                return c.json({ error: 'rate_limited' }, 429)
            }
            const result = login(registry, adminPassword, body.password, label, clientId)
            if ('error' in result) {
                recordLoginFailure(key)
                store.audit(
                    'auth.failed',
                    `登录失败：密码错误（${label}）`,
                    clientKey,
                    meta('restricted', null, null),
                )
                return c.json(result, result.error === 'auth_disabled' ? 400 : 401)
            }
            store.audit(
                'auth.login',
                `登录成功（${label}）`,
                clientKey,
                meta('personal', SELF_USER_ID, SELF_USER_ID),
            )
            return c.json(result)
        }
        // A4-1 DB hash 模式（生产语义首启 setup 后，自建兼容）
        if (isProductionLike() && !setupRequired(registry)) {
            const result = await loginWithDbHash(registry, body.password, label, `admin-db:${clientKey}`, clientId)
            if ('status' in result) {
                const status = result.status as 401 | 429
                if (result.error === 'rate_limited')
                    store.audit('auth.rate_limited', '登录被限速', clientKey, meta('restricted', null, null))
                else
                    store.audit(
                        'auth.failed',
                        `登录失败：密码错误（${label}）`,
                        clientKey,
                        meta('restricted', null, null),
                    )
                return c.json({ error: result.error }, status)
            }
            store.audit(
                'auth.login',
                `登录成功（${label}）`,
                clientKey,
                meta('personal', SELF_USER_ID, SELF_USER_ID),
            )
            return c.json(result)
        }
        return c.json({ error: 'auth_disabled' }, 400)
    })

    // 自助注册：仅官方云开放（自建由管理员在系统管理中添加账号）
    root.post('/auth/register', async c => {
        const clientKey = clientKeyOf(c)
        const key = `register:${clientKey}`
        // D127：限速检查前置到所有校验之前，失败统一计数
        if (loginRateLimited(key)) {
            store.audit('auth.rate_limited', '注册被限速', clientKey, meta('restricted', null, null))
            return c.json({ error: 'rate_limited' }, 429)
        }
        // D214：自建实例不开放公开注册；旧开放注册配置失效（由部署身份固化强制写 0）
        if (!ctx.policy.registrationOpen(registry)) {
            return c.json(
                {
                    error: 'register_closed',
                    hint: ctx.policy.isSelfhosted
                        ? '自建实例不开放公开注册，请由管理员在系统管理中添加账号'
                        : '该实例已关闭注册',
                },
                403,
            )
        }
        // D134：注册总人数闸（每用户一个 SQLite 文件，防分布式批量注册耗尽磁盘/CPU）
        if (registry.countUsers() >= registrationUserCap()) {
            return c.json({ error: 'user_limit_reached', hint: '该实例用户数已达上限，请联系管理员' }, 403)
        }
        const body = (await c.req.json().catch(() => ({}))) as {
            username?: string
            password?: string
            displayName?: string
            label?: string
            clientId?: string
        }
        if (!body.username || !body.password) {
            recordLoginFailure(key)
            return c.json({ error: 'username_password_required' }, 400)
        }
        if (!/^[A-Za-z0-9_-]{3,32}$/.test(body.username)) {
            recordLoginFailure(key)
            return c.json({ error: 'invalid_username', hint: '3-32 位字母/数字/-/_' }, 400)
        }
        if (body.password.length < 8) {
            recordLoginFailure(key)
            return c.json({ error: 'password_too_short_min_8' }, 400)
        }
        if (!passwordWithinLimit(body.password)) {
            recordLoginFailure(key)
            return c.json({ error: 'password_too_long', hint: '密码最多 256 字节' }, 400)
        }
        if (registry.findUserByUsername(body.username)) {
            recordLoginFailure(key)
            return c.json({ error: 'username_taken' }, 409)
        }
        // D214：云端自助注册永远只产生普通用户（首位注册者也无管理权），无引导凭据/管理员提权
        const { hash } = await hashPassword(body.password)
        const user = registry.createUser(body.username, hash, body.displayName ?? null, 'user')
        userDbs.dbFor(user.id) // 注册即建数据文件（openDb 内含同版迁移）
        const created = registry.createToken(
            user.id,
            body.label ?? 'signup',
            undefined,
            normalizeClientId(body.clientId) ?? normalizeClientId(c.req.header('x-mf-device')),
        )
        clearLoginFailures(key)
        store.audit(
            'user.registered',
            `注册账号 ${user.username}`,
            clientKey,
            meta('personal', user.id, user.id),
        )
        return c.json(
            { token: created.token, tokenId: created.tokenId, username: user.username, displayName: user.display_name },
            201,
        )
    })
}
