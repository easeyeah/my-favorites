/**
 * 操作审计日志（D58；D214 范围/归属/实例隔离）：
 *  - 个人记录：只返回 scope=personal 且 subject=当前用户（合并主库 + 本人用户库，SQL 先过滤再统计分页）
 *  - 实例审计：自建实例管理员可读 instance + restricted（含旧记录与匿名失败）；官方云无实例管理员
 *  - 详情：同一授权口径；跨用户或越权一律不可见
 *  - 运营员工审计走根级 /internal/v1/audit（服务身份校验，见 internal-ops.ts）
 */
import type { Hono } from 'hono'
import type { AuditEventDto, AuditPageDto } from '@mf/shared'
import type { AuditRecord } from '../db/registry'
import { currentUserId } from '../db/tenancy'
import type { RouteContext } from './context'

function toDto(e: AuditRecord, prefix: 'registry' | 'user'): AuditEventDto {
    return {
        id: e.id,
        eventId: `${prefix}:${e.id}`,
        kind: e.kind,
        detail: e.detail,
        source: e.source,
        created_at: e.created_at,
        scope: e.scope,
        actorUserId: e.actor_user_id,
        subjectUserId: e.subject_user_id,
        instanceId: e.instance_id,
    }
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
    const n = Number(value)
    return Number.isSafeInteger(n) && n > 0 ? Math.min(n, max) : fallback
}

function sortEvents(a: AuditEventDto, b: AuditEventDto): number {
    return (
        b.created_at.localeCompare(a.created_at) ||
        b.id - a.id ||
        a.eventId.localeCompare(b.eventId)
    )
}

export function mountAudit(api: Hono, ctx: RouteContext): void {
    const { store, registry } = ctx

    api.get('/audit', c => {
        const limit = positiveInt(c.req.query('limit'), 25, 500)
        const requestedPage = positiveInt(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
        const rawScope = c.req.query('scope') ?? 'personal'
        if (!['personal', 'instance', 'restricted'].includes(rawScope)) {
            return c.json({ error: 'invalid_scope', hint: 'scope 仅支持 personal / instance / restricted' }, 400)
        }
        const uid = currentUserId()

        let total: number
        let events: AuditEventDto[]
        let page: number

        if (rawScope === 'personal') {
            const sameDb = store.db === registry.db
            const regCount = registry.countAudit({ scopes: ['personal'], subjectUserId: uid })
            const userCount = sameDb
                ? 0
                : store.countAudit({ scopes: ['personal'], subjectUserId: uid })
            total = regCount + userCount
            const totalPages = Math.max(1, Math.ceil(total / limit))
            page = Math.min(requestedPage, totalPages)
            const offset = (page - 1) * limit
            const read = (source: 'registry' | 'user', start: number, size: number) =>
                (source === 'registry' ? registry : store)
                    .queryAudit({ scopes: ['personal'], subjectUserId: uid, limit: size, offset: start })
                    .map(e => toDto(e, source))
            // 二分定位全局 offset 之前主库所占条数。主库下一条若比用户库已跳过的
            // 最后一条更新，说明跳过的主库行还不够。每库只取一页，不截断历史。
            let low = Math.max(0, offset - userCount)
            let high = Math.min(offset, regCount)
            while (low < high) {
                const mid = Math.floor((low + high) / 2)
                const nextRegistry = read('registry', mid, 1)[0]!
                const lastUser = read('user', offset - mid - 1, 1)[0]!
                if (sortEvents(nextRegistry, lastUser) < 0) low = mid + 1
                else high = mid
            }
            const regRows = low < regCount ? read('registry', low, limit) : []
            const userRows = offset - low < userCount ? read('user', offset - low, limit) : []
            events = [...regRows, ...userRows].sort(sortEvents).slice(0, limit)
        } else {
            // D218：用户 API 不再提供实例/受限审计（运营走 /internal/v1/audit）
            return c.json(
                {
                    error: 'instance_audit_gone',
                    hint: '实例审计已从用户管理台拆除；员工审计在运营端',
                },
                410,
            )
        }

        const totalPages = Math.max(1, Math.ceil(total / limit))
        const body: AuditPageDto = {
            events,
            total,
            page,
            pageSize: limit,
            totalPages,
        }
        return c.json(body)
    })

    // 审计详情（同一授权口径：个人仅本人；实例/受限仅实例管理员）
    api.get('/audit/:eventId', c => {
        const raw = c.req.param('eventId')
        const m = /^(registry|user):(\d+)$/.exec(raw)
        if (!m) return c.json({ error: 'invalid_event_id' }, 400)
        const prefix = m[1] as 'registry' | 'user'
        const id = Number(m[2])
        const uid = currentUserId()
        // 自建 owner 的用户库 = 主库：personal 列表统一发 registry: 前缀，
        // 若接受 user: 前缀会与主库同 id 记录串号，故同库时不接受 user: 事件 ID
        if (prefix === 'user' && store.db === registry.db) {
            return c.json({ error: 'audit_event_not_found' }, 404)
        }
        const row = prefix === 'registry' ? registry.getAuditById(id) : store.getAuditById(id)
        if (!row) return c.json({ error: 'audit_event_not_found' }, 404)
        if (row.scope === 'personal') {
            if (row.subject_user_id !== uid) return c.json({ error: 'audit_event_not_found' }, 404)
            return c.json(toDto(row, prefix))
        }
        // D218：instance / restricted 不向用户台开放（运营走 internal）
        return c.json(
            {
                error: 'instance_audit_gone',
                hint: '实例审计已从用户管理台拆除；员工审计在运营端',
            },
            410,
        )
    })
}
