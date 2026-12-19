import { isMock, db, sleep, type MockCtx } from './db'
import { mockDeploymentView } from '../mock-mode'
import { ApiError } from '../api/client'
import { mockRequest } from './router'

/** 网络层拦截时统一加一点拟真延迟，骨架屏/转场可见 */
export async function mockRequestAsync(method: string, rawPath: string, ctx: MockCtx): Promise<unknown> {
    await sleep(140 + Math.random() * 240)
    const path = rawPath.replace(/^\/api\/v1/, '').split('?')[0] ?? ''
    if (mockDeploymentView() === 'cloud-expired' &&
        (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || path === '/materials/scan/stream') &&
        !/^\/(auth|account|analytics|devices)\//.test(path)) {
        throw new ApiError(403, path, '演示托管已到期。你仍可查看和导出数据。')
    }
    const data = mockRequest(method, rawPath, ctx)
    // D82：演示态与真实 SSE 同口径——写操作生效后派发模拟门铃，已打开的页面实时校准。
    // 事件名与 lib/events.ts 的 MOCK_CHANGE_EVENT 一致（不反向 import，避免 mock↔events 循环）
    if (method !== 'GET' && data !== undefined && typeof window !== 'undefined') {
        window.dispatchEvent(new Event('mf:mock-change'))
    }
    return data
}

/** D82 演示/自检用：模拟「浏览器侧外部变更」（真实链路是扩展同步 → 服务端 → SSE）。
 *  仅 ?mock 生效；直接改内存库后门铃通知页面，用于验证编辑冲突/删除失效等交互。 */
export function installMockSimulator(): void {
    if (typeof window === 'undefined' || !isMock()) return
    ;(window as unknown as Record<string, unknown>).__mfMockSimulate = {
        emit: () => window.dispatchEvent(new Event('mf:mock-change')),
        deleteBookmark: (id: string) => {
            const i = db.bookmarks.findIndex(b => b.id === id)
            if (i >= 0) db.bookmarks.splice(i, 1)
            window.dispatchEvent(new Event('mf:mock-change'))
        },
        renameBookmark: (id: string, title: string) => {
            const b = db.bookmarks.find(x => x.id === id)
            if (b) b.title = title
            window.dispatchEvent(new Event('mf:mock-change'))
        },
        deleteFolder: (id: string) => {
            const ids = new Set<string>([id])
            let grew = true
            while (grew) {
                grew = false
                for (const f of db.folders) {
                    if (f.parent_id && ids.has(f.parent_id) && !ids.has(f.id)) {
                        ids.add(f.id)
                        grew = true
                    }
                }
            }
            db.folders = db.folders.filter(f => !ids.has(f.id))
            db.bookmarks = db.bookmarks.filter(b => !ids.has(b.folder_id))
            window.dispatchEvent(new Event('mf:mock-change'))
        },
    }
}
