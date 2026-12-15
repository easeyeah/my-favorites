/**
 * 回归锁：用途分配的「首次分配」必须有入口（真服务端 + 真构建产物）。
 * 缘起：ownerOf 把「该用途已有归属」当成「能否分配」的闸门——启用供应商但 purpose_models 全空时
 * （= 用户「添加完模型」后的真实状态），三个用途输入全部禁用、占位符「先在上方启用供应商」，
 * 而添加弹窗文案恰恰承诺「保存后在用途分配里指定各用途使用的模型」；?mock 种子自带
 * purpose_models，恰好掩盖了这条缺陷（D114 §10⑳「BYOK 用途首次分配无 UI」）。
 * 修复语义：未分配的用途落到第一个启用的供应商行（created_at 序），输入旁标「将分配到 X」。
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3214
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let dataDir = ''

test.beforeAll(async () => {
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-provider-assign-'))
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: {
            ...process.env,
            DATA_DIR: dataDir,
            PORT: String(PORT),
            MF_ENV: 'test',
            MF_SECRET_KEY: 'e2e-provider-assign-secret-key',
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
    // 一家已启用、Key 已存、但任何用途都没分配过的供应商（= 用户「添加完模型」后的真实状态）
    const res = await fetch(`${BASE}/api/v1/settings/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            providerId: 'deepseek',
            baseUrl: 'https://api.deepseek.com/v1',
            apiKey: 'sk-e2e-test',
            purposeModels: {},
            enabled: true,
        }),
    })
    expect(res.status).toBe(201)
    browser = await chromium.launch({ channel: 'msedge', headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('启用供应商即可立即分配用途：未分配用途落在第一个启用的供应商上，失焦即保存', async ({}, testInfo) => {
    testInfo.setTimeout(30_000)
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
    // 在线模型列表出站请求不打真端点（占位即可，datalist 选项不参与断言）
    await page.route(/\/settings\/providers\/[^/]+\/models$/, route =>
        route.fulfill({ json: { models: ['deepseek-chat', 'deepseek-reasoner', 'bge-m3'] } }),
    )
    await page.goto(`${BASE}/#capabilities/ai`)
    await expect(page.getByRole('heading', { name: 'AI 模型' })).toBeVisible()
    await expect(page.getByText('DeepSeek').first()).toBeVisible()

    const embedding = page.locator('input[list="purpose-models-embedding"]')
    // 旧实现：purpose_models 全空 → 输入禁用（「先在上方启用供应商」），首次分配无入口
    await expect(embedding).toBeEnabled()
    await expect(embedding).toHaveAttribute('placeholder', '选择或输入模型 id')
    await expect(page.getByText('将分配到 DeepSeek').first()).toBeVisible()

    // 首次分配：输入模型 id，回车失焦即保存，行语义转为「已归属」
    await embedding.fill('bge-m3')
    await embedding.press('Enter')
    await expect(page.getByText('用途分配已更新，即时生效')).toBeVisible()
    await expect(embedding).toHaveValue('bge-m3')
    await expect(page.getByText('供应商：DeepSeek').first()).toBeVisible()

    // 服务端真落库：purpose_models 含 embedding（切换即时生效的数据面证据）
    const rows = (await (await fetch(`${BASE}/api/v1/settings/providers`)).json()) as Array<{
        purpose_models: Record<string, string>
    }>
    expect(rows[0]?.purpose_models?.embedding).toBe('bge-m3')

    await page.close()
})
