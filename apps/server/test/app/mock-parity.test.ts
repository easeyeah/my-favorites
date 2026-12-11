/**
 * D139：mock ↔ 真实服务端契约 parity（架构债②的防漂移网）。
 * D109/D115/D117 三次「mock 比真实更正确/同病」事故同源——演示后端与真实实现各写一遍，
 * 契约 parity 靠人工。本测试对同一组关键端点对拍响应形状：
 *  - mock 不得有真实没有的顶层字段（「mock 更正确」危险信号）；
 *  - 共有字段类型一致；列表项核心字段双方都在，mock 项字段 ⊆ 真实项字段。
 * mock 经相对路径导入（全链路无别名）；浏览器全局以内存替身 shim。
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { makeEnv, type TestEnv } from '../test-env'

const mem = new Map<string, string>()
const g = globalThis as typeof globalThis & { localStorage?: unknown; location?: unknown }
g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
}
g.location = { search: '?mock', href: 'http://localhost:3000/?mock', origin: 'http://localhost:3000' }

type MockCtx = { query: URLSearchParams; body?: unknown; headers?: Record<string, string> }
let mockRequest: (method: string, path: string, ctx: MockCtx) => unknown

beforeAll(async () => {
    const mod = (await import('../../../web/src/lib/mock/router')) as {
        mockRequest: (method: string, path: string, ctx: MockCtx) => unknown
    }
    mockRequest = mod.mockRequest
})

let env: TestEnv | undefined
afterEach(() => {
    env?.cleanup()
    env = undefined
})

const shape = (v: unknown): string => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v)

/** 顶层契约：mock 字段 ⊆ 真实字段，共有字段类型一致（null 是可空字段的合法态，不与具体类型互斥） */
function assertTopParity(label: string, real: Record<string, unknown>, mock: Record<string, unknown>) {
    for (const k of Object.keys(mock)) {
        expect(Object.keys(real), `${label}: mock 独有字段 ${k}（D109 危险信号）`).toContain(k)
        if (real[k] === null || mock[k] === null) continue
        expect(shape(mock[k]), `${label}.${k} 类型`).toBe(shape(real[k]))
    }
}

/** 列表项契约：核心字段双方都在；mock 项字段 ⊆ 真实项字段 */
function assertItemParity(
    label: string,
    realItems: Array<Record<string, unknown>>,
    mockItems: Array<Record<string, unknown>>,
    core: string[],
) {
    expect(realItems.length, `${label}: 真实侧需有数据`).toBeGreaterThan(0)
    expect(mockItems.length, `${label}: mock 侧需有数据`).toBeGreaterThan(0)
    const realKeys = new Set(Object.keys(realItems[0]!))
    const mockKeys = Object.keys(mockItems[0]!)
    for (const k of core) {
        expect(realKeys, `${label}: 真实缺核心字段 ${k}`).toContain(k)
        expect(mockKeys, `${label}: mock 缺核心字段 ${k}`).toContain(k)
    }
    for (const k of mockKeys) {
        expect(realKeys, `${label}: mock 项独有字段 ${k}`).toContain(k)
    }
}

const get = async (path: string): Promise<Record<string, unknown>> => {
    const res = await env!.app.request(`/api/v1${path}`)
    expect(res.status, `real GET ${path}`).toBe(200)
    return (await res.json()) as Record<string, unknown>
}
const mockGet = (path: string): Record<string, unknown> => {
    const out = mockRequest('GET', path, { query: new URLSearchParams(path.split('?')[1] ?? '') })
    expect(out, `mock GET ${path}`).toBeDefined()
    return out as Record<string, unknown>
}

describe('D139：mock ↔ 真实契约 parity', () => {
    it('GET /folders：数组项核心字段与字段集', async () => {
        env = makeEnv()
        env.store.createFolder(' parity 目录', null)
        const real = (await get('/folders')) as unknown as Array<Record<string, unknown>>
        const mock = mockGet('/folders') as unknown as Array<Record<string, unknown>>
        expect(Array.isArray(real)).toBe(true)
        expect(Array.isArray(mock)).toBe(true)
        assertItemParity('/folders', real, mock, ['id', 'name', 'parent_id', 'is_system_inbox'])
    })

    it('GET /bookmarks/page：顶层 {items,total} + 项核心字段', async () => {
        env = makeEnv()
        const f = env.store.createFolder('parity', null)
        env.store.createBookmark({
            folderId: f.id,
            urlRaw: 'https://parity.example/',
            urlCanonical: 'https://parity.example/',
            title: 'parity',
        })
        const real = await get('/bookmarks/page?limit=10')
        const mock = mockGet('/bookmarks/page?limit=10')
        assertTopParity('/bookmarks/page', real, mock)
        assertItemParity(
            '/bookmarks/page.items',
            real.items as Array<Record<string, unknown>>,
            mock.items as Array<Record<string, unknown>>,
            ['id', 'title', 'url_raw', 'url_canonical', 'folder_id', 'status', 'is_private', 'added_at', 'pinned'],
        )
    })

    it('GET /materials：顶层 {items,counts,total} + counts 键集', async () => {
        env = makeEnv()
        const real = await get('/materials')
        const mock = mockGet('/materials')
        assertTopParity('/materials', real, mock)
        const realCounts = real.counts as Record<string, unknown>
        const mockCounts = mock.counts as Record<string, unknown>
        assertTopParity('/materials.counts', realCounts, mockCounts)
        for (const k of ['total', 'article', 'video', 'image']) {
            expect(Object.keys(realCounts)).toContain(k)
            expect(Object.keys(mockCounts)).toContain(k)
        }
    })

    it('GET /materials/facets：{categories,tags} 形状', async () => {
        env = makeEnv()
        const real = await get('/materials/facets')
        const mock = mockGet('/materials/facets')
        assertTopParity('/materials/facets', real, mock)
    })

    it('GET /learning/status：mock 字段 ⊆ 真实字段', async () => {
        env = makeEnv()
        const real = await get('/learning/status')
        const mock = mockGet('/learning/status')
        assertTopParity('/learning/status', real, mock)
    })

    it('GET /maintenance/links/status：任务快照形状', async () => {
        env = makeEnv()
        const real = await get('/maintenance/links/status')
        const mock = mockGet('/maintenance/links/status')
        assertTopParity('/maintenance/links/status', real, mock)
    })
})
