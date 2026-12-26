/**
 * 注册表层（D67）——跨用户共享面，全部落在主库：
 *  - users：统一用户账号（owner id=self 恒主库，其余用户独立数据文件）；
 *  - tokens：全形态令牌（自建 user_id=self；云端按用户签发/隔离列表）；
 *  - 部署级 settings：admin_password_hash / bootstrap / nav_cookie_secret——
 *    这些属于「这套部署」而非「某个用户」，云端也必须跨用户一致（nav HMAC 密钥）；
 *  - 认证类审计（auth.xxx / token.xxx / user.xxx / password.xxx）落主库 audit_log；
 *    数据类审计（导航站发布/偏好/供应商变更）仍走 Store.audit（云端随用户库）；
 *  - public_slugs：公开站点 slug → 数据属主索引（云端 /s/:slug 借此路由到用户库；
 *    自建恒 self，查询短路等价于旧行为）。
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Db } from './connection'
import { newId, now } from './connection'
import { SELF_USER_ID } from './tenancy'
import { hashPasswordSync } from '../security/password'
import type { AuditScope, EntitlementSnapshot } from '@mf/shared'

/** 令牌死行（已撤销/已过期）保留窗口：与令牌默认 30 天 TTL 同口径，留一个月审计痕迹后删除（D107） */
export const TOKEN_DEAD_RETENTION_DAYS = 30

/** D237：专用 MCP 令牌标签。此类令牌不过期，且只能访问 /mcp。 */
export const MCP_TOKEN_LABEL = 'mcp'

/** 登录会话最长有效期，与历史 30 天口径一致。 */
export const TOKEN_TTL_HOURS = 24 * 30

/**
 * 签发后几乎立刻不再使用的登录会话保护窗。
 * 真实实例里遗弃会话的最后使用距签发不超过 3 秒；60 秒覆盖慢启动首屏。
 */
export const SESSION_ABANDONED_ACTIVE_MS = 60_000

/** 遗弃会话宽限：新登录先完成首屏，过后再判定是否已被客户端丢弃。 */
export const SESSION_ABANDONED_GRACE_MS = 15 * 60_000

/** 登录会话闲置失效。过夜和周末短途保持登录；插件同步会刷新最近使用。 */
export const SESSION_IDLE_DAYS = 7

const CLIENT_ID_RE = /^[A-Za-z0-9._:-]{8,80}$/

export function normalizeClientId(value: unknown): string | undefined {
    if (typeof value !== 'string') return
    const id = value.trim()
    return CLIENT_ID_RE.test(id) ? id : undefined
}

export type UserRole = 'admin' | 'user'

export interface UserRow {
    id: string
    username: string
    password_hash: string
    display_name: string | null
    role: UserRole
    disabled_at: string | null
    created_at: string
}

/** 管理面返回的安全用户投影：绝不带 password_hash。 */
export interface AdminUserRow {
    id: string
    username: string
    display_name: string | null
    role: UserRole
    disabled_at: string | null
    created_at: string
}

export interface TokenRow {
    current?: boolean
    token_id: string
    label: string | null
    created_at: string
    expires_at: string | null
    revoked_at: string | null
    last_used_at: string | null
}

/** D214 审计归属：范围 + 操作者 + 归属主体 + 实例（缺省走受限制约，不靠用户名文本猜归属） */
export interface AuditMeta {
    scope?: AuditScope
    actorUserId?: string | null
    subjectUserId?: string | null
    instanceId?: string | null
}

export interface AuditRecord {
    id: number
    kind: string
    detail: string | null
    source: string | null
    created_at: string
    scope: AuditScope
    actor_user_id: string | null
    subject_user_id: string | null
    instance_id: string | null
}

export interface AuditQuery {
    scopes: AuditScope[]
    subjectUserId?: string | null
    actorUserId?: string | null
    limit?: number
    offset?: number
}

export interface EntitlementCacheRow {
    payload: string
    fetched_at: string
    valid_until: string
    instance_id: string
}

export interface AiReservationRow {
    request_id: string
    user_id: string
    action: string
    model: string
    estimated_points: number
    status: string
    created_at: string
    updated_at: string
    last_error: string | null
}

