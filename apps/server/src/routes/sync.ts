/**
 * 多端同步协议：变更日志 push / pull（游标缺口与库代际校验 → reset_required）、
 * 一致性快照（固定水位）、浏览器侧 diff 落库（/sync/apply，幂等）。
 */
import type { Hono } from 'hono'
import { applySyncMutations } from '../services/sync-apply'
import type { RouteContext } from './context'

export function mountSync(api: Hono, ctx: RouteContext): void {
    const { store } = ctx

    // ---------- F1.7 多端同步（变更日志 + 游标） ----------
    api.post('/sync/push', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            device?: string
            changes?: Array<{ entity: string; entity_id: string; op: string; payload?: unknown }>
        }
        if (!body.device || !Array.isArray(body.changes)) {
            return c.json({ error: 'invalid_request' }, 400)
        }
        for (const ch of body.changes) {
            store.recordChange(ch.entity, ch.entity_id, ch.op, ch.payload, body.device)
        }
        return c.json({ applied: body.changes.length, cursor: store.maxChangeId() })
    })

    api.get('/sync/pull', c => {
        const cursor = Number(c.req.query('cursor') ?? 0)
        const device = c.req.query('device') ?? c.req.header('x-mf-device') ?? null
        // D81 §3-C：游标缺口检测 + 库代际校验——过期游标返回 reset_required，
        // 端侧走快照恢复协议（保留本地未提交操作，快照重建后重放），不静默跳事件。
        const minAvailableId = store.minChangeId()
        const maxChangeId = store.maxChangeId()
        const generation = store.syncGeneration()
        const clientGen = c.req.query('gen')
        const gap =
            (minAvailableId !== null && cursor < minAvailableId - 1) || // 裁剪边界越过
            (minAvailableId === null && cursor > 0) || // 日志被清空但设备有历史
            cursor > maxChangeId || // DB 恢复/回退（游标在未来）
            (clientGen !== undefined && clientGen !== generation) // 库代际不符（DB 替换）
        if (gap) {
            return c.json({ reset_required: true, items: [], cursor, minAvailableId, maxChangeId, generation })
        }
        return c.json({ ...store.pullChanges(cursor, device), minAvailableId, maxChangeId, generation })
    })

    /** D81 §3-C：一致性快照 + 固定水位（读事务内取数，快照完成后只拉水位之后的变更） */
    api.get('/sync/snapshot', c => c.json(store.syncSnapshot()))

    /** D46 双向同步：浏览器侧 diff 落库（幂等；变更日志带发起设备，不回声） */
    api.post('/sync/apply', async c => {
        const body = (await c.req.json().catch(() => null)) as {
            deviceId?: string
            mutations?: unknown[]
        } | null
        if (!body?.deviceId || !Array.isArray(body.mutations)) {
            return c.json({ error: 'deviceId_mutations_required' }, 400)
        }
        if (body.mutations.length > 2000) return c.json({ error: 'too_many_mutations' }, 400)
        return c.json(applySyncMutations(store, body.deviceId, body.mutations))
    })
}
