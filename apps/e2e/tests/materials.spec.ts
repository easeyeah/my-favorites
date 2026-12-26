/**
 * D61/D64 资料库 E2E：行式列表/类型筛选/分类标签/行内导出/移出——真服务端全链路。
 * D64 起页面为行式列表（AI 一等消费面走 MCP，人是次要观众），行内展示分类标签与信号。
 * 视频与图片样本凭 URL 形态即时入库（物化为 fire-and-forget，断言轮询等待）；
 * 封面下载依赖外网，E2E 不断言封面（服务端集成测试已覆盖真实下载与魔数嗅探）。
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const here = path.dirname(new URL(import.meta.url).pathname)
const PORT = 3212
const BASE = `http://127.0.0.1:${PORT}`
let server: ChildProcess | null = null
let browser: Browser
let llmMock: http.Server | null = null
let llmPort = 0
let changedReading = false

const LONG = '资料库端到端验证正文。'.repeat(40) // > 200 字，满足「已存全文」阈值

test.beforeAll(async () => {
    // D96 判定通道统一：article 不再凭「有全文」自动入库，被测服务端需要 LLM 判定。
    // 进程内 OpenAI 兼容桩：内容判定恒 material=true（置信度 0.9），摘要/其余调用给无害形状。
    llmMock = http.createServer((req, res) => {
        let body = ''
        req.on('data', d => (body += d))
        req.on('end', () => {
            if (!req.url?.endsWith('/chat/completions')) {
                res.writeHead(404).end()
                return
            }
            const payload = body ? (JSON.parse(body) as { messages?: Array<{ role: string; content: string }> }) : {}
            const system = payload.messages?.find(m => m.role === 'system')?.content ?? ''
            let result: unknown = {}
            if (system.includes('判断每个网页')) {
                const user = payload.messages?.find(m => m.role === 'user')?.content ?? '[]'
                const items = JSON.parse(user) as Array<{ index: number }>
                result = { results: items.map(it => ({ index: it.index, material: true, confidence: 0.9 })) }
            } else if (system.includes('摘要助手')) {
                result = { summary: '端到端摘要', tags: ['端到端', '仅标签命中'], keywords: [], category: ['技术开发'] }
            } else if (system.includes('正文提纯助手')) {
                // D162 提纯桩：延迟 1.2s 让「AI 提纯中」等待页可被断言；输出 = 去噪核心文本
                const raw = payload.messages?.find(m => m.role === 'user')?.content ?? ''
                setTimeout(() => {
                    const article = raw.startsWith('{"article":') ? JSON.parse(raw).article as string : raw
                    const cleaned = `${changedReading ? "## 新增阅读小节\n\n### 开始之前\n\n确认已有所需权限。\n\n### 操作步骤\n\n1. 打开设置。\n2. 保存修改。\n\n" : ""}核心内容（AI 提纯）：${article.slice(0, 120)}——以上已去除导航/页脚噪音。\n\n〔配图1〕\n\n〔配图2〕`
                    res.writeHead(200, { 'content-type': 'application/json' })
                    res.end(JSON.stringify({
                        id: `mock-clean-${Date.now()}`, object: 'chat.completion', model: 'mock-chat',
                        choices: [{ message: { role: 'assistant', content: cleaned }, finish_reason: 'stop' }],
                        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                    }))
                }, 1200)
                return
            }
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(
                JSON.stringify({
                    id: `mock-${Date.now()}`,
                    object: 'chat.completion',
                    model: 'mock-chat',
                    choices: [
                        { message: { role: 'assistant', content: JSON.stringify(result) }, finish_reason: 'stop' },
                    ],
                    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
                }),
            )
        })
    })
    await new Promise<void>(resolve => llmMock!.listen(0, '127.0.0.1', resolve))
    llmPort = (llmMock.address() as { port: number }).port

    const dataDir = mkdtempSync(path.join(os.tmpdir(), 'mf-materials-'))
    server = spawn('node', [path.resolve(here, '../../server/dist/index.js')], {
        env: {
            ...process.env,
            DATA_DIR: dataDir,
            PORT: String(PORT),
            MF_ENV: 'test',
            WEB_DIST_DIR: path.resolve(here, '../../web/dist'),
            LLM_BASE_URL: `http://127.0.0.1:${llmPort}/v1`,
            LLM_MODEL: 'mock-chat',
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

    // D91：此套验证既有资料消费/移出语义，样本显式放普通目录；收纳盒自动转换另有专用端到端用例。
    const folderRes = await fetch(`${BASE}/api/v1/folders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '资料消费样本' }),
    })
    expect(folderRes.ok).toBe(true)
    const { id: folderId } = (await folderRes.json()) as { id: string }
    // 预置三类样本：文章（捕获全文）、视频、图片
    const article = (await (
        await fetch(`${BASE}/api/v1/bookmarks`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: 'https://materials.example/blog/deep-dive', title: '一篇深度文章', folderId }),
        })
    ).json()) as { id: string }
    await fetch(`${BASE}/api/v1/content/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ bookmarkId: article.id, l2Text: LONG + '\n\n![步骤示例](https://illustrations.example/missing.png)\n\n![结果示例](https://illustrations.example/result.svg)' }),
    })
    // D96：捕获不再自动入库 article——跑一次目录提取资料（LLM 桩判内容页）显式转入
    await fetch(`${BASE}/api/v1/materials/scan/stream?folderId=${folderId}&includeSubfolders=0&limit=30`, {
        headers: { accept: 'text/event-stream' },
    }).then(async res => {
        await res.text() // SSE 读尽即完成（无 LLM 依赖剩余断言）
    })
    await fetch(`${BASE}/api/v1/bookmarks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.bilibili.com/video/BV1e2e3v4', title: '一个测试视频', folderId }),
    })
    await fetch(`${BASE}/api/v1/bookmarks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: 'https://cdn.example.com/pic/shot.png', title: '一张直链图片', folderId }),
    })
    browser = await chromium.launch({ headless: true })
}, 60_000)

test.afterAll(async () => {
    await browser?.close()
    server?.kill()
    llmMock?.close()
})

const row = (page: import('@playwright/test').Page, title: string) => page.locator('li', { hasText: title }).first()

test('资料库行式列表 + 类型筛选（计数 chips）', async () => {
    const page = await browser.newPage()
    await page.goto(`${BASE}/#materials`)
    await page.waitForLoadState('domcontentloaded')

    // 三行出现（物化异步，轮询等待）
    await expect(row(page, '一篇深度文章')).toBeVisible({ timeout: 15_000 })
    await expect(row(page, '一个测试视频')).toBeVisible({ timeout: 15_000 })
    await expect(row(page, '一张直链图片')).toBeVisible({ timeout: 15_000 })

    // 文章行带「已存全文」徽章；左侧分面面板（分类树）可见；MCP 提示已移入设置页（D66）
    await expect(row(page, '一篇深度文章').getByText('已存全文')).toBeVisible()
    await expect(page.locator('aside').getByText('全部资料')).toBeVisible()

    // 类型筛选：视频 chips 后文章行消失
    await page.locator('button', { hasText: '视频' }).first().click()
    await expect(row(page, '一篇深度文章')).toHaveCount(0, { timeout: 10_000 })
    await expect(row(page, '一个测试视频')).toBeVisible()
    await page.getByRole('button', { name: /^全部\s*\d/ }).click()
    await expect(row(page, '一篇深度文章')).toBeVisible()
    await page.getByRole('textbox', { name: /搜索资料/ }).fill('仅标签命中')
    await expect(row(page, '一篇深度文章')).toBeVisible()
    await expect(row(page, '一个测试视频')).toHaveCount(0)
    await page.close()
})

test('行内查看 Markdown（D160）：新页签渲染文档 + 下载 .md / 打印存 PDF', async () => {
    const page = await browser.newPage()
    await page.goto(`${BASE}/#materials`)
    await page.waitForLoadState('domcontentloaded')
    const articleRow = row(page, '一篇深度文章')
    await expect(articleRow).toBeVisible({ timeout: 15_000 })

    // 查看文档：新页签 blob + 工具栏（下载 Markdown / 打印存 PDF）+ 渲染后的全文在场
    await page.context().route('https://illustrations.example/*', route =>
        route.request().url().endsWith('missing.png') ? route.fulfill({ status: 404 }) :
            route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12"/></svg>' }))
    const popupPromise = page.waitForEvent('popup')
    await articleRow.getByTitle('查看 Markdown').click()
    const preview = await popupPromise
    // D161：新页签打开服务端真实 URL（/materials/<id>/view?签名查询），不再是 blob:
    await preview.waitForURL(/\/materials\/[\w-]+\/view$/, { timeout: 30_000 })
    await preview.waitForLoadState('load')

    // D162：首次打开 = 「AI 正在提纯正文」等待页（提纯桩延迟 1.2s，处理状态必须视觉可见），
    // 完成后同页签自动刷新为干净核心内容版（含「已 AI 提纯」标识）
    await expect(preview.getByText('AI 正在提纯正文')).toBeVisible({ timeout: 10_000 })
    await expect(preview.getByText('已 AI 提纯')).toBeVisible({ timeout: 20_000 })
    const brand = preview.getByRole('img', { name: '藏舟', exact: true })
    await expect(brand).toBeVisible()
    await expect.poll(() => brand.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await expect(preview.locator('link[rel="icon"]')).toHaveAttribute('href', '/brand/favicon.svg')
    const tabIcon = await preview.request.get(`${BASE}/brand/favicon.svg`)
    expect(tabIcon.headers()['content-type']).toContain('image/svg+xml')
    const body = await preview.locator('body').innerText()
    expect(body).toContain('一篇深度文章')
    expect(body).toContain('核心内容（AI 提纯）')
    expect(body).toContain('以上已去除导航/页脚噪音') // 提纯结果在场（桩内嵌原文片段，故不断言原文缺失）
    expect(body).toContain('原文：')
    await expect(preview.getByRole('link', { name: '下载 Markdown' })).toBeVisible()
    await expect(preview.getByRole('button', { name: '打印 / 存为 PDF' })).toBeVisible()

    const placeholder = preview.getByRole('img', { name: '步骤示例（图片暂不可用）' })
    await expect(placeholder).toBeVisible()
    await expect(preview.locator('figure figcaption', { hasText: '步骤示例' })).toBeVisible()
    await expect(preview.locator('img[alt="结果示例"]')).toBeVisible()
    const before = preview.url()
    const pageCount = page.context().pages().length
    await preview.evaluate(() => { document.documentElement.dataset.testDocument = 'original' })
    const reformat = preview.getByRole('button', { name: '重新整理', exact: true })
    await preview.locator('.kb-body').evaluate(el => { el.setAttribute('data-test-reading', 'original') })
    await reformat.click()
    await expect(preview.getByRole('button', { name: '正在整理…' })).toBeDisabled()
    const progress = preview.locator('.kb-progress')
    await expect(progress).toBeVisible()
    expect(await progress.evaluate(el => getComputedStyle(el, '::after').animationName)).toBe('kb-processing')
    await expect(preview.locator('.kb-body')).toContainText('核心内容')
    await expect(preview.getByRole('status')).toHaveText('整理完成，排版与当前阅读版一致')
    await expect(preview.locator('.kb-body')).toHaveAttribute('data-test-reading', 'original')
    await expect(reformat).toBeEnabled()
    await expect(progress).toBeHidden()
    await expect(placeholder).toBeVisible()
    expect(preview.url()).toBe(before)
    expect(page.context().pages()).toHaveLength(pageCount)
    expect(await preview.locator('html').getAttribute('data-test-document')).toBe('original')

    changedReading = true
    await reformat.click()
    await expect(preview.getByRole('status')).toHaveText('阅读版已更新')
    await expect(preview.getByRole('heading', { name: '新增阅读小节' })).toBeVisible()
    expect(preview.url()).toBe(before)
    await preview.getByText('文章目录', { exact: true }).click()
    await preview.getByRole('link', { name: '操作步骤', exact: true }).click()
    await expect(preview).toHaveURL(/#kb-section-3$/)
    await expect(preview.locator('#kb-section-3 + ol')).toContainText('保存修改')

    await preview.route('**/api/v1/materials/*/reformat', route => route.fulfill({
        status: 422, contentType: 'application/json', body: JSON.stringify({ hint: '模型暂不可用，请稍后重试' }),
    }))
    await reformat.click()
    await expect(preview.getByRole('status')).toHaveText('模型暂不可用，请稍后重试')
    await expect(preview.locator('.kb-body')).toContainText('核心内容')
    await expect(reformat).toBeEnabled()
    await expect(progress).toBeHidden()
    await expect(placeholder).toBeVisible()
    await preview.unroute('**/api/v1/materials/*/reformat')

    // 工具栏 .md 下载：front-matter + 全文
    const dlPromise = preview.waitForEvent('download')
    await preview.getByRole('link', { name: '下载 Markdown' }).click()
    const dl = await dlPromise
    expect(dl.suggestedFilename()).toBe('一篇深度文章.md')
    const chunks: Buffer[] = []
    for await (const c of (await dl.createReadStream()) as unknown as AsyncIterable<Buffer>) chunks.push(c)
    const md = Buffer.concat(chunks).toString('utf8')
    expect(md.startsWith('---')).toBe(true)
    expect(md).toContain('https://materials.example/blog/deep-dive')
    expect(md).toContain('核心内容（AI 提纯）')
    await preview.close()
    await page.close()
})

test('移出资料库：行消失且书签仍在库', async () => {
    const page = await browser.newPage()
    await page.goto(`${BASE}/#materials`)
    await page.waitForLoadState('domcontentloaded')
    const imageRow = row(page, '一张直链图片')
    await expect(imageRow).toBeVisible({ timeout: 15_000 })
    // D101：materialized 行的移出 title 按书签去向区分（回原目录 / 保留），正则匹配两种形态
    await imageRow.hover()
    await imageRow.getByTitle(/移出资料库/).click()
    await expect(row(page, '一张直链图片')).toHaveCount(0, { timeout: 10_000 })

    // 书签本体不动：书签库仍可搜到
    await page.goto(`${BASE}/#bookmarks`)
    await page.waitForLoadState('domcontentloaded')
    await expect(page.locator('[data-bid]').filter({ hasText: '一张直链图片' }).first()).toBeVisible({
        timeout: 15_000,
    })
    await page.close()
})

test('知识库导出（D158/D160）：zip 直下（唯一形态）+ 模块开关门控', async () => {
    const page = await browser.newPage()
    await page.goto(`${BASE}/#materials`)
    await page.waitForLoadState('domcontentloaded')
    const exportBtn = page.getByRole('button', { name: '导出知识库' })
    await expect(exportBtn).toBeVisible({ timeout: 15_000 })

    // 弹窗只有范围选择（D160 撤掉方式/预览；在线查看收口在行内「查看 Markdown」）；唯一形态 = zip 直下
    await exportBtn.click()
    await expect(page.getByText('当前筛选')).toBeVisible()
    await expect(page.getByText('在线预览')).toHaveCount(0)
    const dlPromise = page.waitForEvent('download')
    await page.getByRole('button', { name: '下载压缩包' }).click()
    const dl = await dlPromise
    expect(dl.suggestedFilename()).toMatch(/^materials-kb-\d{8}\.zip$/)
    const chunks: Buffer[] = []
    for await (const c of (await dl.createReadStream()) as unknown as AsyncIterable<Buffer>) chunks.push(c)
    const zip = Buffer.concat(chunks)
    expect(zip.subarray(0, 2).toString('latin1')).toBe('PK')
    expect(zip.toString('latin1')).toContain('index.md')

    // 模块门控：设置 → 功能模块 → 关闭「知识库导出」→ 资料页入口消失（数据与资料页签不受影响）
    await page.goto(`${BASE}/#capabilities/modules`)
    await page.waitForLoadState('domcontentloaded')
    const kbSwitch = page.getByRole('switch', { name: '知识库导出' })
    await expect(kbSwitch).toBeVisible({ timeout: 15_000 })
    await expect(kbSwitch).toHaveAttribute('aria-checked', 'true')
    await kbSwitch.click()
    await expect(kbSwitch).toHaveAttribute('aria-checked', 'false')
    // 账号级落库（D127）后重新加载，开关态保持
    await page.reload()
    await expect(page.getByRole('switch', { name: '知识库导出' })).toHaveAttribute('aria-checked', 'false', {
        timeout: 15_000,
    })
    await page.goto(`${BASE}/#materials`)
    await page.waitForLoadState('domcontentloaded')
    await expect(page.getByRole('button', { name: '导出知识库' })).toHaveCount(0)
    await expect(row(page, '一篇深度文章')).toBeVisible({ timeout: 15_000 }) // 资料页本体不受插件开关影响

    // 恢复默认开（同文件其他用例与重跑稳定性）
    await page.goto(`${BASE}/#capabilities/modules`)
    await page.waitForLoadState('domcontentloaded')
    await page.getByRole('switch', { name: '知识库导出' }).click()
    await expect(page.getByRole('switch', { name: '知识库导出' })).toHaveAttribute('aria-checked', 'true')
    await page.close()
})
