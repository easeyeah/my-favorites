import { expect, test, chromium } from '@playwright/test'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { BASE, EXTENSION_PATH, startServer, stopServer } from './fixtures'

test('管理台移除起始页入口，旧包收到迁移说明', async ({ page, request }) => {
    await startServer()
    try {
        await page.goto(BASE + '/?mock#capabilities/newtab')
        const nav = page.getByRole('navigation', { name: '能力分类' })
        await expect(nav.getByRole('button', { name: '功能模块' })).toHaveAttribute('aria-current', 'page')
        await expect(nav.getByRole('button', { name: '新标签页' })).toHaveCount(0)
        await expect(page.getByRole('button', { name: '下载新标签页扩展' })).toHaveCount(0)
        const legacy = await request.get(BASE + '/newtab.html')
        expect(legacy.status()).toBe(410)
        expect(await legacy.text()).toContain('停用旧的')
    } finally {
        stopServer()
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
