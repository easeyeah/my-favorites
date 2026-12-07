/**
 * 整理预览（待评估）：《整理预览与准确率评估》v3 §9 隔离 E2E（真实服务端 + 管理台，匿名 fixture；
 * 未配置模型 → 规则模式——规则模式只复用既有同名目录、不建新目录，「不建 / 级联 / 成组复算」路径
 * 由服务端集成测试 organize-preview.test.ts 锁定，这里走 UI 全链路）。
 * 两种范围各一：预览 → 零变更断言 → 树上数字 → 👎 一条 → 应用 → 真实条数等于树上「之后」→ 撤销回位。
 * 断言以服务端真相（REST）为准，界面状态用可查询属性/文本等待收敛，不用固定等待促成通过。
 */
import { test, expect, chromium, type Page } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => {
    await startServer()
})
test.afterAll(() => stopServer())

type FolderRow = { id: string; name: string; parent_id: string | null }
type BmRow = { id: string; title: string; folder_id: string }

async function ingest(items: Array<{ url: string; title: string; folderPath: string[] }>): Promise<void> {
    const res = await fetch(`${BASE}/api/v1/bookmarks/ingest`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idempotencyKey: `pv-e2e-${Math.random()}`, items }),
    })
    expect(res.status).toBe(200)
}
const folders = async (): Promise<FolderRow[]> => (await (await fetch(`${BASE}/api/v1/folders`)).json()) as FolderRow[]
const bookmarks = async (): Promise<BmRow[]> => (await (await fetch(`${BASE}/api/v1/bookmarks`)).json()) as BmRow[]

/** 书签 → 目录 的映射快照（零变更断言与应用结果断言共用） */
const placement = async (): Promise<Map<string, string>> => {
    const rows = await bookmarks()
    return new Map(rows.map(b => [b.title, b.folder_id]))
}

async function openFolder(page: Page, name: string): Promise<void> {
    await page.locator('button[title^="点击进入"]').filter({ hasText: name }).click()
    await expect(page.locator('header p').first()).toContainText(name)
}

/** 发起预览并等到预览模式（对话框自动移交；地址带 ?preview=） */
async function startPreview(page: Page, hook: string): Promise<void> {
    await page.locator(`[${hook}]`).click()
    // D113 交付记录②：规划很快时对话框「首拍即 review」直接移交预览模式——对话框只是
    // 中间态，最终契约是预览可见（先等两者之一，再等预览终态）
    await expect(page.locator('[data-organize-task], [data-organize-preview]').first()).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-organize-preview]')).toBeVisible({ timeout: 30_000 })
    await expect(page).toHaveURL(/preview=/)
    await expect(page.locator('[data-preview-state]')).toHaveText('待评估')
}

/** 在预览树里点开一个目录节点（按可见文本） */
async function openTreeNode(page: Page, name: string): Promise<void> {
    await page.locator('[data-preview-tree] button').filter({ hasText: name }).first().click()
    await expect(page.locator('[data-preview-node-path]')).toContainText(name)
}

/** 在当前节点明细里 👎 指定书签 */
async function rejectRow(page: Page, title: string): Promise<void> {
    const row = page.locator('[data-preview-item]').filter({ hasText: title }).first()
    await expect(row).toBeVisible()
    await row.locator('[data-preview-wrong]').click()
    await expect(page.locator('[data-preview-verdict]')).toContainText('不对 1')
}

