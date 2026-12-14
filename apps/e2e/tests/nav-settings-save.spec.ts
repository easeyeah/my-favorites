/**
 * D169 回归锁：导航站设置页的「单一保存」必须真的落库（真服务端 + 真构建产物）。
 * 缘起：演示桩的发布处理此前直接丢弃 config——mock 比真实实现「更宽容」时，组件测试锁不住真实链路；
 * 而这个页面此前没有任何测试覆盖（改主题色后点「保存设置」不生效，就是这样长期存在的）。
 * 锁两件事：① 发布带外观 → 公开页生效；② 只改外观再保存 → 走配置更新，不重新发布（revision 不变）。
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3218
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let dataDir = ''

async function postJson<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`${path} failed: HTTP ${res.status}`)
    return (await res.json()) as T
}

test.beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-nav-settings-'))
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: {
            ...process.env,
            DATA_DIR: dataDir,
            PORT: String(PORT),
            MF_ENV: 'test',
            MF_SECRET_KEY: 'e2e-nav-settings-secret-key',
            WEB_DIST_DIR: path.resolve(here, '../../web/dist'),
            NO_PROXY: '*',
            no_proxy: '*',
            HTTP_PROXY: '',
            HTTPS_PROXY: '',
            http_proxy: '',
            https_proxy: '',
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
    // 一个目录、两条书签（全新实例：没有站点，页面从「还没有发布站点」起步）
    const folder = await postJson<{ id: string }>('/api/v1/folders', { name: '开发' })
    for (const [url, title] of [
        ['https://github.com/easeyeah', 'GitHub 主页'],
        ['https://developer.mozilla.org/zh-CN/', 'MDN 文档'],
    ]) {
        await postJson('/api/v1/bookmarks', { url, title, folderId: folder.id })
    }
    browser = await chromium.launch({ channel: 'msedge', headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('单一保存：发布带外观落库生效；只改外观再保存不重新发布', async ({}, testInfo) => {
    testInfo.setTimeout(40_000)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    await page.goto(`${BASE}/#nav`)
    await expect(page.getByRole('heading', { name: '导航站' })).toBeVisible()

    // 全新实例：没有站点 → 一行提示；未选目录时「发布导航站」置灰并说明原因
    await expect(page.getByText('还没有发布站点')).toBeVisible()
    const publishBtn = page.getByRole('button', { name: '发布导航站' })
    await expect(publishBtn).toBeDisabled()
    await expect(page.getByText('至少选择一个目录')).toBeVisible()

    // 选目录 + 换主题色 → 发布（范围与外观一次保存）
    await page.getByRole('button', { name: /^开发 · \d+$/ }).click()
    await page.getByRole('button', { name: '主题色 #0e9384' }).click()
    await expect(publishBtn).toBeEnabled()
    await publishBtn.click()

    // 服务端真落库：config 随发布一并保存，公开页用所选主题色
    await expect
        .poll(async () => ((await (await fetch(`${BASE}/api/v1/nav/sites`)).json()) as unknown[]).length)
        .toBe(1)
    const sites = (await (await fetch(`${BASE}/api/v1/nav/sites`)).json()) as Array<{ slug: string }>
    const slug = sites[0]!.slug
    const detailOf = async () =>
        (await (await fetch(`${BASE}/api/v1/nav/sites/${slug}`)).json()) as {
            revision: number
            config: { themeColor?: string; themeMode?: string }
        }
    const published = await detailOf()
    expect(published.config.themeColor).toBe('#0e9384')
    expect(await (await fetch(`${BASE}/s/${slug}`)).text()).toContain('--accent: #0e9384')

    // 状态条出现（徽章与提示条「已发布：公开 N 项」同文，取精确匹配），无改动时按钮置灰「已保存」
    await expect(page.getByText('已发布', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()

    // 只改明暗 → 「保存」→ 走配置更新：revision 不变（访客密码凭证不失效），公开页生效
    await page.getByRole('button', { name: '深色', exact: true }).click()
    const saveBtn = page.getByRole('button', { name: '保存', exact: true })
    await expect(saveBtn).toBeEnabled()
    await saveBtn.click()
    await expect.poll(async () => (await detailOf()).config.themeMode).toBe('dark')
    expect((await detailOf()).revision).toBe(published.revision)
    expect(await (await fetch(`${BASE}/s/${slug}`)).text()).toContain('data-theme="dark"')
    await expect(page.getByRole('button', { name: '已保存' })).toBeDisabled()

    await page.close()
})
