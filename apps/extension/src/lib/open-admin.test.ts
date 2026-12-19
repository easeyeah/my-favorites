import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    browser: {
        runtime: { getURL: vi.fn((path: string) => `chrome-extension://ext${path}`), id: 'ext' },
        tabs: { create: vi.fn(), update: vi.fn() },
        storage: { session: { set: vi.fn() } },
    },
    getConfig: vi.fn(),
    openPopup: vi.fn(),
    alert: vi.fn(),
}))

vi.mock('wxt/browser', () => ({ browser: mocks.browser }))
vi.mock('./api', () => ({ getConfig: mocks.getConfig }))
vi.mock('./connect-account', () => ({ makeChallenge: vi.fn() }))
vi.mock('./token-digest', () => ({ tokenDigest: vi.fn() }))

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    mocks.browser.tabs.create.mockResolvedValue({ id: 3 })
    vi.stubGlobal('chrome', {
        action: { openPopup: mocks.openPopup },
    })
    vi.stubGlobal('window', { alert: mocks.alert })
})

it('工具栏弹窗能打开时不另开连接页', async () => {
    mocks.openPopup.mockResolvedValue(undefined)
    const { openConnection } = await import('./open-admin')
    await openConnection()
    expect(mocks.openPopup).toHaveBeenCalledOnce()
    expect(mocks.browser.tabs.create).not.toHaveBeenCalled()
})

it('欢迎页打不开工具栏弹窗时改为打开连接页', async () => {
    mocks.openPopup.mockRejectedValue(new Error('Could not find an active browser window.'))
    const { openConnection } = await import('./open-admin')
    await openConnection()
    expect(mocks.browser.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://ext/popup.html' })
    expect(mocks.alert).not.toHaveBeenCalled()
})
