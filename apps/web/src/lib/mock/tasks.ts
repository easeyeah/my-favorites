import type { Bookmark, LinkCheckStatus, LinkCheckTaskView } from '../api'
import { type MockMaterial, type DemoBookmark, mockCategory, cacheFail, g, db, sleep, nid, now, type MockCtx } from './db'
import { subtreeIds, hostOf } from './helpers'

/**
 * D105 失效检测后台任务（演示态）：内存任务 + 按时间惰性推进（每条约 400ms），
 * 轮询 /maintenance/links/status 时按流逝时间补齐进度——与真实服务端「后台运行、
 * 快照查询」的交互形态一致，进度不依赖组件生命周期。
 */
export interface MockLinkTask extends LinkCheckTaskView {
    targets: Bookmark[]
}

let mockLinkTask: MockLinkTask | null = null

let mockLinkRecent: LinkCheckStatus['recent'] = []

export const MOCK_LINK_PACE_MS = 400

/** 按已流逝时间把任务推进到应有的进度（终态一次性收敛，重复调用幂等） */
export function advanceMockLinkTask(): LinkCheckTaskView {
    const t = mockLinkTask!
    if (t.status === 'done' || t.status === 'stopped' || t.status === 'failed') return t
    // 推进到当前时刻（停止也要先结算在途进度——与真实服务端「在途批次完成后收尾」一致）
    const applyDue = (): void => {
        const due = Math.min(t.total, Math.floor((Date.now() - new Date(t.started_at).getTime()) / MOCK_LINK_PACE_MS))
        for (let i = t.checked; i < due; i++) {
            const b = t.targets[i % Math.max(t.targets.length, 1)]
            if (!b) break
            let verdict: 'normal' | 'suspect' | 'dead' = 'normal'
            if (b.status === 'dead') verdict = 'dead'
            else if (cacheFail(b)?.startsWith('403')) verdict = 'suspect'
            else if (i % 17 === 5) verdict = 'suspect' // 确定性伪随机（演示节奏）
            if (verdict === 'dead') t.dead += 1
            else if (verdict === 'suspect') t.suspect += 1
            else t.normal += 1
            t.checked += 1
            mockLinkRecent.unshift({ title: b.title, host: hostOf(b.url_canonical), verdict, detail: '演示进度' })
        }
        mockLinkRecent = mockLinkRecent.slice(0, 8)
    }
    if (t.status === 'stopping') {
        applyDue()
        t.status = 'stopped'
        t.finished_at = now()
        return t
    }
    applyDue()
    if (t.checked >= t.total) {
        t.status = 'done'
        t.finished_at = now()
    }
    return t
}

/** D89 目录资料扫描 SSE 的演示版：子树候选按索引确定性给出 新增 / 非内容页 / 失败 */
export async function* mockMaterialScanStream(
    folderId: string,
    limit: number,
): AsyncGenerator<{ event: 'start' | 'item' | 'done' | 'error'; data: Record<string, unknown> }> {
    const ids = subtreeIds(folderId)
    const existing = new Set(db.materials.map(m => m.bookmark_id))
    const candidates = db.bookmarks.filter(b => ids.has(b.folder_id) && b.is_private !== 1 && !existing.has(b.id))
    const take = candidates.slice(0, Math.min(limit, 12))
    await sleep(350)
    yield { event: 'start', data: { limit } }
    let created = 0
    let notContent = 0
    const failed: Array<{ id: string; title: string; url: string; reason: string }> = []
    for (let i = 0; i < take.length; i++) {
        const b = take[i]!
        await sleep(150 + Math.random() * 250)
        let status: 'created' | 'not_content' | 'failed' = 'created'
        let reason: string | undefined
        if (b.status === 'dead' || i % 7 === 3) {
            status = 'failed'
            reason =
                b.status === 'dead' ? 'crawl_failed:Error: HTTP 404' : 'crawl_failed:Error: timeout of 10000ms exceeded'
        } else if (i % 4 === 2) {
            status = 'not_content'
            reason = 'not_content_page'
        }
        if (status === 'created') {
            created += 1
            const path = (() => {
                try {
                    return new URL(b.url_canonical).pathname
                } catch {
                    return ''
                }
            })()
            const type: MockMaterial['type'] = /\.(jpe?g|png|webp|gif)(\?|#|$)/i.test(path)
                ? 'image'
                : /bilibili\.com\/video|youtube\.com\/watch|youtu\.be|b23\.tv/i.test(b.url_canonical)
                  ? 'video'
                  : 'article'
            db.materials.push({
                id: nid('mat'),
                bookmark_id: b.id,
                type,
                category: mockCategory(b),
                created_at: now(),
                signals: [],
                textLen: type === 'article' ? 1200 + (b.id.length % 5) * 200 : 0,
                cover: type !== 'article',
            })
        } else if (status === 'not_content') {
            notContent += 1
        } else {
            failed.push({ id: b.id, title: b.title, url: b.url_canonical, reason: reason ?? 'crawl_failed' })
        }
        yield {
            event: 'item',
            data: { id: b.id, title: b.title, url: b.url_canonical, status, reason, done: i + 1, total: take.length },
        }
    }
    yield {
        event: 'done',
        data: {
            total: take.length,
            processed: take.length,
            created,
            notContent,
            skipped: 0,
            failed,
            remaining: Math.max(0, candidates.length - take.length),
        },
    }
}

export function handleLinkTask(method: string, path: string, seg: string[], ctx: MockCtx, rawPath: string): unknown {
    // D105 失效检测后台任务（演示态）：内存任务按时间惰性推进，进度快照可轮询
    if (method === 'GET' && path === '/maintenance/links/status') {
        return { task: mockLinkTask ? advanceMockLinkTask() : null, recent: mockLinkRecent }
    }

    // ---------- 维护任务 ----------
    // D105 失效检测后台任务（演示态）：启动即返回任务快照
    if (method === 'POST' && path === '/maintenance/links/run') {
        const body = (ctx.body ?? {}) as { folderId?: string | null }
        if (mockLinkTask && (mockLinkTask.status === 'running' || mockLinkTask.status === 'stopping')) {
            return { task: advanceMockLinkTask(), created: false, existing: true }
        }
        const ids = body.folderId ? subtreeIds(body.folderId) : null
        const targets = db.bookmarks.filter(
            b =>
                b.status !== 'archived' &&
                b.is_private !== 1 &&
                !(b as DemoBookmark).materialized &&
                (ids === null || ids.has(b.folder_id)),
        )
        const scopeLabel = body.folderId
            ? (db.folders.find(f => f.id === body.folderId)?.name ?? '所选目录')
            : '全部书签'
        mockLinkTask = {
            id: nid('ltask'),
            scope_folder_id: body.folderId ?? null,
            scope_label: scopeLabel,
            status: 'running',
            total: targets.length,
            checked: 0,
            dead: 0,
            suspect: 0,
            normal: 0,
            skipped: 0,
            error: null,
            report_id: null,
            started_at: now(),
            finished_at: null,
            targets,
        }
        mockLinkRecent = []
        return { task: advanceMockLinkTask(), created: true, existing: false }
    }

    if (method === 'POST' && path === '/maintenance/links/stop') {
        if (mockLinkTask && mockLinkTask.status === 'running') mockLinkTask.status = 'stopping'
        return { task: mockLinkTask ? advanceMockLinkTask() : null }
    }
    return undefined
}
