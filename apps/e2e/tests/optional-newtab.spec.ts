import { expect, test, chromium } from '@playwright/test'
import { readFileSync, mkdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { EXTENSION_PATH } from './fixtures'

test('D208 主包保留原新标签页，独立包只打开当前站点的起始页', async ({ page }, info) => {
    test.setTimeout(150_000)
    const main = JSON.parse(readFileSync(path.join(EXTENSION_PATH, 'manifest.json'), 'utf8'))
    expect(main.chrome_url_overrides).toBeUndefined()
    const origin = 'https://favorites.test'
    const dist = path.resolve(EXTENSION_PATH, '../../../web/dist')
    const serve = async (p: import('@playwright/test').Page) => {
        await p.context().route('**/*', r => {
            const url = new URL(r.request().url())
            if (url.protocol === 'chrome-extension:') return r.continue()
            if (url.origin !== origin) return r.abort()
            const name = url.pathname === '/' ? '/index.html' : url.pathname
            return r.fulfill({ path: path.join(dist, name) })
        })
    }
    await serve(page)
    await page.goto(origin + '/?mock#capabilities/newtab')
    const download = page.getByRole('button', { name: '下载新标签页扩展' })
    await expect(download).toBeVisible({ timeout: 20000 })
    await page.screenshot({ path: info.outputPath('capabilities.png') })
    const preview = page.waitForEvent('popup')
    await page.getByRole('link', { name: '预览效果' }).click()
    const start = await preview
    await expect(start).toHaveURL(origin + '/newtab.html?mock')
    await expect(start.getByText('最常访问')).toBeVisible({ timeout: 15000 })
    const waiting = page.waitForEvent('download')
    await download.click()
    const archive = await (await waiting).path()
    const dir = info.outputPath('newtab')
    mkdirSync(dir, { recursive: true })
    execFileSync('unzip', ['-q', archive, '-d', dir])
    const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
    expect(manifest.chrome_url_overrides.newtab).toBe('start.html')
    expect(manifest.permissions).toBeUndefined()
    expect(manifest.host_permissions).toBeUndefined()
    expect(readFileSync(path.join(dir, 'start.js'), 'utf8')).toBe('location.replace("' + origin + '/newtab.html")')
    const ctx = await chromium.launchPersistentContext('', {
        channel: 'msedge', headless: true,
        args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
    })
    try {
        const tab = await ctx.newPage()
        await serve(tab)
        await tab.addInitScript(() => localStorage.setItem('mf-mock-demo', '1'))
        await tab.goto('chrome://newtab/').catch(() => undefined)
        await expect(tab).toHaveURL(origin + '/newtab.html', { timeout: 15000 })
        await expect(tab.getByPlaceholder(/搜索书签、资料与目录/)).toBeVisible()
        await expect(tab.getByText('最常访问')).toBeVisible()
        await tab.screenshot({ path: info.outputPath('start.png') })
    } finally {
        await ctx.close()
    }
})