test('目录范围：预览 → 零变更 → 树上数字 → 👎 一条 → 应用 → 真实条数=树上「之后」→ 撤销回位', async () => {
    await ingest([
        { url: 'https://github.com/acme/pv-1', title: '预览甲', folderPath: ['预览验收'] },
        { url: 'https://github.com/acme/pv-2', title: '预览乙', folderPath: ['预览验收'] },
        { url: 'https://github.com/acme/pv-3', title: '预览丙', folderPath: ['预览验收'] },
        { url: 'https://github.com/acme/pv-4', title: '预览丁', folderPath: ['预览验收'] },
        { url: 'https://github.com/acme/pv-seed', title: '已在开发', folderPath: ['预览验收', '开发'] },
    ])
    const before = await placement()
    const beforeFolders = (await folders())
        .map(f => f.id)
        .sort()
        .join()
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
    await page.goto(`${BASE}/#bookmarks`)
    await openFolder(page, '预览验收')

    await startPreview(page, 'data-preview-start')

    // 预览条：可验证的承诺 + 摘要（规则模式：4 条拟移动复用「开发」，无转资料）
    await expect(page.locator('[data-preview-promise]')).toContainText('还没有移动书签，也没有创建目录')
    await expect(page.locator('[data-preview-summary]')).toContainText('拟移动 4')
    const devId = (await folders()).find(f => f.name === '开发')!.id
    const devRow = page.locator(`[data-preview-count="f:${devId}"]`)
    await expect(devRow).toHaveText(/1 → 5/) // 树上数字：开发 now 1 + 移入 4 = after 5

    // 零变更锁：预览停放期间书签位置与目录表全部未动
    expect(await placement()).toEqual(before)
    expect(
        (await folders())
            .map(f => f.id)
            .sort()
            .join(),
    ).toBe(beforeFolders)

    // 点开「开发」目录：移入 4，👍👎 逐条评估；👎 一条 → 树上数字立即变化 + 就绪度出现
    await openTreeNode(page, '开发')
    await expect(page.locator("[data-preview-tab='in']")).toContainText('移入 4')
    await rejectRow(page, '预览甲')
    await expect(devRow).toHaveText(/1 → 4/)

    // 应用：预览退出、对话框接管提交；真实条数等于树上「之后」
    await page.locator('[data-preview-apply]').click()
    const dialog = page.locator('[data-organize-task]')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText(/已按本地规则与原型归位 3 条/)).toBeVisible({ timeout: 20_000 })
    const after = await placement()
    const treeNow = await folders()
    expect(treeNow.find(f => f.name === '开发')!.id).toBe(devId)
    expect(after.get('预览乙')).toBe(devId)
    expect(after.get('预览丙')).toBe(devId)
    expect(after.get('预览丁')).toBe(devId)
    expect(after.get('预览甲')).toBe(before.get('预览甲')) // 👎 保留原位
    const rootId = treeNow.find(f => f.name === '预览验收')!.id
    expect(treeNow.filter(f => f.name === '开发')).toHaveLength(1)

    // 整次撤销：书签回位（与服务端集成测试同一安全面）
    await dialog.getByRole('button', { name: '撤销本次整理' }).click()
    await expect(dialog.getByText(/已恢复 3 条/)).toBeVisible({ timeout: 20_000 })
    const undone = await placement()
    expect(undone).toEqual(before)
    await browser.close()
})

test('整库范围：树底「预览整理全部书签」→ 零变更 → 👎 一条 → 应用 → 撤销回位；收纳盒与私人收藏不参与', async () => {
    await ingest([
        { url: 'https://figma.com/acme/pv-1', title: '整库预览甲', folderPath: ['全库预览'] },
        { url: 'https://figma.com/acme/pv-2', title: '整库预览乙', folderPath: ['全库预览'] },
        { url: 'https://figma.com/acme/pv-3', title: '整库预览丙', folderPath: ['全库预览'] },
        { url: 'https://figma.com/acme/pv-seed', title: '已在设计', folderPath: ['全库预览', '设计'] },
    ])
    const before = await placement()
    const browser = await chromium.launch({ channel: 'msedge', headless: true })
    const page = await browser.newPage({ viewport: { width: 1360, height: 900 } })
    await page.goto(`${BASE}/#bookmarks`)

    await startPreview(page, 'data-preview-library-start')
    await expect(page.locator('[data-preview-promise]')).toContainText('还没有移动书签，也没有创建目录')
    const designId = (await folders()).find(f => f.name === '设计')!.id
    await expect(page.locator(`[data-preview-count="f:${designId}"]`)).toHaveText(/1 → 4/)

    // 预览条注明范围口径：收纳盒与「私人收藏」不参与
    await openTreeNode(page, '设计')
    await expect(page.locator("[data-preview-tab='in']")).toContainText('移入 3')
    await expect(page.locator('[data-preview-node]')).toContainText('收纳盒与「私人收藏」不参与这次整理')

    await rejectRow(page, '整库预览甲')
    // 👎 不产生「停放期间变化」：就绪度行不出现，应用按钮不带排除数
    await expect(page.locator('[data-preview-apply]')).toHaveText(/应用整理/)
    await page.locator('[data-preview-apply]').click()
    const dialog = page.locator('[data-organize-task]')
    await expect(dialog).toBeVisible()
    await expect(dialog.getByText(/已按本地规则与原型归位 \d+ 条/)).toBeVisible({ timeout: 20_000 }) // 整库范围覆盖此前残留的待归位书签，条数随库态
    const after = await placement()
    expect(after.get('整库预览乙')).toBe(designId)
    expect(after.get('整库预览丙')).toBe(designId)
    expect(after.get('整库预览甲')).toBe(before.get('整库预览甲'))

    await dialog.getByRole('button', { name: '撤销本次整理' }).click()
    await expect(dialog.getByText(/已恢复 \d+ 条/)).toBeVisible({ timeout: 20_000 })
    expect(await placement()).toEqual(before)

    // （放弃预览的零变更终态由服务端集成测试 organize-preview.test.ts 锁定；UI 流程上面已走通）
    await browser.close()
})
