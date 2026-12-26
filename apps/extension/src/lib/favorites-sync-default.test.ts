import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    getConfig: vi.fn(),
    storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
}))

vi.mock('./api', () => ({ getConfig: mocks.getConfig }))
vi.mock('wxt/browser', () => ({ browser: { storage: mocks.storage } }))

let stored: Record<string, unknown>

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    stored = {}
    mocks.storage.local.get.mockImplementation(async (keys: string | string[]) => {
        const list = Array.isArray(keys) ? keys : [keys]
        return Object.fromEntries(list.map(key => [key, stored[key]]))
    })
    mocks.storage.local.set.mockImplementation(async (patch: Record<string, unknown>) => {
        Object.assign(stored, patch)
    })
    mocks.storage.local.remove.mockImplementation(async (key: string) => {
        delete stored[key]
    })
    mocks.getConfig.mockImplementation(async () => stored)
})

it('从未对齐过的旧默认关闭，升级后改为默认同步', async () => {
    stored = { token: 't', favoritesSync: false }
    mocks.getConfig.mockImplementation(async () => stored)
    const { migrateFavoritesSyncDefault } = await import('./favorites-sync-default')
    await migrateFavoritesSyncDefault()
    expect(stored.favoritesSyncPref).toBe(true)
})

it('开过同步又关掉的旧设备保持关闭', async () => {
    stored = { token: 't', favoritesSync: false, mfSyncSnapshot: { leaves: {}, folders: {} } }
    mocks.getConfig.mockImplementation(async () => stored)
    const { migrateFavoritesSyncDefault } = await import('./favorites-sync-default')
    await migrateFavoritesSyncDefault()
    expect(stored.favoritesSyncPref).toBe(false)
})

it('用户主动关闭后不再按默认开启', async () => {
    const { wantsFavoritesSync } = await import('./favorites-sync-default')
    expect(wantsFavoritesSync({ token: 't', favoritesSync: false, favoritesSyncPref: false })).toBe(false)
    expect(wantsFavoritesSync({ token: 't', favoritesSync: false, favoritesSyncPref: true })).toBe(true)
    expect(wantsFavoritesSync({ token: 't', favoritesSync: true })).toBe(true)
})
