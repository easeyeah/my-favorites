import { zipChunks, type ZipEntryInput } from '@mf/shared'
import type { Bookmark } from '../api'
import { d, db, now, type MockMaterial } from './db'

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
export async function mockBlob(path: string): Promise<Blob> {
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
    // D158/D160 知识库导出（演示态）：唯一形态 zip——shared zipChunks STORE 模式产出真实可解压的包
    //（web 无 node:zlib，不压缩）；与真实服务端同口径——active、筛选收窄、单条 md 同构建器。
    if (p === '/api/v1/materials/export' || p === '/materials/export') {
        const url = new URL(path, 'http://mock.local')
        const type = url.searchParams.get('type')
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        const category = url.searchParams.get('category')
        const uncategorized = url.searchParams.get('uncategorized') === '1'
        const rows = db.materials
            .filter(m => (m.status ?? 'active') === 'active')
            .map(m => ({ m, b: db.bookmarks.find(x => x.id === m.bookmark_id) }))
            .filter(({ b }) => b !== undefined)
            .filter(({ m, b }) => (!type || m.type === type) && (!q || b!.title.toLowerCase().includes(q)))
            .filter(({ m }) =>
                uncategorized
                    ? !m.category
                    : !category ||
                      (m.category === category || (m.category?.startsWith(`${category}/`) ?? false)),
            )
            .sort((x, y) => (x.m.category ?? '').localeCompare(y.m.category ?? '') || x.b!.title.localeCompare(y.b!.title))
        const fileName = (m: MockMaterial, b: Bookmark, used: Set<string>): string => {
            const base = b.title.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 60) || `material-${m.id}`
            const name = used.has(`${base}.md`) ? `${base}-${m.id.slice(0, 8)}.md` : `${base}.md`
            used.add(name)
            return name
        }
        const used = new Set<string>()
        const entries: ZipEntryInput[] = rows.map(({ m, b }) => {
            const dir = (m.category ?? '未分类').split('/').join('/')
            return { name: `${dir}/${fileName(m, b!, used)}`, content: demoMaterialMd(m, b!) }
        })
        const counts = new Map<string, number>()
        for (const { m } of rows) {
            const dir = m.category ?? '未分类'
            counts.set(dir, (counts.get(dir) ?? 0) + 1)
        }
        const index = [
            '# 资料知识库索引',
            '',
            `> 演示模式导出 · ${now()} · 共 ${rows.length} 条（真机导出含全文与来源链接）`,
            '',
            '## 分类分布',
            '',
            ...[...counts.entries()].map(([dir, count]) => `- ${dir.split('/').join(' / ')}（${count}）`),
            '',
            '## 文件清单',
            '',
            ...entries.map(e => `- ${e.name}`),
            '',
        ].join('\n')
        const parts: BlobPart[] = []
        for await (const c of zipChunks([...entries, { name: 'index.md', content: index }])) {
            parts.push(c.buffer.slice(c.byteOffset, c.byteOffset + c.byteLength) as ArrayBuffer)
        }
        return new Blob(parts, { type: 'application/zip' })
    }
    // D161 查看文档/下载（演示态）：与真实文档同形态——服务端内置工具栏（demo md 走 data 链接）+
    // meta CSP + 转义轻量渲染。file 路由 = 直接给 .md Blob（由查看工具栏 data 链接替代，这里兜底）。
    const fileMatch =
        p.match(/^\/api\/v1\/materials\/([\w-]+)\/file$/) ?? p.match(/^\/materials\/([\w-]+)\/file$/)
    if (fileMatch) {
        const m = db.materials.find(x => x.id === fileMatch[1])
        const b = m ? db.bookmarks.find(x => x.id === m.bookmark_id) : undefined
        return new Blob([demoMaterialMd(m, b)], { type: 'text/markdown' })
    }
    const viewMatch =
        p.match(/^\/api\/v1\/materials\/([\w-]+)\/view$/) ?? p.match(/^\/materials\/([\w-]+)\/view$/)
    if (viewMatch) {
        const m = db.materials.find(x => x.id === viewMatch[1])
        const b = m ? db.bookmarks.find(x => x.id === m.bookmark_id) : undefined
        const esc = (v: string): string =>
            v.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
        const title = b?.title ?? '演示条目'
        const mdDataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(demoMaterialMd(m, b))}`
        const doc = [
            '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">',
            `<title>${esc(title)}</title>`,
            '<style>body{font:15.5px/1.9 -apple-system,"PingFang SC",sans-serif;color:#26272b;max-width:760px;margin:0 auto;padding:0 28px 72px}h1{font-size:24px;line-height:1.5;margin:18px 0 10px}.kb-meta{color:#6b7280;font-size:13px;margin:0 0 18px;padding-bottom:14px;border-bottom:1px solid #f0f0f2}.kb-note{color:#8e8e93;font-size:14px;background:#fafafa;border-radius:10px;padding:10px 16px}.kb-src{margin-top:30px;font-size:13px;color:#6b7280;border-top:1px solid #eceef0;padding-top:14px}.kb-src a{color:#4f46e5}.kb-toolbar{position:sticky;top:0;display:flex;gap:10px;align-items:center;padding:12px 28px;margin:0 -28px 26px;background:rgba(255,255,255,.94);border-bottom:1px solid #eceef0}.kb-label{font-size:13px;font-weight:600;color:#4f46e5;margin-right:auto}.kb-toolbar a,.kb-toolbar button{font:13px/1 inherit;padding:8px 14px;border-radius:9px;border:1px solid #d8d8dc;background:#fff;cursor:pointer}.kb-toolbar button{background:#4f46e5;border-color:#4f46e5;color:#fff}.kb-hint{color:#a1a1aa;font-size:12px}@media print{.kb-toolbar{display:none}@page{margin:18mm 16mm}}</style>',
            '</head><body>',
            '<div class="kb-toolbar"><span class="kb-label">资料库 · 查看文档</span>',
            `<a href="${mdDataUrl}" download="${esc(title)}.md">下载 Markdown</a>`,
            '<button type="button" onclick="window.print()">打印 / 存为 PDF</button>',
            '<span class="kb-hint">PDF 在打印对话框选「目的地：另存为 PDF」生成</span></div>',
            `<h1>${esc(title)}</h1>`,
            `<p class="kb-meta">${m?.type === 'video' ? '视频' : m?.type === 'image' ? '图片' : '文章'} · 演示模式 · 收藏于 ${esc((m?.created_at ?? now()).slice(0, 10))}</p>`,
            '<p class="kb-note">（演示模式查看：真机文档包含摘要与已存全文。）</p>',
            `<p class="kb-src">原文：<a href="${esc(b?.url_raw ?? '')}" target="_blank" rel="noreferrer">${esc(b?.url_raw ?? '')}</a></p>`,
            '</body></html>',
        ].join('\n')
        return new Blob([doc], { type: 'text/html' })
    }
    const exportMatch =
        p.match(/^\/api\/v1\/materials\/([\w-]+)\/export$/) ?? p.match(/^\/materials\/([\w-]+)\/export$/)
    if (exportMatch) {
        const m = db.materials.find(x => x.id === exportMatch[1])
        const b = m ? db.bookmarks.find(x => x.id === m.bookmark_id) : undefined
        // D160 查看文档（演示态）：与真实文档同形态——工具栏挂载点 + 转义后的轻量渲染
        const url = new URL(path, 'http://mock.local')
        if (url.searchParams.get('format') === 'html') {
            const esc = (s: string): string =>
                s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
            const title = b?.title ?? '演示条目'
            const doc = [
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
                '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'">',
                `<title>${esc(title)}</title>`,
                '<style>body{font:16px/1.75 -apple-system,"PingFang SC",sans-serif;max-width:860px;margin:0 auto;padding:40px 24px}h1{font-size:26px;margin:0 0 8px}.kb-meta{color:#6b7280;font-size:13px;margin:0 0 10px}.kb-note{color:#6b7280;font-size:14px}.kb-src{font-size:13px;color:#6b7280;border-top:1px solid #f3f4f6;padding-top:8px}.kb-src a{color:#4f46e5}.kb-toolbar{position:sticky;top:0;display:flex;gap:8px;align-items:center;padding:10px 16px;background:#fff;border-bottom:1px solid #e5e7eb}.kb-toolbar a,.kb-toolbar button{font:13px/1 inherit;padding:8px 12px;border-radius:8px;border:1px solid #d1d5db;background:#fff;cursor:pointer}@media print{.kb-toolbar{display:none}}</style>',
                '</head><body>',
                '<!--KB:TOOLBAR-->',
                `<h1>${esc(title)}</h1>`,
                `<p class="kb-meta">${m?.type === 'video' ? '视频' : m?.type === 'image' ? '图片' : '文章'} · 演示模式 · 收藏于 ${esc((m?.created_at ?? now()).slice(0, 10))}</p>`,
                '<p class="kb-note">（演示模式查看：真机文档包含摘要与已存全文。）</p>',
                `<p class="kb-src">原文：<a href="${esc(b?.url_raw ?? '')}" target="_blank" rel="noreferrer">${esc(b?.url_raw ?? '')}</a></p>`,
                '</body></html>',
            ].join('\n')
            return new Blob([doc], { type: 'text/html' })
        }
        return new Blob([demoMaterialMd(m, b)], { type: 'text/markdown' })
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

/** 单条资料导出的演示 md（行内导出与知识库导出共用同一构建器——同一实现，D103） */
function demoMaterialMd(m?: MockMaterial, b?: Bookmark): string {
    const cache = (b as (Bookmark & { cache?: { l1_summary?: string } }) | undefined)?.cache
    return [
        '---',
        `title: "${b?.title ?? '演示条目'}"`,
        `source: "${b?.url_canonical ?? ''}"`,
        `kind: ${m?.type ?? 'article'}`,
        `collected: "${m?.created_at ?? now()}"`,
        ...(m?.category ? [`category: "${m.category}"`] : []),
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
}

/** 供连接状态展示（D139：常量收口 mock-mode，本出口保留兼容） */
export { MOCK_SERVER_INFO } from '../mock-mode'
