/**
 * D217：管理台产品分析用户面已拆除；?mock 仅保留客户端队列所需的最小响应。
 */
import { db, type MockCtx } from '../db'

export function handleAnalytics(method: string, path: string, seg: string[], ctx: MockCtx, _rawPath: string): unknown {
    if (path === '/analytics/settings' && method === 'GET') {
        return { enabled: false, reportTimezone: 'UTC' }
    }
    if (path === '/analytics/settings' && method === 'PATCH') {
        return { error: 'gone', hint: '产品分析设置入口已移除（D217）' }
    }
    if (path === '/analytics/data' && method === 'DELETE') {
        return { error: 'gone', hint: '产品分析数据清除入口已移除（D217）' }
    }
    if (path === '/analytics/events' && method === 'POST') {
        const events = (ctx.body as { events?: unknown[] } | undefined)?.events ?? []
        return {
            recorded: db.analyticsEnabled ? events.length : 0,
            analyticsRecorded: 0,
            legacyRecorded: 0,
            duplicates: 0,
            rejected: [],
        }
    }
    if (path === '/analytics/report' && method === 'GET') {
        return { error: 'gone', hint: '产品分析报表入口已移除（D217）' }
    }
    if (path === '/analytics/rollup' && method === 'POST') {
        return { error: 'gone', hint: '产品分析 rollup 入口已移除（D217）' }
    }
    void seg
    return undefined
}