export function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex')
}

export class Registry {
    constructor(readonly db: Db) {}

    // ---------- D68 统一登录：owner 账号 provisioning ----------
    /**
     * 旧单管理员部署（ADMIN_PASSWORD env / settings DB hash）升级到统一用户名登录时，
     * 自动为数据属主（id='self'，主库）配一个用户名账号：username='admin'，密码=旧管理员密码。
     * 只在账号不存在时创建一次（绝不覆盖——此后 owner 就是普通用户账号，改密走 /auth/password）；
     * 旧 {password} 无用户名登录路径保留（兼容旧扩展/脚本），两路凭据等价。
     */
    ensureOwnerAccount(adminPassword?: string): void {
        if (this.findUserById(SELF_USER_ID)) return
        const hash = adminPassword ? hashPasswordSync(adminPassword) : this.getSetting('admin_password_hash')
        if (!hash) return // 未配置旧管理员（纯注册模式）→ 无需 provisioning
        this.db
            .prepare(
                'INSERT INTO users (id, username, password_hash, display_name, role, created_at) VALUES (?,?,?,?,?,?)',
            )
            .run(SELF_USER_ID, 'admin', hash, '管理员', 'admin', now())
    }

    countUsers(): number {
        const row = this.db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }
        return row.c
    }

    // ---------- 用户账号（users） ----------
    createUser(username: string, passwordHash: string, displayName?: string | null, role: UserRole = 'user'): UserRow {
        const row: UserRow = {
            id: newId(),
            username,
            password_hash: passwordHash,
            display_name: displayName?.slice(0, 32) || null,
            role,
            disabled_at: null,
            created_at: now(),
        }
        this.db
            .prepare(
                'INSERT INTO users (id, username, password_hash, display_name, role, disabled_at, created_at) VALUES (?,?,?,?,?,?,?)',
            )
            .run(row.id, row.username, row.password_hash, row.display_name, row.role, null, row.created_at)
        return row
    }

    findUserByUsername(username: string): UserRow | undefined {
        return this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(username) as
            UserRow | undefined
    }

    findUserById(id: string): UserRow | undefined {
        return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined
    }

    updateUserPassword(id: string, passwordHash: string): void {
        this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id)
    }

    listUsers(): AdminUserRow[] {
        return this.db
            .prepare(
                'SELECT id, username, display_name, role, disabled_at, created_at FROM users ORDER BY created_at, id',
            )
            .all() as unknown as AdminUserRow[]
    }

    countActiveAdmins(exceptId?: string): number {
        const row = this.db
            .prepare(
                "SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND disabled_at IS NULL AND id != COALESCE(?, '')",
            )
            .get(exceptId ?? null) as { c: number }
        return row.c
    }

    setUserDisabled(id: string, disabled: boolean): void {
        this.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? now() : null, id)
    }

    setUserRole(id: string, role: UserRole): void {
        this.db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, id)
    }

    /** 当前身份是否可进系统管理；旧 dev/无账号的 self 保留本机管理员语义。 */
    isAdmin(id: string): boolean {
        const user = this.findUserById(id)
        return user ? user.role === 'admin' && !user.disabled_at : id === SELF_USER_ID
    }

    /** D73：持久化注册策略优先；未设置时兼容 MF_REGISTER_OPEN 作为初始默认值。 */
    registrationOpen(): boolean {
        const saved = this.getSetting('registration_open')
        if (saved !== null) return saved === '1'
        return !['0', 'false'].includes((process.env.MF_REGISTER_OPEN ?? '1').toLowerCase())
    }

    setRegistrationOpen(open: boolean): void {
        this.setSetting('registration_open', open ? '1' : '0')
    }

    /** 后台任务遍历口径：自建 = [self]（主库）；云端 = 全部已注册用户 */
    /** 后台任务遍历口径：owner 主库（恒含，即便未 provisioning）+ 全部注册用户（各自数据文件） */
    listUserIds(): string[] {
        const users = (
            this.db.prepare('SELECT id FROM users WHERE disabled_at IS NULL').all() as Array<{ id: string }>
        ).map(r => r.id)
        return [SELF_USER_ID, ...users.filter(id => id !== SELF_USER_ID)]
    }

    // ---------- 令牌（DEV-05 语义不变，新增 user 归属） ----------
    /**
     * 签发令牌：原值只在返回时出现一次，库中仅存 SHA-256 摘要与随机非密 ID。
     * ttlHours 默认 30 天；null = 不过期。带 clientId 时替换同一客户端的旧登录会话。
     */
    createToken(
        userId: string,
        label: string,
        ttlHours: number | null = TOKEN_TTL_HOURS,
        clientId?: string | null,
    ): { token: string; tokenId: string } {
        const token = randomBytes(32).toString('base64url')
        const tokenId = newId()
        const expiresAt = ttlHours !== null ? new Date(Date.now() + ttlHours * 3600_000).toISOString() : null
        const boundClient = label === MCP_TOKEN_LABEL ? null : (normalizeClientId(clientId) ?? null)
        if (boundClient) this.replaceClientSessions(userId, boundClient)
        this.db
            .prepare(
                'INSERT INTO tokens (token, token_id, token_hash, label, user_id, created_at, expires_at, client_id) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run(tokenId, tokenId, hashToken(token), label, userId, now(), expiresAt, boundClient)
        return { token, tokenId }
    }

    /** 同一客户端再次登录时收回旧登录会话，不影响其他设备和 MCP 令牌。 */
    replaceClientSessions(userId: string, clientId: string): number {
        return Number(
            this.db
                .prepare(
                    `UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL
                     AND IFNULL(label, '') != ?`,
                )
                .run(now(), userId, clientId, MCP_TOKEN_LABEL).changes,
        )
    }

    /** 把尚未绑定的当前令牌记到这个客户端，便于下次登录替换。 */
    bindClientId(tokenId: string, clientId: unknown): void {
        const id = normalizeClientId(clientId)
        if (!id) return
        this.db
            .prepare(
                `UPDATE tokens SET client_id = ? WHERE token_id = ? AND client_id IS NULL AND revoked_at IS NULL
                 AND IFNULL(label, '') != ?`,
            )
            .run(id, tokenId, MCP_TOKEN_LABEL)
    }

    /** 校验令牌：摘要匹配 + 未撤销 + 未过期 + 未闲置/遗弃；命中时更新 last_used_at；返回归属用户 */
    resolveToken(token: string): { tokenId: string; label: string | null; userId: string } | undefined {
        const digest = hashToken(token)
        const row = this.db
            .prepare(
                `SELECT t.token_id, t.label, t.user_id, t.expires_at, t.revoked_at, t.created_at, t.last_used_at, u.disabled_at
         FROM tokens t LEFT JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`,
            )
            .get(digest) as
            | {
                  token_id: string
                  label: string | null
                  user_id: string | null
                  expires_at: string | null
                  revoked_at: string | null
                  created_at: string
                  last_used_at: string | null
                  disabled_at: string | null
              }
            | undefined
        if (!row || row.revoked_at || row.disabled_at) return undefined
        if (row.expires_at && row.expires_at <= now()) return undefined
        if (this.loginSessionIdle(row)) {
            this.revokeTokenById(row.token_id)
            return undefined
        }
        this.db.prepare('UPDATE tokens SET last_used_at = ? WHERE token_id = ?').run(now(), row.token_id)
        return { tokenId: row.token_id, label: row.label, userId: row.user_id ?? SELF_USER_ID }
    }

    private loginSessionIdle(row: {
        label: string | null
        created_at: string
        last_used_at: string | null
        expires_at: string | null
    }): boolean {
        if (row.label === MCP_TOKEN_LABEL || row.expires_at === null) return false
        const used = Date.parse(row.last_used_at ?? row.created_at)
        return Number.isFinite(used) && Date.now() - used >= SESSION_IDLE_DAYS * 86400_000
    }

    /** 撤销已遗弃或闲置的登录会话；MCP 与仍在使用的会话保留。 */
    sweepStaleLoginSessions(nowTs = Date.now()): number {
        const rows = this.db
            .prepare(
                `SELECT token_id, label, created_at, last_used_at, expires_at FROM tokens
                 WHERE revoked_at IS NULL AND IFNULL(label, '') != ?`,
            )
            .all(MCP_TOKEN_LABEL) as Array<{
            token_id: string
            label: string | null
            created_at: string
            last_used_at: string | null
            expires_at: string | null
        }>
        let revoked = 0
        for (const row of rows) {
            if (!row.expires_at || row.expires_at <= new Date(nowTs).toISOString()) continue
            const created = Date.parse(row.created_at)
            const used = Date.parse(row.last_used_at ?? row.created_at)
            if (!Number.isFinite(created) || !Number.isFinite(used)) continue
            const abandoned =
                nowTs - created >= SESSION_ABANDONED_GRACE_MS && used - created <= SESSION_ABANDONED_ACTIVE_MS
            const idle = nowTs - used >= SESSION_IDLE_DAYS * 86400_000
            if ((abandoned || idle) && this.revokeTokenById(row.token_id)) revoked++
        }
        return revoked
    }

    /** 兼容旧中间件签名：仅判有效与否 */
    hasToken(token: string): boolean {
        return this.resolveToken(token) !== undefined
    }

    /** 一次性票据兑换时按原会话 ID 复验，避免拉取整份登录历史。 */
    activeSession(userId: string, tokenId: string): boolean {
        const row = this.db.prepare(`SELECT t.label, t.created_at, t.last_used_at, t.expires_at, t.revoked_at, u.disabled_at
            FROM tokens t JOIN users u ON u.id=t.user_id
            WHERE t.user_id=? AND t.token_id=?`).get(userId, tokenId) as
            | {
                  label: string | null
                  created_at: string
                  last_used_at: string | null
                  expires_at: string | null
                  revoked_at: string | null
                  disabled_at: string | null
              }
            | undefined
        if (!row || row.revoked_at || row.disabled_at) return false
        if (row.expires_at && row.expires_at <= now()) return false
        if (this.loginSessionIdle(row)) {
            this.revokeTokenById(tokenId)
            return false
        }
        return true
    }

    /** 令牌列表；userId 给定时只看该用户（云端「我的令牌」） */
    listTokens(userId?: string): TokenRow[] {
        this.sweepStaleLoginSessions()
        const rows = userId
            ? this.db
                  .prepare(
                      'SELECT token_id, label, created_at, expires_at, revoked_at, last_used_at FROM tokens WHERE user_id = ? ORDER BY created_at DESC',
                  )
                  .all(userId)
            : this.db
                  .prepare(
                      'SELECT token_id, label, created_at, expires_at, revoked_at, last_used_at FROM tokens ORDER BY created_at DESC',
                  )
                  .all()
        return rows as unknown as TokenRow[]
    }

    /**
     * D107：令牌死行保留裁剪——此前只撤销不删除，死行无限累积（真实实例 8 天累积 958 行）。
     * 只删「已撤销或已过期且超过保留窗口」的死行；未撤销且未过期的令牌（含不过期令牌）永不受影响。
     * 每日随 startRetentionPrune 执行（registry 是主库部署级状态，不进逐用户循环）。
     */
    pruneDeadTokens(nowTs = Date.now()): number {
        const cutoff = new Date(nowTs - TOKEN_DEAD_RETENTION_DAYS * 86400_000).toISOString()
        const res = this.db
            .prepare(
                'DELETE FROM tokens WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR (expires_at IS NOT NULL AND expires_at < ?)',
            )
            .run(cutoff, cutoff)
        return Number(res.changes)
    }

    revokeTokenById(tokenId: string): boolean {
        const r = this.db
            .prepare('UPDATE tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL')
            .run(now(), tokenId)
        return Number(r.changes) > 0
    }

    /** 按原值撤销（logout：当前请求携带的 token） */
    revokeByRawToken(token: string): boolean {
        const r = this.db
            .prepare('UPDATE tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
            .run(now(), hashToken(token))
        return Number(r.changes) > 0
    }

    revokeAllTokensForUser(userId: string): number {
        const r = this.db
            .prepare('UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
            .run(now(), userId)
        return Number(r.changes)
    }

    revokeOtherTokens(userId: string, currentTokenId: string): number {
        return Number(
            this.db
                .prepare(
                    `UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND token_id != ? AND revoked_at IS NULL
                     AND (expires_at IS NULL OR expires_at > ?) AND IFNULL(label, '') != ?`,
                )
                .run(now(), userId, currentTokenId, now(), MCP_TOKEN_LABEL).changes,
        )
    }

    /** 当前用户仍有效的 MCP 令牌（不含原值） */
    activeMcpToken(userId: string): TokenRow | undefined {
        return this.listTokens(userId).find(
            t => t.label === MCP_TOKEN_LABEL && !t.revoked_at && (!t.expires_at || t.expires_at > now()),
        )
    }

    /** 撤销该用户全部未撤销的 MCP 令牌 */
    revokeMcpTokens(userId: string): number {
        return Number(
            this.db
                .prepare(
                    `UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND label = ? AND revoked_at IS NULL`,
                )
                .run(now(), userId, MCP_TOKEN_LABEL).changes,
        )
    }

    // ---------- 部署级 settings（与 Store 的用户级 settings 同表不同库：主库） ----------
    getSetting(key: string): string | null {
        const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
            { value: string } | undefined
        return row?.value ?? null
    }

    setSetting(key: string, value: string): void {
        this.db
            .prepare(
                'INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
            )
            .run(key, value)
    }

    /** 仅在未设置时写入（setup 原子幂等）；false = 已存在 */
    setSettingOnce(key: string, value: string): boolean {
        const r = this.db
            .prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO NOTHING')
            .run(key, value)
        return Number(r.changes) > 0
    }

    deleteSetting(key: string): void {
        this.db.prepare('DELETE FROM settings WHERE key = ?').run(key)
    }

    // ---------- 审计（主库 audit_log；D214 范围/操作者/主体/实例） ----------
    audit(kind: string, detail: string, source?: string | null, meta: AuditMeta = {}): void {
        const instanceId = meta.instanceId ?? this.getSetting('instance_id')
        this.db
            .prepare(
                `INSERT INTO audit_log
           (kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id)
         VALUES (?,?,?,?,?,?,?,?)`,
            )
            .run(
                kind,
                detail.slice(0, 300),
                source?.slice(0, 100) ?? null,
                now(),
                meta.scope ?? 'restricted',
                meta.actorUserId ?? null,
                meta.subjectUserId ?? null,
                instanceId,
            )
    }

    private auditWhere(q: Pick<AuditQuery, 'scopes' | 'subjectUserId' | 'actorUserId'>): {
        where: string
        args: Array<string>
    } {
        const clauses = [`scope IN (${q.scopes.map(() => '?').join(',')})`]
        const args: string[] = [...q.scopes]
        if (q.subjectUserId) {
            clauses.push('subject_user_id = ?')
            args.push(q.subjectUserId)
        }
        if (q.actorUserId) {
            clauses.push('actor_user_id = ?')
            args.push(q.actorUserId)
        }
        return { where: clauses.join(' AND '), args }
    }

    queryAudit(q: AuditQuery): AuditRecord[] {
        const { where, args } = this.auditWhere(q)
        const limit = Math.min(Math.max(1, Math.trunc(q.limit ?? 25)), 2000)
        const offset = Math.max(0, Math.trunc(q.offset ?? 0))
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(...args, limit, offset) as unknown as AuditRecord[]
    }

    countAudit(q: Pick<AuditQuery, 'scopes' | 'subjectUserId' | 'actorUserId'>): number {
        const { where, args } = this.auditWhere(q)
        const row = this.db.prepare(`SELECT COUNT(*) AS c FROM audit_log WHERE ${where}`).get(...args) as { c: number }
        return row.c
    }

    getAuditById(id: number): AuditRecord | undefined {
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log WHERE id = ?`,
            )
            .get(id) as AuditRecord | undefined
    }

    /** 兼容旧调用：按时间倒序返回（含全部范围；D214 起新查询走 queryAudit/countAudit） */
    listAudit(limit = 100): AuditRecord[] {
        return this.db
            .prepare(
                `SELECT id, kind, detail, source, created_at, scope, actor_user_id, subject_user_id, instance_id
         FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?`,
            )
            .all(Math.min(Math.max(1, Math.trunc(limit)), 2000)) as unknown as AuditRecord[]
    }

    // ---------- D214 云端权益缓存与 AI 预留对账台账（主库） ----------
    saveEntitlementCache(
        userId: string,
        snapshot: EntitlementSnapshot,
        fetchedAt: string,
        instanceId: string,
    ): void {
        this.db
            .prepare(
                `INSERT INTO ops_entitlement_cache (user_id, payload, fetched_at, valid_until, instance_id)
         VALUES (?,?,?,?,?)
         ON CONFLICT(user_id) DO UPDATE SET
           payload = excluded.payload, fetched_at = excluded.fetched_at,
           valid_until = excluded.valid_until, instance_id = excluded.instance_id`,
            )
            .run(userId, JSON.stringify(snapshot), fetchedAt, snapshot.validUntil, instanceId)
    }

    getEntitlementCache(userId: string): EntitlementCacheRow | undefined {
        return this.db
            .prepare('SELECT payload, fetched_at, valid_until, instance_id FROM ops_entitlement_cache WHERE user_id = ?')
            .get(userId) as EntitlementCacheRow | undefined
    }

    createAiReservation(input: {
        requestId: string
        userId: string
        action: string
        model: string
        estimatedPoints: number
        status: string
        lastError?: string | null
    }): boolean {
        const ts = now()
        return this.db
            .prepare(
                `INSERT INTO ops_ai_reservation
           (request_id, user_id, action, model, estimated_points, status, created_at, updated_at, last_error)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(request_id) DO NOTHING`,
            )
            .run(
                input.requestId,
                input.userId,
                input.action,
                input.model,
                input.estimatedPoints,
                input.status,
                ts,
                ts,
                input.lastError ?? null,
            ).changes === 1
    }

    touchAiReservation(requestId: string, expectedStatus: string, error: string | null): void {
        this.db.prepare(
            'UPDATE ops_ai_reservation SET updated_at = ?, last_error = ? WHERE request_id = ? AND status = ?',
        ).run(now(), error?.slice(0, 300) ?? null, requestId, expectedStatus)
    }

    updateAiReservation(requestId: string, status: string, lastError?: string | null): void {
        this.db
            .prepare('UPDATE ops_ai_reservation SET status = ?, last_error = ?, updated_at = ? WHERE request_id = ?')
            .run(status, lastError?.slice(0, 300) ?? null, now(), requestId)
    }

    getAiReservation(requestId: string): AiReservationRow | undefined {
        return this.db.prepare('SELECT * FROM ops_ai_reservation WHERE request_id = ?').get(requestId) as
            | AiReservationRow
            | undefined
    }

    listPendingAiReservations(limit = 100): AiReservationRow[] {
        return this.db
            .prepare(
                `SELECT * FROM ops_ai_reservation WHERE status IN ('reserving','pending','unknown','settling','releasing')
         ORDER BY updated_at ASC LIMIT ?`,
            )
            .all(Math.min(Math.max(1, Math.trunc(limit)), 1000)) as unknown as AiReservationRow[]
    }

    // ---------- 公开站点 slug 索引（云端跨用户路由；自建恒 self） ----------
    setSlugOwner(slug: string, userId: string): void {
        this.db
            .prepare(
                'INSERT INTO public_slugs (slug, user_id, updated_at) VALUES (?,?,?) ON CONFLICT(slug) DO UPDATE SET user_id = excluded.user_id, updated_at = excluded.updated_at',
            )
            .run(slug, userId, now())
    }

    deleteSlug(slug: string): void {
        this.db.prepare('DELETE FROM public_slugs WHERE slug = ?').run(slug)
    }

    slugOwner(slug: string): string | null {
        const row = this.db.prepare('SELECT user_id FROM public_slugs WHERE slug = ?').get(slug) as
            { user_id: string } | undefined
        return row?.user_id ?? null
    }
}
