/**
 * 浏览器镜像通道（扩展 ↔ 服务端）：设备注册与同步开关、书签 / 目录身份映射、
 * 待执行操作（拉取 → 执行 → 回执）、书签重排。
 */
import type { Hono } from 'hono'
import { currentUserId } from '../db/tenancy'
import { enqueueBrowserReorder } from '../services/organize/organize'
import type { RouteContext } from './context'

export function mountBrowser(api: Hono, ctx: RouteContext): void {
    const { store } = ctx

    api.post('/devices/register', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { deviceId?: string; label?: string }
        if (!body.deviceId || body.deviceId.length < 8) {
            return c.json({ error: 'deviceId_required' }, 400)
        }
        store.ensureDevice(body.deviceId, body.label)
        return c.json({ ok: true })
    })

    /**
     * A2-3/A2-4 待执行操作（浏览器镜像 D20）：
     * 扩展拉取 pending 操作 → 执行浏览器节点移动 → 回执。
     * 幂等：enqueue 已去重；回执后不再下发；失败递增 attempts 保留待重试。
     */
    api.get('/browser/ops', async c => {
        const deviceId = c.req.query('deviceId')
        if (!deviceId) return c.json({ error: 'deviceId_required' }, 400)
        const ops = store.pendingBrowserOps(deviceId)
        if (ctx.deployment.kind !== 'cloud') return c.json({ ops })
        // D214：到期/超额/权益不可用时不向浏览器传播删除——移除类镜像操作就地取消，续费后也不会补删
        const allowDelete = await ctx.entitlements.canPropagateDelete(
            currentUserId(),
            store.countBookmarks().total,
        )
        if (allowDelete) return c.json({ ops })
        const kept: typeof ops = []
        for (const op of ops) {
            if (op.op === 'remove') {
                store.completeBrowserOp(op.id, 'cancelled', 'delete_propagation_suppressed')
                continue
            }
            kept.push(op)
        }
        return c.json({ ops: kept })
    })

    api.post('/browser/ops/:id/result', async c => {
        const body = (await c.req.json().catch(() => ({}))) as {
            status?: 'done' | 'failed' | 'cancelled'
            error?: string
        }
        const id = Number(c.req.param('id'))
        if (!body.status || !['done', 'failed', 'cancelled'].includes(body.status)) {
            return c.json({ error: 'status_required' }, 400)
        }
        if (!store.completeBrowserOp(id, body.status, body.error)) {
            return c.json({ error: 'op_not_found_or_not_pending' }, 404)
        }
        return c.json({ ok: true })
    })

    /** D45 浏览器书签重排：按管理台列表口径为含映射书签的目录生成顺序快照入队（可限定设备） */
    api.post('/browser/reorder', async c => {
        const body = (await c.req.json().catch(() => ({}))) as { deviceId?: string }
        return c.json(enqueueBrowserReorder(store, body.deviceId))
    })

    /** D81 §3-D-4：设备同步状态上报（开关关闭时显式停标，镜像 ops 恢复 legacy 语义） */
    api.post('/devices/sync-state', async c => {
        const body = (await c.req.json().catch(() => null)) as { deviceId?: string; enabled?: boolean } | null
        if (!body?.deviceId) return c.json({ error: 'deviceId_required' }, 400)
        store.setDeviceSyncEnabled(body.deviceId, body.enabled === true)
        return c.json({ ok: true })
    })

    /** D46 首次对齐：本设备身份映射与应用侧存在性（孤儿映射 = 库已删，浏览器待清） */
    api.get('/browser/identities', c => {
        const deviceId = c.req.query('deviceId')
        if (!deviceId) return c.json({ error: 'deviceId_required' }, 400)
        const browserId = c.req.query('browserId') // D79：单节点反查（盒内删除取消用，免全量拉取）
        const all = store.identitiesWithState(deviceId)
        return c.json({ identities: browserId ? all.filter(i => i.browser_bookmark_id === browserId) : all })
    })

    /** D81 §3-A：本设备目录身份映射（folder_identity）——引擎每轮据此重建 fMap，跨 SW 重启不丢 */
    api.get('/browser/folder-identities', c => {
        const deviceId = c.req.query('deviceId')
        if (!deviceId) return c.json({ error: 'deviceId_required' }, 400)
        return c.json({ identities: store.folderIdentities(deviceId) })
    })
}
