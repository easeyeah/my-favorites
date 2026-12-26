import { expect, test } from '@playwright/test'
import { BASE, startServer, stopServer } from './fixtures'

test.beforeAll(async () => { await startServer() })
test.afterAll(() => stopServer())

test('隐藏私密选择后，归档、跨目录移动和确认删除只影响当前结果 ID', async ({ page, request }) => {
    const api = BASE + '/api/v1/bookmarks'
    const names = ['范围私密', '范围归档', '范围移动', '范围删除', '范围目标']
    const res = await request.post(api + '/ingest', { data: {
        idempotencyKey: 'library-scope-' + Date.now(),
        items: names.map((title, i) => ({
            title, url: 'https://scope.example/' + i, folderPath: [i === 4 ? '目标目录' : '来源目录'],
        })),
    } })
    expect(res.ok()).toBeTruthy()
    type Row = { id: string; title: string; folder_id: string; status: string; is_private: number }
    const rows = async (): Promise<Row[]> => (await request.get(api, { headers: { 'X-MF-Private': '1' } })).json()
    const initial = await rows()
    const [hidden, archive, move, remove, target] = names.map(name => initial.find(r => r.title === name)!)
    expect((await request.patch(api + '/' + hidden!.id, { data: { isPrivate: true } })).ok()).toBeTruthy()
    await page.goto(BASE + '/#bookmarks')
    const button = (name: string) => page.getByRole('button', { name, exact: true })
    const input = page.getByPlaceholder('搜索书签…')
    const pick = async (row: Row) => {
        await input.fill(row.title)
        await input.press('Enter')
        const item = page.locator('li[data-bid="' + row.id + '"]')
        await expect(page.locator('li[data-bid]')).toHaveCount(1)
        await item.hover()
        await item.getByRole('checkbox').click()
        await expect(page.getByText('已选 1 条')).toBeVisible()
    }
    await button('显示私密书签').click()
    await pick(hidden!)
    await button('隐藏私密书签').click()
    await expect(page.getByText('「范围私密」的搜索结果 · 0 条')).toBeVisible()
    await expect(page.getByText('已选 1 条')).toHaveCount(0)
    await pick(archive!)
    await button('归档').click()
    await expect.poll(async () => (await rows()).find(r => r.id === archive!.id)?.status).toBe('archived')
    await expect(page.getByText('已选 1 条')).toHaveCount(0)
    await expect(page.getByText('「范围归档」的搜索结果 · 1 条')).toBeVisible()
    await pick(move!)
    await button('移动').click()
    await page.getByRole('dialog').getByRole('option', { name: '目标目录' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '移动', exact: true }).click()
    await expect.poll(async () => (await rows()).find(r => r.id === move!.id)?.folder_id).toBe(target!.folder_id)
    await expect(page.getByText('已选 1 条')).toHaveCount(0)
    await pick(remove!)
    await button('删除').click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toBeVisible()
    expect((await rows()).some(r => r.id === remove!.id)).toBe(true)
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    await expect.poll(async () => (await rows()).some(r => r.id === remove!.id)).toBe(false)
    const final = await rows()
    expect(final.find(r => r.id === hidden!.id)).toMatchObject({
        status: hidden!.status, folder_id: hidden!.folder_id, is_private: 1,
    })
    expect(final.map(r => r.id).sort()).toEqual(initial.filter(r => r.id !== remove!.id).map(r => r.id).sort())
})
