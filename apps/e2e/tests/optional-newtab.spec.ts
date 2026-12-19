import { expect, test, chromium } from '@playwright/test'
import { cpSync, existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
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

test('D235 升级后旧 newtab.html 路径可恢复默认新标签页', async () => {
    test.setTimeout(150_000)
    const current = JSON.parse(readFileSync(path.join(EXTENSION_PATH, 'manifest.json'), 'utf8'))
    expect(current.chrome_url_overrides).toBeUndefined()
    expect(existsSync(path.join(EXTENSION_PATH, 'newtab.html'))).toBe(true)
    expect(existsSync(path.join(EXTENSION_PATH, 'newtab-recover.js'))).toBe(true)

    const dir = mkdtempSync(path.join(tmpdir(), 'mf-ntp-upgrade-'))
    const profile = mkdtempSync(path.join(tmpdir(), 'mf-ntp-profile-'))
    cpSync(EXTENSION_PATH, dir, { recursive: true })
    const manifestPath = path.join(dir, 'manifest.json')
    const oldManifest = { ...current, version: '0.1.0', chrome_url_overrides: { newtab: 'newtab.html' } }
    writeFileSync(manifestPath, JSON.stringify(oldManifest, null, 2))
    writeFileSync(path.join(dir, 'newtab.html'), '<!doctype html><title>OLD NEWTAB</title><h1>OLD NEWTAB</h1>')

    const launch = () =>
        chromium.launchPersistentContext(profile, {
            channel: 'msedge',
            headless: true,
            args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
        })

    let ctx = await launch()
    try {
        const oldTab = await ctx.newPage()
        await oldTab.goto('chrome://newtab/').catch(() => undefined)
        await expect(oldTab.getByText('OLD NEWTAB')).toBeVisible({ timeout: 15000 })

        cpSync(EXTENSION_PATH, dir, { recursive: true })

        const missingWould404 = await ctx.newPage()
        await missingWould404.goto('chrome://newtab/').catch(() => undefined)
        await expect(missingWould404.getByText('未找到文件')).toHaveCount(0)
        await expect(missingWould404.getByText('ERR_FILE_NOT_FOUND')).toHaveCount(0)
        await missingWould404.close()

        await expect
            .poll(
                async () => {
                    const probe = await ctx.newPage()
                    await probe.goto('chrome://newtab/').catch(() => undefined)
                    await probe.waitForTimeout(500)
                    const title = await probe.title()
                    await probe.close()
                    return title
                },
                { timeout: 20000 },
            )
            .toBe('新建标签页')
    } finally {
        await ctx.close()
        rmSync(dir, { recursive: true, force: true })
        rmSync(profile, { recursive: true, force: true })
    }
})
