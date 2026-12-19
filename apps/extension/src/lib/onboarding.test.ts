import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    getConfig: vi.fn(),
    openAdminPage: vi.fn(),
    browser: {
        storage: { local: { get: vi.fn(), set: vi.fn() } },
        runtime: { getURL: vi.fn((path: string) => `chrome-extension://ext${path}`), id: 'ext' },
        tabs: { query: vi.fn(), update: vi.fn(), create: vi.fn() },
        action: { setTitle: vi.fn() },
    },
}))

vi.mock('wxt/browser', () => ({ browser: mocks.browser }))
vi.mock('./api', () => ({ getConfig: mocks.getConfig }))
vi.mock('./open-admin', () => ({ openAdminPage: mocks.openAdminPage }))

let stored: Record<string, unknown>

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    stored = {}
    mocks.browser.storage.local.get.mockImplementation(async (keys: string | string[]) => {
        const names = typeof keys === 'string' ? [keys] : keys
        return Object.fromEntries(names.map(key => [key, stored[key]]))
    })
    mocks.browser.storage.local.set.mockImplementation(async (patch: Record<string, unknown>) => {
        Object.assign(stored, patch)
    })
    mocks.getConfig.mockResolvedValue({ serverUrl: 'http://127.0.0.1:3000' })
    mocks.browser.tabs.query.mockResolvedValue([])
    mocks.browser.tabs.create.mockResolvedValue({ id: 9 })
    mocks.browser.tabs.update.mockResolvedValue({})
    mocks.browser.action.setTitle.mockResolvedValue(undefined)
    mocks.openAdminPage.mockResolvedValue(undefined)
})

it('新安装未连接时判定为未完成', async () => {
    const { beginOnboarding, isOnboardingComplete } = await import('./onboarding')
    await beginOnboarding()
    expect(stored.onboardingComplete).toBe(false)
    expect(await isOnboardingComplete()).toBe(false)
})

it('已连接的存量设备记为已完成，避免重新打扰', async () => {
    mocks.getConfig.mockResolvedValue({ serverUrl: 'http://127.0.0.1:3000', token: 'tok' })
    const { isOnboardingComplete } = await import('./onboarding')
    expect(await isOnboardingComplete()).toBe(true)
    expect(stored.onboardingComplete).toBe(true)
})

it('新安装连上服务后仍要走完引导', async () => {
    const { beginOnboarding, isOnboardingComplete } = await import('./onboarding')
    await beginOnboarding()
    mocks.getConfig.mockResolvedValue({ serverUrl: 'http://127.0.0.1:3000', token: 'tok' })
    expect(await isOnboardingComplete()).toBe(false)
})

it('显式未完成时即使后来连上也不自动算完成', async () => {
    stored.onboardingComplete = false
    mocks.getConfig.mockResolvedValue({ serverUrl: 'http://127.0.0.1:3000', token: 'tok' })
    const { isOnboardingComplete } = await import('./onboarding')
    expect(await isOnboardingComplete()).toBe(false)
})

it('未完成时打开欢迎页；已有标签则激活', async () => {
    const { promptOnboardingIfNeeded, markOnboardingComplete } = await import('./onboarding')
    await promptOnboardingIfNeeded(true)
    expect(mocks.browser.tabs.create).toHaveBeenCalledWith({ url: 'chrome-extension://ext/welcome.html' })
    expect(mocks.browser.action.setTitle).toHaveBeenCalledWith({ title: 'my-favorites · 请完成初始化' })

    mocks.browser.tabs.query.mockResolvedValue([{ id: 3, url: 'chrome-extension://ext/welcome.html' }])
    await promptOnboardingIfNeeded(true)
    expect(mocks.browser.tabs.update).toHaveBeenCalledWith(3, { active: true })

    await markOnboardingComplete()
    expect(stored.onboardingComplete).toBe(true)
    expect(mocks.browser.action.setTitle).toHaveBeenLastCalledWith({ title: 'my-favorites' })
})

it('已连接但未完成初始化时打开管理台首页', async () => {
    stored.onboardingComplete = false
    mocks.getConfig.mockResolvedValue({ serverUrl: 'http://127.0.0.1:3000', token: 'tok' })
    const { promptOnboardingIfNeeded } = await import('./onboarding')
    await promptOnboardingIfNeeded(true)
    expect(mocks.openAdminPage).toHaveBeenCalledWith('overview')
    expect(mocks.browser.tabs.create).not.toHaveBeenCalled()
})
