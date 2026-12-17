import { db, nid, now, type MockCtx } from './db'
import { mockOrganizeTask } from '../mock-organize-task'
import { handleMaterials } from './handlers/materials'
import { handleMisc } from './handlers/misc'
import { handleFolders } from './handlers/folders'
import { handleBookmarks } from './handlers/bookmarks'
import { handleOrganize } from './handlers/organize'
import { handleMaintenance } from './handlers/maintenance'
import { handleLinkTask } from './tasks'
import { handleNav } from './handlers/nav'
import { handleSettings } from './handlers/settings'
import { handleLearning } from './handlers/learning'
import { handleAuth } from './handlers/auth'
import { handleAdmin } from './handlers/admin'
import { handleInbox } from './handlers/inbox'
import { handleSensitive } from './handlers/sensitive'
import { handleImportExport } from './handlers/import-export'
import { handleAnalytics } from './handlers/analytics'

/** 返回 undefined = 路由未命中（调用方按 404 处理） */
export function mockRequest(method: string, rawPath: string, ctx: MockCtx): unknown {
    const path = rawPath.replace(/^\/api\/v1/, '').split('?')[0] ?? ''
    const seg = path.split('/').filter(Boolean)

    // D92 目录整理任务（含版本历史里撤销任务批次）：数据与 ID 生成经 env 注入，避免循环引用
    const organizeTask = mockOrganizeTask(method, path, ctx, {
        db: () => ({ folders: db.folders, bookmarks: db.bookmarks, materials: db.materials, versions: db.versions }),
        preferExistingDirs: db.preferExistingDirs,
        nid,
        now,
    })
    if (organizeTask !== null) return organizeTask

    // 按资源分组分发：前缀分组保证任一请求至多命中一组，组内保持原 if 顺序 → 行为与拆分前逐块等价
    const handlers = [
    handleMaterials,
    handleMisc,
    handleFolders,
    handleBookmarks,
    handleOrganize,
    handleMaintenance,
    handleLinkTask,
    handleNav,
    handleSettings,
    handleLearning,
    handleAuth,
    handleAdmin,
    handleInbox,
    handleSensitive,
    handleImportExport,
    handleAnalytics,
    ]
    for (const h of handlers) {
        const r = h(method, path, seg, ctx, rawPath)
        if (r !== undefined) return r
    }
    return undefined
}
