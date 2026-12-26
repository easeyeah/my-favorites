/** 导入按遍历顺序写入 browser_order，管理台在同步上报前也能跟随收藏夹位置。 */
import { afterEach, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

const ingest = (items: unknown[], key: string) =>
    env!.app.request('/api/v1/bookmarks/ingest', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ idempotencyKey: key, items }),
    })

describe('导入写入收藏夹顺序', () => {
    it('列表和目录树跟随导入遍历顺序，不按添加时间或目录名回退', async () => {
        env = makeEnv()
        const res = await ingest(
            [
                {
                    url: 'https://example.com/zeta',
                    title: 'Zeta',
                    folderPath: ['zeta-folder'],
                    addedAt: '2020-01-01T00:00:00.000Z',
                },
                {
                    url: 'https://example.com/alpha',
                    title: 'Alpha',
                    folderPath: ['alpha-folder'],
                    addedAt: '2024-06-01T00:00:00.000Z',
                },
                {
                    url: 'https://example.com/middle',
                    title: 'Middle',
                    folderPath: ['zeta-folder'],
                    addedAt: '2022-01-01T00:00:00.000Z',
                },
            ],
            'import-order-1',
        )
        expect(res.status).toBe(200)
        const page = (await (await env.app.request('/api/v1/bookmarks/page?limit=10')).json()) as {
            items: Array<{ title: string }>
        }
        expect(page.items.map(item => item.title)).toEqual(['Zeta', 'Alpha', 'Middle'])
        const tree = (await (await env.app.request('/api/v1/folders/tree')).json()) as Array<{
            name: string
            parent_id: string | null
            is_system_inbox: number
        }>
        expect(tree.filter(folder => folder.parent_id === null && folder.is_system_inbox !== 1).map(folder => folder.name)).toEqual([
            'zeta-folder',
            'alpha-folder',
        ])
    })

    it('分批导入按批次顺序追加，后一批不打乱前一批位置', async () => {
        env = makeEnv()
        expect(
            (
                await ingest(
                    [{ url: 'https://example.com/one', title: 'One', folderPath: ['B-folder'], addedAt: '2020-01-01T00:00:00.000Z' }],
                    'import-order-batch-0',
                )
            ).status,
        ).toBe(200)
        expect(
            (
                await ingest(
                    [{ url: 'https://example.com/two', title: 'Two', folderPath: ['A-folder'], addedAt: '2024-01-01T00:00:00.000Z' }],
                    'import-order-batch-1',
                )
            ).status,
        ).toBe(200)
        const page = (await (await env.app.request('/api/v1/bookmarks/page?limit=10')).json()) as {
            items: Array<{ title: string }>
        }
        expect(page.items.map(item => item.title)).toEqual(['One', 'Two'])
        const tree = (await (await env.app.request('/api/v1/folders/tree')).json()) as Array<{
            name: string
            parent_id: string | null
            is_system_inbox: number
        }>
        expect(tree.filter(folder => folder.parent_id === null && folder.is_system_inbox !== 1).map(folder => folder.name)).toEqual([
            'B-folder',
            'A-folder',
        ])
    })
})
