/**
 * 变更事件流（SSE，D50）：库侧任何改动即推「有事发生，来拉」给扩展——不携带数据，
 * 丢事件不丢正确性（兜底 = 扩展 1 分钟告警）。整理任务进度是单独一类门铃（D92）。
 */
import type { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { currentUserId } from '../db/tenancy'
import type { RouteContext } from './context'

export function mountEvents(api: Hono, ctx: RouteContext): void {
    const { hub } = ctx

    /**
     * D50 变更事件流（SSE）：库侧任何改动即推「有事发生，来拉」给扩展——
     * 管理台动作后浏览器秒级收敛的推送通道。不携带数据（真相仍是 changes 表+游标），
     * 丢事件不丢正确性（兜底 = 扩展 1 分钟告警）。1 秒合并窗口防整理批次刷屏，
     * 20 秒心跳保活（兼给 MV3 SW 续命）。
     */
    api.get('/events/stream', c => {
        // D67：本连接归属用户（中间件已建上下文）；云端只收自己的变更，自建恒 self 全量照旧
        const myUser = currentUserId()
        return streamSSE(c, async stream => {
            let dirty = false
            // D92：整理任务进度门铃（与书签变更分开——模型等待/失败/零动作/停止没有书签变更）
            const taskDirty = new Set<string>()
            const unsub = hub.subscribe(ev => {
                if (ev.user && ev.user !== myUser) return
                if (ev.entity === 'organize_task') {
                    taskDirty.add(ev.entity_id)
                    return
                }
                dirty = true
            })
            try {
                await stream.writeSSE({ event: 'hello', data: '{}' })
                let lastPing = Date.now()
                while (!stream.aborted) {
                    await new Promise(r => setTimeout(r, 1000))
                    if (taskDirty.size > 0) {
                        const taskIds = [...taskDirty]
                        taskDirty.clear()
                        await stream.writeSSE({ event: 'task', data: JSON.stringify({ taskIds, at: Date.now() }) })
                        lastPing = Date.now()
                    }
                    if (dirty) {
                        dirty = false
                        await stream.writeSSE({ event: 'change', data: JSON.stringify({ at: Date.now() }) })
                        lastPing = Date.now()
                    } else if (Date.now() - lastPing > 20_000) {
                        lastPing = Date.now()
                        await stream.writeSSE({ event: 'ping', data: '{}' })
                    }
                }
            } catch {
                /* 断连/写入失败：正常收尾 */
            } finally {
                unsub()
            }
        })
    })
}
