/**
 * D156 目录同义体检与合并全链路（真实服务端 + 真浏览器）：
 * 用户直建两个同义目录（浏览器/管理台直建不被拦）→ 体检检出建议 → 管理台面板点合并
 * → 书签聚拢、目录减少 → 面板消失。回退验证：去掉合并版本写入时本 spec 的撤销断言会红。
 */
import { expect, test, chromium, type Browser } from '@playwright/test'
import { startAuthServer, stopServer, AUTH_BASE, FIXTURE_ADMIN } from './fixtures'

const BASE = AUTH_BASE
let token = ''
let browser: Browser

test.beforeAll(async () => {
    await startAuthServer()
    const r = await fetch(`${BASE}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(FIXTURE_ADMIN),
    })
    expect(r.ok).toBe(true)
    token = ((await r.json()) as { token: string }).token
    browser = await chromium.launch({ headless: true })
})
test.afterAll(async () => {
    await browser?.close()
    stopServer()
})

async function api<T>(pathname: string, init?: RequestInit): Promise<T> {
    const r = await fetch(`${BASE}/api/v1${pathname}`, {
        ...init,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...init?.headers },
    })
    expect(r.ok, `${pathname} → ${r.status}`).toBe(true)
    return (await r.json()) as T
}

test('同义目录体检 → 合并 → 书签聚拢且版本可撤销', async () => {
    // 1) 用户直建两个同义目录（名称归一相同：空白差异——「E2E 视频」与「E2E视频」归一后同为 e2e视频）
    //    模拟浏览器收藏夹栏直建：用户操作不被拦，事后由体检检出
    const a = await api<{ id: string }>('/folders', {
        method: 'POST',
        body: JSON.stringify({ name: 'E2E 视频' }),
    })
    const b = await api<{ id: string }>('/folders', {
        method: 'POST',
        body: JSON.stringify({ name: 'E2E视频' }),
    })
    // 每目录 3 条书签（体检门槛 PATROL_MIN_BOOKMARKS）
    for (let i = 1; i <= 3; i++) {
        await api('/bookmarks/ingest', {
            method: 'POST',
            body: JSON.stringify({
                idempotencyKey: `d156-a-${i}`,
                items: [{ url: `https://a${i}.example.com/`, title: `A${i}`, folderPath: [] }],
            }),
        })
    }
    for (let i = 1; i <= 3; i++) {
        await api('/bookmarks/ingest', {
            method: 'POST',
            body: JSON.stringify({
                idempotencyKey: `d156-b-${i}`,
                items: [{ url: `https://b${i}.example.com/`, title: `B${i}`, folderPath: [] }],
            }),
        })
    }
    // ingest 的 folderPath 语义是路径不是目标目录，直接把书签移进目标目录（等价用户拖拽）
    const all = await api<Array<{ id: string; url_canonical: string }>>('/bookmarks?limit=100')
    const items = Array.isArray(all) ? all : []
    const aIds = items.filter(x => /a\d\.example\.com/.test(x.url_canonical)).map(x => x.id)
    const bIds = items.filter(x => /b\d\.example\.com/.test(x.url_canonical)).map(x => x.id)
    expect(aIds.length).toBe(3)
    expect(bIds.length).toBe(3)
    await api('/bookmarks/batch-move', { method: 'POST', body: JSON.stringify({ ids: aIds, folderId: a.id }) })
    await api('/bookmarks/batch-move', { method: 'POST', body: JSON.stringify({ ids: bIds, folderId: b.id }) })

    // 2) 体检（生产由 patrol 涓流；这里手动端点幂等触发）
    const scan = await api<{ suggestions: Array<{ id: string; from_folder_id: string; to_folder_id: string }> }>(
        '/folders/synonym-suggestions/scan',
        { method: 'POST' },
    )
    const pair = scan.suggestions.find(
        s => [s.from_folder_id, s.to_folder_id].every(id => id === a.id || id === b.id) && s.from_folder_id !== s.to_folder_id,
    )
    expect(pair, '体检应检出这组同义目录').toBeTruthy()

    // 3) 管理台面板可见并合并（真浏览器；登录态写 web 真实存储键 mf-admin-config / mf-admin-token）
    const page = await browser.newPage()
    await page.addInitScript(
        ([t]) => {
            localStorage.setItem('mf-admin-config', JSON.stringify({ serverUrl: location.origin }))
            localStorage.setItem('mf-admin-token', t as string)
        },
        [token] as unknown as Array<unknown>,
    )
    await page.goto(`${BASE}/#bookmarks`)
    const quietRow = page.getByRole('button', { name: /组疑似重复分类/ })
    await expect(quietRow).toBeVisible({ timeout: 20_000 })
    await quietRow.click()
    await expect(page.getByRole('heading', { name: '疑似重复分类' })).toBeVisible()
    await page.getByRole('button', { name: '合并', exact: true }).first().click()
    await expect(page.getByText(/已合并/)).toBeVisible({ timeout: 15_000 })

    // 4) 合并结果：一侧目录消失、6 条书签都在保留目录里
    const tree = await api<Array<{ id: string; name: string; totalCount: number }>>('/folders/tree')
    const kept = pair!.to_folder_id
    expect(tree.some(f => f.id === pair!.from_folder_id)).toBe(false)
    const keptNode = tree.find(f => f.id === kept)
    expect(keptNode?.totalCount).toBe(6)

    // 5) 版本可撤销（红线③）：合并写 organize_version
    const versions = await api<{ versions: Array<{ id: string; label?: string }> }>('/organize/versions')
    const mergeVersion = versions.versions.find(v => (v.label ?? '').includes('合并目录'))
    expect(mergeVersion, '合并必须写入 organize_version').toBeTruthy()
    await page.close()
})
