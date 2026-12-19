/**
 * D143 Web 优先形态回归锁（真服务端 + 真构建产物，零扩展参与）：
 * ① 粘贴收藏 → 服务端规则阶段自动归位（无扩展、无手动）
 * ② bookmarklet / PWA 分享的 ?add 落地：预填 → 确认收藏 → query 消费清除
 * ③ MCP 书签读写：bookmarks_add → bookmarks_search 闭环；PWA 静态面（manifest/sw/icon）可访问
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3217
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let dataDir = ''

const api = async <T>(pathname: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(`${BASE}/api/v1${pathname}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    })
    return (await res.json()) as T
}

const mcpTool = async (
    name: string,
    args: Record<string, unknown> = {},
): Promise<{ isError?: boolean; text: string }> => {
    const body = (await api<{ result: { content: Array<{ text: string }>; isError?: boolean } }>('/mcp', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })) as unknown as { result: { content: Array<{ text: string }>; isError?: boolean } }
    return { isError: body.result.isError, text: body.result.content[0]?.text ?? '' }
}

test.beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-webcapture-'))
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: {
            ...process.env,
            DATA_DIR: dataDir,
            PORT: String(PORT),
            MF_ENV: 'test',
            WEB_DIST_DIR: path.resolve(here, '../../web/dist'),
        },
        stdio: 'ignore',
    })
    for (let i = 0; i < 40; i++) {
        try {
            if ((await fetch(`${BASE}/healthz`)).ok) break
        } catch {
            /* retry */
        }
        await new Promise(r => setTimeout(r, 500))
    }
    browser = await chromium.launch({ channel: 'msedge', headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('粘贴收藏 → 服务端自动归位（无扩展、无手动触发）', async () => {
    const bm = await api<{ id: string; folder_id: string }>('/bookmarks', {
        method: 'POST',
        body: JSON.stringify({ url: 'https://github.com/d143-e2e/probe', title: 'D143 E2E 仓库' }),
    })
    // 无目录参数时创建进收纳盒，再由规则流水线归位（github →「开发」）。
    // 高置信规则路径可在同一请求的微任务内完成移动，响应里的 folder_id 可能已是终态——
    // 与单测同口径：只断言最终落点，不锁「响应瞬间仍在盒内」。
    const inbox = (await api<Array<{ id: string; is_system_inbox: number }>>('/folders')).find(
        f => f.is_system_inbox === 1,
    )
    expect(inbox).toBeTruthy()

    let placedFolderId = bm.folder_id !== inbox!.id ? bm.folder_id : ''
    const deadline = Date.now() + 15_000
    while (!placedFolderId && Date.now() < deadline) {
        const cur = await api<{ folder_id: string }>(`/bookmarks/${bm.id}`)
        if (cur.folder_id !== inbox!.id) {
            placedFolderId = cur.folder_id
            break
        }
        await new Promise(r => setTimeout(r, 200))
    }
    expect(placedFolderId).not.toBe('')
    const folders = await api<Array<{ id: string; name: string }>>('/folders')
    expect(folders.find(f => f.id === placedFolderId)?.name).toBe('开发')
})

test('?add 落地：预填 → 确认收藏 → query 消费清除（bookmarklet / PWA 分享共用）', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    const target = 'https://example.com/d143-e2e-landing'
    await page.goto(
        `${BASE}/#bookmarks?add=${encodeURIComponent(target)}&title=${encodeURIComponent('E2E 预填标题')}`,
    )

    // 预填弹窗（URL 与标题来自 hash query）
    await expect(page.getByRole('heading', { name: '添加书签' })).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('input[placeholder="https://…"]')).toHaveValue(target)
    await expect(page.locator('input[placeholder="留空则使用 URL"]')).toHaveValue('E2E 预填标题')

    await page.getByRole('button', { name: '添加', exact: true }).click()
    await expect(page.getByText(/已添加「/)).toBeVisible({ timeout: 15_000 })

    // 消费后清除 query：刷新不重弹（同一落地单点，bookmarklet 与分享行为一致）
    await expect.poll(async () => page.evaluate(() => location.hash), { timeout: 5_000 }).toBe('#bookmarks')
    await page.reload()
    await expect(page.getByRole('heading', { name: '添加书签' })).toHaveCount(0)
    await page.close()
})

test('MCP 书签读写闭环 + PWA 静态面可访问', async () => {
    // tools/call bookmarks_add → bookmarks_search 检索到（同一用户上下文）
    const added = await mcpTool('bookmarks_add', { url: 'https://example.com/d143-mcp-item', title: 'D143 MCP 条目' })
    expect(added.isError).toBeFalsy()
    const payload = JSON.parse(added.text) as { id: string; duplicate: boolean }
    expect(payload.duplicate).toBe(false)

    const found = await mcpTool('bookmarks_search', { q: 'D143 MCP' })
    expect(found.isError).toBeFalsy()
    const search = JSON.parse(found.text) as { bookmarks: Array<{ id: string }> }
    expect(search.bookmarks.map(b => b.id)).toContain(payload.id)

    const folders = await mcpTool('folders_list')
    expect(folders.isError).toBeFalsy()
    const folderRows = (JSON.parse(folders.text) as { folders: Array<{ id: string; name: string }> }).folders
    const listedFolder = folderRows.find(f => f.name !== '收纳盒') ?? folderRows[0]
    if (listedFolder) {
        const listed = await mcpTool('bookmarks_list', { folder_id: listedFolder.id, limit: 20 })
        expect(listed.isError).toBeFalsy()
    }
    const recent = await mcpTool('bookmarks_recent', { limit: 5 })
    expect(recent.isError).toBeFalsy()
    expect((JSON.parse(recent.text) as { bookmarks: Array<{ id: string }> }).bookmarks.map(b => b.id)).toContain(
        payload.id,
    )
    const status = await mcpTool('library_status')
    expect(status.isError).toBeFalsy()
    expect((JSON.parse(status.text) as { bookmarks: number }).bookmarks).toBeGreaterThanOrEqual(1)

    // 重复收藏按规范 URL 查重（不产生第二条）
    const again = await mcpTool('bookmarks_add', { url: 'https://example.com/d143-mcp-item' })
    expect((JSON.parse(again.text) as { duplicate: boolean }).duplicate).toBe(true)

    // PWA 静态面：manifest（含 share_target）与最小 SW 由 web-dist 托管
    const manifestRes = await fetch(`${BASE}/manifest.webmanifest`)
    expect(manifestRes.ok).toBe(true)
    const manifest = (await manifestRes.json()) as {
        icons: Array<{ sizes: string }>
        share_target?: { method: string }
    }
    expect(manifest.icons.some(i => i.sizes === '192x192')).toBe(true)
    expect(manifest.icons.some(i => i.sizes === '512x512')).toBe(true)
    expect(manifest.share_target?.method).toBe('GET')
    expect((await fetch(`${BASE}/sw.js`)).ok).toBe(true)
    expect((await fetch(`${BASE}/brand/icon-192.png`)).ok).toBe(true)
})