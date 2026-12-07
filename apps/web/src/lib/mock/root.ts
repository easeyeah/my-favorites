import type { Bookmark } from '../api'
import { d, db, now } from './db'

/** 免登录根路由（登录 / 首启设置）——演示模式任意密码可进 */
export function mockRootPost(path: string, body: unknown): unknown {
    if (path === '/auth/login') {
        const password = (body as { password?: string })?.password ?? ''
        if (!password) return { error: '密码不能为空' }
        return { token: 'mock-token-demo', tokenId: 'tok-demo' }
    }
    if (path === '/auth/register') {
        if (!db.registrationOpen) return { error: 'register_closed' }
        const b = (body as { username?: string; password?: string }) ?? {}
        if (!b.username || !b.password) return { error: '用户名与密码必填' }
        if (b.password.length < 8) return { error: 'password_too_short_min_8' }
        return { token: 'mock-token-demo', tokenId: 'tok-demo', username: b.username, displayName: null }
    }
    if (path === '/api/v1/admin/setup') return { token: 'mock-token-demo' }
    return { error: '未知的演示路由' }
}

/** 导出类接口：返回真实 blob，可下载打开 */
export function mockBlob(path: string): Blob {
    const p = path.split('?')[0] ?? ''
    // §10⑪ 快照净化查看（演示态）：演示专用净化页——结构与真实查看器一致（无脚本、内联样式）
    const snapView = p.match(/^\/snapshots\/([\w-]+)\/view$/)
    if (snapView) {
        const html = [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<title>演示快照（?mock）</title></head>',
            '<body style="font:15px/1.7 -apple-system,sans-serif;max-width:720px;margin:40px auto;padding:0 24px;color:#27272a">',
            '<div style="color:#a1a1aa;font-size:13px;margin-bottom:16px">📸 演示模式 · 净化视图（禁脚本/禁外联）</div>',
            '<h1 style="font-size:22px;margin:0 0 12px">这是一份演示快照</h1>',
            `<p>快照 <code>${snapView[1]}</code> 的真实内容需要在已连接服务端的实例中查看；`,
            '演示模式下展示此占位净化页。</p>',
            '<p style="color:#71717a">真实快照由扩展 <code>chrome.pageCapture.captureMHTML</code> 捕获，',
            '服务端解析并消毒后在此展示——原始页面脚本与外联资源均被移除。</p>',
            '</body></html>',
        ].join('\n')
        return new Blob([html], { type: 'text/html' })
    }
    // D61 资料库封面（演示态：确定性 SVG 占位图）与 Markdown 导出
    const coverMatch = p.match(/^\/api\/v1\/materials\/([\w-]+)\/cover$/) ?? p.match(/^\/materials\/([\w-]+)\/cover$/)
    if (coverMatch) {
        const svg = [
            '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">',
            '<rect width="640" height="360" fill="#e4e4e7"/>',
            '<circle cx="320" cy="180" r="72" fill="#d4d4d8"/>',
            '<circle cx="298" cy="160" r="12" fill="#a1a1aa"/>',
            '<circle cx="342" cy="160" r="12" fill="#a1a1aa"/>',
            '<path d="M290 200 Q320 226 350 200" stroke="#a1a1aa" stroke-width="8" fill="none" stroke-linecap="round"/>',
            '</svg>',
        ].join('')
        return new Blob([svg], { type: 'image/svg+xml' })
    }
    const exportMatch =
        p.match(/^\/api\/v1\/materials\/([\w-]+)\/export$/) ?? p.match(/^\/materials\/([\w-]+)\/export$/)
    if (exportMatch) {
        const m = db.materials.find(x => x.id === exportMatch[1])
        const b = m ? db.bookmarks.find(x => x.id === m.bookmark_id) : undefined
        const cache = (b as (Bookmark & { cache?: { l1_summary?: string } }) | undefined)?.cache
        const md = [
            '---',
            `title: "${b?.title ?? '演示条目'}"`,
            `source: "${b?.url_canonical ?? ''}"`,
            `kind: ${m?.type ?? 'article'}`,
            `collected: "${m?.created_at ?? now()}"`,
            '---',
            '',
            `# ${b?.title ?? '演示条目'}`,
            '',
            ...(cache?.l1_summary ? [`> ${cache.l1_summary}`, ''] : []),
            '（演示模式导出：真机导出包含已存全文与来源链接。）',
            '',
            '---',
            '',
            `原文：${b?.url_raw ?? ''}`,
            '',
        ].join('\n')
        return new Blob([md], { type: 'text/markdown' })
    }
    const adminExport = p.match(/^\/admin\/users\/([\w-]+)\/export$/)
    if (adminExport || p.endsWith('/export/user') || p.endsWith('/export/json')) {
        const account = adminExport ? (db.users.find(user => user.id === adminExport[1]) ?? null) : null
        const payload = {
            format: 'my-favorites-user-data',
            format_version: 1,
            exported_at: now(),
            account,
            folders: db.folders,
            bookmarks: db.bookmarks,
            caches: [],
            materials: db.materials,
        }
        return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    }
    const rows = db.bookmarks.map(b => `<DT><A HREF="${b.url_canonical}">${b.title}</A>`).join('\n')
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">\n<TITLE>Bookmarks</TITLE>\n<H1>Bookmarks</H1>\n<DL><p>\n${rows}\n</DL><p>`
    return new Blob([html], { type: 'text/html' })
}

/** 供连接状态展示 */
export const MOCK_SERVER_INFO = {
    ok: true,
    form: 'demo',
    version: '0.3.2-mock',
    deployMode: 'unified' as const,
    registrationOpen: true,
}
