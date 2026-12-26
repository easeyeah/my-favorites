import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    browser: {
        bookmarks: { getTree: vi.fn() },
        storage: { local: { get: vi.fn(), set: vi.fn() } },
    },
    importItems: vi.fn(),
    newImportKey: vi.fn(() => 'first-key'),
    flattenBookmarkTree: vi.fn(),
    markOnboardingComplete: vi.fn(),
    stopSyncEngine: vi.fn(),
    ensureDefaultFavoritesSync: vi.fn(),
}))

vi.mock('wxt/browser', () => ({ browser: mocks.browser }))
vi.mock('./ingest', () => ({ importItems: mocks.importItems, newImportKey: mocks.newImportKey, INGEST_BATCH: 100 }))
vi.mock('./import', () => ({ flattenBookmarkTree: mocks.flattenBookmarkTree }))
vi.mock('./onboarding', () => ({ markOnboardingComplete: mocks.markOnboardingComplete }))
vi.mock('./sync', () => ({
    stopSyncEngine: mocks.stopSyncEngine,
    ensureDefaultFavoritesSync: mocks.ensureDefaultFavoritesSync,
}))

let stored: Record<string, unknown>

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    stored = {}
    mocks.browser.storage.local.get.mockImplementation(async () => stored)
    mocks.browser.storage.local.set.mockImplementation(async (patch: Record<string, unknown>) => {
        Object.assign(stored, patch)
    })
    mocks.browser.bookmarks.getTree.mockResolvedValue([])
    mocks.flattenBookmarkTree.mockReturnValue([{ url: 'https://a.test', title: 'A', folderPath: [] }])
    mocks.importItems.mockImplementation(async (_items, _key, onProgress) => {
        const stat = { total: 1, imported: 1, skipped: 0, invalid: 0, batch: 1, batches: 1 }
        onProgress(stat)
        return stat
    })
    mocks.markOnboardingComplete.mockResolvedValue(undefined)
    mocks.stopSyncEngine.mockResolvedValue(undefined)
    mocks.ensureDefaultFavoritesSync.mockResolvedValue(undefined)
})

it('预览只返回可导入条数', async () => {
    const { previewFirstImport } = await import('./first-import')
    await expect(previewFirstImport()).resolves.toEqual({ count: 1 })
})

it('导入完成后写入进度并标记初始化完成', async () => {
    const { startFirstImport, firstImportStatus } = await import('./first-import')
    const done = await startFirstImport()
    expect(done.error).toBeUndefined()
    expect(done).toMatchObject({ phase: 'done', imported: 1 })
    expect(done.applied).toBeUndefined()
    expect(mocks.markOnboardingComplete).toHaveBeenCalledOnce()
    expect(mocks.stopSyncEngine).toHaveBeenCalledOnce()
    expect(mocks.ensureDefaultFavoritesSync).toHaveBeenCalledOnce()
    await expect(firstImportStatus()).resolves.toMatchObject({ phase: 'done', imported: 1 })
})

it('本机没有可导入书签时如实失败', async () => {
    mocks.flattenBookmarkTree.mockReturnValue([])
    const { startFirstImport } = await import('./first-import')
    await expect(startFirstImport()).resolves.toMatchObject({
        phase: 'error',
        error: '本机没有可导入的书签（只导入 http/https 链接）',
    })
    expect(mocks.importItems).not.toHaveBeenCalled()
    expect(mocks.stopSyncEngine).toHaveBeenCalledOnce()
    expect(mocks.ensureDefaultFavoritesSync).toHaveBeenCalledOnce()
})
