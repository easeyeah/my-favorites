/**
 * D214 运营服务内部接口（根级 /internal/v1，不走用户 Bearer）：
 *  - 仅官方云部署且配置了服务凭据时存在；自建/未配置一律 404；
 *  - 必须通过工作负载身份校验（实例 ID + 时间戳 + nonce + HMAC 签名）；
 *  - 仅可读实例审计与受限审计（旧记录、匿名失败）；禁止读取个人审计/书签正文，
 *    也不提供代用户导出等特权接口。
 */
import type { Context, Hono } from 'hono'
import type { AuditEventDto, AuditPageDto, AuditScope } from '@mf/shared'
import { verifyInboundOpsRequest } from '../deployment/ops-client'
import type { AuditRecord } from '../db/registry'
import type { RouteContext } from './context'

function toDto(e: AuditRecord): AuditEventDto {
    return {
        id: e.id,
        eventId: `registry:${e.id}`,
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

export function mountInternalOps(root: Hono, ctx: RouteContext): void {
    const serviceToken = ctx.deployment.serviceToken
    if (ctx.deployment.kind !== 'cloud' || !serviceToken) return
    const { registry, deployment } = ctx

    const authorize = async (c: Context): Promise<Response | null> => {
        const url = new URL(c.req.url)
        const method = c.req.method.toUpperCase()
        const body = method === 'GET' || method === 'HEAD' ? '' : await c.req.text()
        const verdict = verifyInboundOpsRequest({
            instanceId: deployment.instanceId,
            serviceToken,
            method,
            path: url.pathname + url.search,
            body,
            headers: { get: name => c.req.header(name) },
        })
        if (verdict.ok) return null
        return c.json(
            {
                error: verdict.error,
                hint: '运营内部接口需要有效的工作负载身份签名；缺少或伪造身份不会获得任何特权或官方资源',
            },
            401,
        )
    }

    root.get('/internal/v1/audit', async c => {
        const denied = await authorize(c)
        if (denied) return denied
        const limit = positiveInt(c.req.query('limit'), 25, 500)
        const requestedPage = positiveInt(c.req.query('page'), 1, Number.MAX_SAFE_INTEGER)
        const scopeParam = c.req.query('scope')
        let scopes: AuditScope[]
        if (scopeParam === 'instance') scopes = ['instance']
        else if (scopeParam === 'restricted') scopes = ['restricted']
        else if (scopeParam === undefined || scopeParam === 'all') scopes = ['instance', 'restricted']
        else if (scopeParam === 'personal') {
            return c.json(
                { error: 'audit_scope_forbidden', hint: '运营员工无权读取个人安全记录与私人内容' },
                403,
            )
        } else {
            return c.json({ error: 'invalid_scope' }, 400)
        }
        const total = registry.countAudit({ scopes })
        const totalPages = Math.max(1, Math.ceil(total / limit))
        const page = Math.min(requestedPage, totalPages)
        const offset = (page - 1) * limit
        const events = registry.queryAudit({ scopes, limit, offset }).map(toDto)
        const body: AuditPageDto = { events, total, page, pageSize: limit, totalPages }
        return c.json(body)
    })

    root.get('/internal/v1/audit/:eventId', async c => {
        const denied = await authorize(c)
        if (denied) return denied
        const raw = c.req.param('eventId')
        const m = /^(?:registry:)?(\d+)$/.exec(raw)
        if (!m) return c.json({ error: 'invalid_event_id' }, 400)
        const row = registry.getAuditById(Number(m[1]))
        if (!row) return c.json({ error: 'audit_event_not_found' }, 404)
        // 运营员工只能看实例/受限审计；个人记录/越界请求一律不暴露
        if (row.scope !== 'instance' && row.scope !== 'restricted') {
            return c.json({ error: 'audit_event_not_found' }, 404)
        }
        return c.json(toDto(row))
    })
}
