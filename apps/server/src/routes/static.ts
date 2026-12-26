/**
 * 管理台静态托管：打开服务端地址即是管理台（web 构建产物，未构建则不挂）。
 * 只托管白名单目录（assets / brand / providers），防目录穿越；index.html 每请求读取（dev 热更新）。
 */
import type { Hono } from 'hono'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

export function mountStatic(root: Hono): void {
    // ---------- Web 管理台静态托管（F6.2：单容器自带 Web 界面，打开服务端地址即是管理台） ----------
    const webDist = process.env.WEB_DIST_DIR ?? path.join(process.cwd(), 'web-dist')
    const hasAdminUi = existsSync(path.join(webDist, 'index.html'))
    if (hasAdminUi) {
        const ASSET_MIME: Record<string, string> = {
            '.js': 'text/javascript',
            '.css': 'text/css',
            '.html': 'text/html',
            '.svg': 'image/svg+xml',
            '.png': 'image/png',
            '.ico': 'image/x-icon',
            '.woff2': 'font/woff2',
        }
        // index.html 每请求读取（不缓存进内存）：dev 场景 web 构建产物更新后无需重启即生效
        root.get('/', c => c.html(readFileSync(path.join(webDist, 'index.html'), 'utf8')))
        // 旧版独立扩展的启动地址固定于安装包，给已安装用户保留迁移说明。
        root.get('/newtab.html', c => c.html(
            '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>新标签页已迁出</title><main><h1>新标签页已迁出</h1><p>请在浏览器扩展管理中停用旧的「my-favorites 新标签页」，即可恢复之前的新标签页。书签管理主扩展可继续使用。</p><p>如需继续使用起始页，请安装独立项目 my-favorites-newtab 的扩展。</p><a href="/">打开藏舟管理台</a></main></html>',
            410,
        ))
        // D143：PWA 根文件（manifest 与 SW 必须在站点根路径才满足 scope 与 share_target）
        const ROOT_FILES: Record<string, string> = {
            'manifest.webmanifest': 'application/manifest+json',
            'sw.js': 'text/javascript',
            'material-preview.js': 'text/javascript',
        }
        for (const [file, mime] of Object.entries(ROOT_FILES)) {
            root.get(`/${file}`, c => {
                try {
                    const data = readFileSync(path.join(webDist, file))
                    c.header('content-type', mime)
                    c.header('cache-control', file === 'material-preview.js' ? 'no-cache' : 'public, max-age=300')
                    return c.body(data)
                } catch {
                    return c.json({ error: 'not_found' }, 404)
                }
            })
        }
        // 静态目录白名单托管（2026-11-20 修复：此前只挂 /assets/*，/brand、/providers 全 404，
        // 顶栏品牌标与管理台供应商 logo 破图）：assets/ 带 hash 可长缓存，其余固定文件名短缓存
        const staticDirs = ['assets', 'brand', 'providers'] as const
        for (const dir of staticDirs) {
            root.get(`/${dir}/*`, c => {
                const rel = c.req.path.replace(`/${dir}/`, '')
                // 防目录穿越
                const rootDir = path.resolve(webDist, dir)
                const file = path.resolve(rootDir, rel)
                if (!file.startsWith(rootDir + path.sep)) {
                    return c.json({ error: 'forbidden' }, 403)
                }
                try {
                    const data = readFileSync(file)
                    c.header('content-type', ASSET_MIME[path.extname(file)] ?? 'application/octet-stream')
                    c.header('cache-control', dir === 'assets' ? 'public, max-age=86400' : 'public, max-age=300')
                    return c.body(data)
                } catch {
                    return c.json({ error: 'not_found' }, 404)
                }
            })
        }
        root.get('/favicon.ico', c => c.body(null, 204))
    }
}
