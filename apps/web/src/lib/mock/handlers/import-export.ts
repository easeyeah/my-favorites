import { type MockCtx } from '../db'

export function handleImportExport(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    if (method === 'POST' && path === '/import/json') {
        const body = ctx.body as { bookmarks?: unknown[] } | null
        const n = Array.isArray(body?.bookmarks) ? body.bookmarks.length : 12
        return { restored: n, skipped: 0 }
    }
    return undefined
}
