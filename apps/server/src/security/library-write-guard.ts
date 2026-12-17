/** D151：HTTP 写入准入；SQLite trigger 仍兜底后台任务及未来入口。 */
import type { ErrorHandler, MiddlewareHandler } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { EntitlementDenied } from '../deployment/entitlements'
import { entitlementJson } from '../deployment/guards'
import type { Store } from '../db/store'
import {
    assertLibraryWriteAllowed,
    BrowserReimportError,
    isLibraryWriteBlocked,
    LIBRARY_WRITE_STALE,
    REIMPORT_WRITE_BLOCKED,
    withLibraryWriteScope,
} from '../db/reimport-guard'

export function libraryWriteGuard(store: Store, recover: () => void): MiddlewareHandler {
    return (c, next) => withLibraryWriteScope(async () => {
        recover()
        const path = c.req.path
        const reimport = path.startsWith('/api/v1/bookmarks/reimport/')
        const accountConfig = /^\/api\/v1\/(auth|settings|devices|analytics)(\/|$)/.test(path)
        const mutation = !['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)
        const streamedScan = path === '/api/v1/materials/scan/stream'
        if (!reimport && !accountConfig && (mutation || streamedScan)) assertLibraryWriteAllowed(store.db)
        await next()
    }, true)
}

export const libraryWriteError: ErrorHandler = (error, c) => {
    if (error instanceof EntitlementDenied) return entitlementJson(c, error.failure)
    if (error instanceof BrowserReimportError) {
        return c.json({ error: error.code, hint: error.hint }, error.status)
    }
    if (isLibraryWriteBlocked(error)) {
        const stale = error.message.includes(LIBRARY_WRITE_STALE)
        return c.json({
            error: stale ? LIBRARY_WRITE_STALE : REIMPORT_WRITE_BLOCKED,
            hint: stale ? '书签库已重新导入，请刷新后重试' : '正在从浏览器重新导入，完成或取消后再试',
        }, 409)
    }
    if (error instanceof HTTPException) return error.getResponse()
    console.error('[api] request failed:', error)
    return c.json({ error: 'internal_server_error', hint: '服务器未能完成本次请求，请稍后重试或检查日志' }, 500)
}
