/** D146 导入内核单测：分批口径 / 幂等键 / 断点续传 / 计数合并（welcome 与 options 共用同一实现） */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls: Array<{ path: string; opts: { idempotencyKey?: string; body: string } }> = []

vi.mock('./api', () => ({
    api: async (path: string, opts: { idempotencyKey?: string; body: string }) => {
        calls.push({ path, opts })
        const items = JSON.parse(opts.body).items as unknown[]
        return { imported: items.length - 1, skipped_duplicate: 1, skipped_invalid: 0 }
    },
}))
vi.mock('./device', () => ({ getDeviceId: vi.fn(async () => 'device-x') }))

import { getDeviceId } from './device'
import { flattenBookmarkTree, normalizeIngestItem, type TreeNode } from './import'
import type { BoundImportRequest } from './browser-reimport'

const { importItems, newImportKey } = await import('./ingest')

const items = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ url: `https://e.test/${i}`, title: `t${i}`, folderPath: [] }))

beforeEach(() => calls.length = 0)

describe('importItems（D146）', () => {
    it('250 条 = 3 批，键为 <key>-<批次序号>，计数逐批累加', async () => {
        const seen: number[] = []
        const stat = await importItems(items(250), 'k', s => seen.push(s.batch))
        expect(calls.map(c => c.opts.idempotencyKey)).toEqual(['k-0', 'k-1', 'k-2'])
        expect(stat).toMatchObject({ total: 250, imported: 99 + 99 + 49, skipped: 3, batches: 3, batch: 3 })
        expect(seen).toEqual([1, 2, 3])
    })

    it('断点续传：resumeFrom batch=1 时从第 2 批续跑，不重发已确认批', async () => {
        const resume = { total: 250, imported: 99, skipped: 1, invalid: 0, batch: 1, batches: 3 }
        const stat = await importItems(items(250), 'k', () => {}, resume)
        expect(calls.map(c => c.opts.idempotencyKey)).toEqual(['k-1', 'k-2'])
        expect(stat.imported).toBe(99 + 99 + 49)
    })

    it('每批携带 deviceId（D44 身份映射）且条目形状走展平口径', async () => {
        const tree: TreeNode[] = [
            {
                id: '0',
                title: '',
                children: [
                    {
                        id: '1',
                        title: '书签栏',
                        children: [
                            { id: '11', title: '开发', children: [{ id: '12', title: 'E', url: 'https://e.test/1' }] },
                        ],
                    },
                ],
            },
        ]
        // welcome 会对树条目再次归一；补入使用同一展平出口，两者都不能丢失 D152 来源元数据。
        await importItems(flattenBookmarkTree(tree, 'bar').map(normalizeIngestItem), 'k', () => {})
        const body = JSON.parse(calls[0]!.opts.body) as { deviceId: string; items: Array<Record<string, unknown>> }
        expect(body.deviceId).toBe('device-x')
        expect(body.items[0]).toEqual({ url: 'https://e.test/1', title: 'E', folderPath: ['开发'], browserId: '12', root: 'bar', browserFolderIds: ['11'] })
    })

    it('D151 可注入绑定请求和本地 deviceId，不经动态 api 或首次 device 注册', async () => {
        vi.mocked(getDeviceId).mockClear()
        const bodies: Array<{ deviceId: string; items: unknown[] }> = []
        const request: BoundImportRequest = async <T>(_path: string, init?: RequestInit & { idempotencyKey?: string }) => {
            const body = JSON.parse(String(init?.body))
            bodies.push(body)
            return { imported: body.items.length, skipped_duplicate: 0, skipped_invalid: 0 } as T
        }
        const stat = await importItems(items(105), 'bound', () => {}, null, { request, deviceId: 'local-device' })
        expect(stat.imported).toBe(105)
        expect(bodies.map(body => [body.deviceId, body.items.length])).toEqual([['local-device', 100], ['local-device', 5]])
        expect(getDeviceId).not.toHaveBeenCalled()
        expect(calls).toHaveLength(0)
    })

    it('D151 绑定请求拒绝旧账号后不续批，已确认进度仍可用于原账号重试', async () => {
        const seen: number[] = []
        let n = 0
        const request: BoundImportRequest = async <T>() => {
            if (++n === 2) throw new Error('account_changed')
            return { imported: 100, skipped_duplicate: 0, skipped_invalid: 0 } as T
        }
        await expect(importItems(items(250), 'bound', s => seen.push(s.batch), null, { request, deviceId: 'd' })).rejects.toThrow('account_changed')
        expect(n).toBe(2)
        expect(seen).toEqual([1])
        expect(calls).toHaveLength(0)
    })

    it('幂等键格式稳定且每次不同（重放由服务端兜底，前缀区分入口）', () => {
        const a = newImportKey('options-reimport')
        expect(a.startsWith('options-reimport-')).toBe(true)
        expect(a).not.toBe(newImportKey('options-reimport'))
    })
})

it('D213 引导重试沿用关联键，末批携带已确认批次累计值', async () => {
    const importContext = { id: crypto.randomUUID(), source: 'tree' as const }
    await importItems(items(201), 'k', () => {}, null, { importContext })
    const contexts = calls.map(c => JSON.parse(c.opts.body).importContext)
    expect(contexts.map(c=>c.id)).toEqual([importContext.id,importContext.id,importContext.id])
    expect(contexts.map(c=>c.last)).toEqual([false,false,true])
    expect(contexts[2]).toMatchObject({imported:198,skipped:2,invalid:0})
})
