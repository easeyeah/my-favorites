import { test, expect } from '@playwright/test'
import { chromium } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { withStrayBlock } from './fixtures'

const here = path.dirname(new URL(import.meta.url).pathname)
const EXTENSION_PATH = path.resolve(here, '../../extension/.output/chrome-mv3')
const PORT = 3007
const BASE = `http://127.0.0.1:${PORT}`

let server: ChildProcess | null = null
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-testconn-'))

test.beforeAll(async () => {
    // 自带 server（不依赖其他 spec 的启动顺序）
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: { ...process.env, DATA_DIR: dataDir, PORT: String(PORT), MF_ENV: 'test' },
        stdio: 'ignore',
    })
    for (let i = 0; i < 40; i++) {
        try {
            if ((await fetch(`${BASE}/healthz`)).ok) break
        } catch {}
        await new Promise(r => setTimeout(r, 500))
    }
}, 60_000)

test.afterAll(async () => {
    server?.kill()
    try {
        rmSync(dataDir, { recursive: true, force: true })
    } catch {}
})

test('弹窗测试连接：localhost 失败时自动回退 127.0.0.1 并成功', async () => {
    const ctx = await chromium.launchPersistentContext(
        '',
        withStrayBlock({
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
        }),
    )
    let sw = ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    for (let i = 0; i < 120 && !sw; i++) {
        await new Promise(r => setTimeout(r, 500))
        sw = ctx.serviceWorkers().find(w => w.url().startsWith('chrome-extension://'))
    }
    const extId = new URL(sw!.url()).host
    const page = await ctx.newPage()
    await page.goto(`chrome-extension://${extId}/popup.html`)
    await page.waitForLoadState()
    const input = page.getByLabel('服务地址', { exact: true })
    await expect(input).toHaveValue('')
    await expect(page.locator('input[type=password]')).toHaveCount(0)
    await input.fill(BASE + '/private')
    await page.getByText('测试连接').click()
    await expect(page.getByRole('alert')).toContainText('路径')
    await input.fill('http://localhost:3007')
    await page.getByText('测试连接').click()
    await expect(page.getByRole('status')).toContainText('服务可用', { timeout: 15_000 })
    const selected = () => page.evaluate(async () => (await chrome.storage.local.get('activeServer')).activeServer)
    expect(await selected()).toBeUndefined()
    await input.fill(BASE)
    const admin = ctx.waitForEvent('page')
    await page.getByText('保存并前往管理台').click()
    await (await admin).waitForURL(url => url.origin === BASE &&
        (url.hash === '#settings/browser?pair=1' || url.hash.includes('route=pair&challenge=')))
    expect(await sw!.evaluate(async () => (await chrome.storage.local.get('activeServer')).activeServer)).toBe(BASE)
    await ctx.close()
}, 90_000)
