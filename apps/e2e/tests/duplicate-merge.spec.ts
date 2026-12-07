/**
 * D109 回归锁：「重复」页签 = 实时视图，与「合并全部」同源——页签列什么、合并就合什么（真服务端 + 真构建产物）。
 * 缘起：页签读落库的 duplicate_scan 报告快照，而全仓没有入口重新生成它——真实实例的快照停在 12 天前，
 * 合并后页签纹丝不动、新进的重复永远不出现（全新实例则因没有报告而永远转圈）。
 * ?mock 演示态合并后会自刷新，恰好掩盖了这条缺陷，服务端单测又只测了「先手动扫描再读报告」——所以必须走真服务端。
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3213
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let dataDir = ''

async function ingest(key: string, items: Array<{ url: string; title: string }>): Promise<void> {
    const res = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            idempotencyKey: key,
            items: items.map(i => ({ ...i, folderPath: ['杂项'] })),
        }),
    })
    expect(res.status).toBe(200)
}

async function liveGroups(): Promise<Array<{ title: string }>> {
    const body = (await (await fetch(`${BASE}/api/v1/maintenance/duplicates`)).json()) as {
        groups: number
        suggestions: Array<{ title: string }>
    }
    return body.suggestions
}

test.beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-dupmerge-'))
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
    // 两组重复（同域同名、规范化 URL 不同——这是库里真实存在的重复形态；规范化 URL 完全相同的进不了库）
    await ingest('e2e-dup-merge-1', [
        { url: 'https://dup-e2e.example.com/x/one', title: '重复页甲' },
        { url: 'https://dup-e2e.example.com/x/two', title: '重复页甲' },
        { url: 'https://dup2-e2e.example.com/y/one', title: '重复页乙' },
        { url: 'https://dup2-e2e.example.com/y/two', title: '重复页乙' },
    ])
    browser = await chromium.launch({ channel: 'msedge', headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('页签列出实时重复 → 点「合并全部」→ 页签立即清空且有可见反馈；新收进的重复无需任何操作即出现', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`${BASE}/#bookmarks`)
    await page.getByRole('button', { name: '重复', exact: true }).click()

    // 页签直接给出实时结果：全新实例没有任何「扫描报告」，也不该转圈或空白
    const summary = page.getByText('2 组重复 · 保留最早收藏的一条，可在版本历史撤销')
    await expect(summary).toBeVisible({ timeout: 15_000 })
    const live = await liveGroups()
    expect(live).toHaveLength(2)
    for (const g of live) await expect(page.getByText(g.title, { exact: true }).first()).toBeVisible()

    await page.getByRole('button', { name: '合并全部' }).click()

    // 核心断言：页签自己变成空态、按钮随之消失（旧实现：读 12 天前的快照，合并后纹丝不动）
    await expect(page.getByText('没有重复书签')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('button', { name: '合并全部' })).toHaveCount(0)
    // 显式点击必须有看得见的反馈（默认通知档 = toast）
    await expect(page.getByText(/已合并 2 组重复/)).toBeVisible()
    expect(await liveGroups()).toHaveLength(0)

    // 合并后又收进一组新重复 → 页签随门铃校准，无需刷新、无需任何「扫描」动作即出现
    await ingest('e2e-dup-merge-2', [
        { url: 'https://dup3-e2e.example.com/z/one', title: '重复页丙' },
        { url: 'https://dup3-e2e.example.com/z/two', title: '重复页丙' },
    ])
    await expect(page.getByText('1 组重复 · 保留最早收藏的一条，可在版本历史撤销')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByText('重复页丙', { exact: true }).first()).toBeVisible()

    await page.close()
})
