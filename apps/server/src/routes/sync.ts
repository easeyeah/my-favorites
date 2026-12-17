/**
 * 多端同步协议：变更日志 pull（游标缺口与库代际校验 → reset_required）、
 * 一致性快照（固定水位）、浏览器侧 diff 落库（/sync/apply，幂等）。
 * D137⑤-3：legacy /sync/push 直推端点已撤（零生产调用方，D81 起端侧统一走 /sync/apply）。
 */
import { currentUserId } from '../db/tenancy'
import type { Hono } from 'hono'
import { applySyncMutations } from '../services/sync-apply'
import type { RouteContext } from './context'
import { trackOperationFinished, trackSyncConverged } from '../services/analytics'

export function mountSync(api: Hono, ctx: RouteContext): void {
    const { store } = ctx

    api.post('/sync/order', async c => {
        const body = await c.req.json().catch(() => null)
        const validIds = (ids: unknown): ids is string[] =>
            Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length
        if (!validIds(body?.folders) || !validIds(body?.bookmarks) || typeof body.deviceId !== 'string')
            return c.json({ error: 'invalid_order', hint: '请检查目录和书签 ID 是否重复或缺失' }, 400)
        if (store.getPref('sync_paused') === true)
            return c.json({ error: 'sync_paused', hint: '请先在管理台恢复同步' }, 409)
        if (body.generation !== store.syncGeneration())
            return c.json({ error: 'reset_required', hint: '书签库已更换，请重新同步' }, 409)
        const changed = store.saveBrowserOrder(body.folders, body.bookmarks)
        if (changed) ctx.hub.publish({
            entity: 'browser_order', entity_id: '', op: 'change', device: body.deviceId, user: currentUserId(),
        })
        return c.json({ changed })
    })

    // ---------- F1.7 多端同步（变更日志 + 游标） ----------
    api.get('/sync/pull', async c => {
        const cursor = Number(c.req.query('cursor') ?? 0)
        const device = c.req.query('device') ?? c.req.header('x-mf-device') ?? null
        // D148：服务端同步暂停闸（prefs.sync_paused）——事故止血时冻结双向数据流，无需扩展自觉；
        // 默认不存在=不拦，历史设备零误伤（device 表的 sync_enabled 默认 0 无法区分「未开启」与「已关闭」）
        if (store.getPref('sync_paused') === true) {
            return c.json({ sync_off: true, items: [], cursor, minAvailableId: null, maxChangeId: null, generation: store.syncGeneration() })
        }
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
        const pulled = store.pullChanges(cursor, device)
        if (ctx.deployment.kind === 'cloud') {
            // D214：到期/超额/无有效权益时禁止向浏览器传播删除；游标照常前进，避免恢复后补发旧删除
            const allowDelete = await ctx.entitlements.canPropagateDelete(
                currentUserId(),
                store.countBookmarks().total,
            )
            if (!allowDelete) {
                pulled.items = pulled.items.filter(item => !String(item.op).includes('delete'))
            }
        }
        return c.json({ ...pulled, minAvailableId, maxChangeId, generation })
    })

    /** D81 §3-C：一致性快照 + 固定水位（读事务内取数，快照完成后只拉水位之后的变更） */
    api.get('/sync/snapshot', c => c.json(store.syncSnapshot()))

    /** D46 双向同步：浏览器侧 diff 落库（幂等；变更日志带发起设备，不回声） */
    api.post('/sync/apply', async c => {
        const started = Date.now()
        const body = (await c.req.json().catch(() => null)) as {
            deviceId?: string
            mutations?: unknown[]
        } | null
        if (!body?.deviceId || !Array.isArray(body.mutations)) {
            return c.json({ error: 'deviceId_mutations_required' }, 400)
        }
        if (body.mutations.length > 2000) return c.json({ error: 'too_many_mutations' }, 400)
        // D148：暂停闸——浏览器→库 同步写入冻结
        if (store.getPref('sync_paused') === true) return c.json({ error: 'sync_paused', hint: '服务端已暂停同步，请在管理台排查后恢复' }, 409)
        const applied = applySyncMutations(store, body.deviceId, body.mutations)
        const ok = applied.results.every(r => r.status === 'ok' || r.status === 'bound' || r.status === 'noop')
        const kinds = new Set(
            body.mutations
                .map(m => String((m as { kind?: unknown })?.kind ?? ''))
                .filter(Boolean),
        )
        const opKind = kinds.size === 0
            ? 'other'
            : kinds.size > 1
              ? 'mixed'
              : ([...kinds][0]!.includes('.create') ? 'create' : [...kinds][0]!.includes('.update') ? 'update' : [...kinds][0]!.includes('.move') ? 'move' : [...kinds][0]!.includes('.delete') ? 'delete' : 'other')
        const firstErr = applied.results.find(r => r.status === 'failed' || r.status === 'conflict' || r.status === 'skipped')
        const errorCode = !ok
            ? firstErr?.status === 'conflict'
                ? 'conflict'
                : firstErr?.error?.includes('invalid')
                  ? 'invalid'
                  : 'other'
            : undefined
        trackSyncConverged(store, {
            direction: 'push',
            opKind,
            ok,
            durationMs: Date.now() - started,
            backlog: store.browserOpsBacklog().pending,
            ...(errorCode ? { errorCode } : {}),
        })
        trackOperationFinished(store, 'sync', Date.now() - started, ok, {
            ...(errorCode ? { errorCode } : {}),
            routeTemplate: '/api/v1/sync/apply',
        })
        return c.json(applied)
    })
}
