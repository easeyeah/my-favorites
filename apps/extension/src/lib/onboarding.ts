import { PRODUCT_NAME } from '@mf/shared'
import { browser } from 'wxt/browser'
import { getConfig } from './api'

/** 欢迎引导是否已走完。旧键 `onboarded` 只表示曾经打开过欢迎页，不能再当完成标记。 */
export const ONBOARDING_COMPLETE_KEY = 'onboardingComplete'

export function welcomePageUrl(): string {
    return browser.runtime.getURL('/welcome.html')
}

/** 新安装先记下未完成，避免连上服务后被存量迁移误判为已完成。 */
export async function beginOnboarding(): Promise<void> {
    const stored = await browser.storage.local.get([ONBOARDING_COMPLETE_KEY])
    if (stored[ONBOARDING_COMPLETE_KEY] === true) return
    await browser.storage.local.set({ [ONBOARDING_COMPLETE_KEY]: false })
}

/**
 * 已完成：显式写过完成标记，或存量设备已经连上服务。
 * 未完成：新安装尚未走完引导，或旧设备打开过欢迎页但从未连接。
 */
export async function isOnboardingComplete(): Promise<boolean> {
    const stored = await browser.storage.local.get([ONBOARDING_COMPLETE_KEY])
    if (stored[ONBOARDING_COMPLETE_KEY] === true) return true
    if (stored[ONBOARDING_COMPLETE_KEY] === false) return false
    const cfg = await getConfig()
    if (cfg.token) {
        await browser.storage.local.set({ [ONBOARDING_COMPLETE_KEY]: true, onboarded: true })
        return true
    }
    return false
}

export async function markOnboardingComplete(): Promise<void> {
    await browser.storage.local.set({ [ONBOARDING_COMPLETE_KEY]: true, onboarded: true })
    await syncOnboardingHint()
}

/** 首次导入完成前先别对齐：否则默认同步会抢先把浏览器树写入空库，首页导入入口消失。 */
export async function shouldDeferDefaultSync(): Promise<boolean> {
    if (await isOnboardingComplete()) return false
    try {
        const { previewFirstImport } = await import('./first-import')
        return (await previewFirstImport()).count > 0
    } catch {
        return false
    }
}

export async function openWelcomePage(): Promise<void> {
    const url = welcomePageUrl()
    const tabs = await browser.tabs.query({})
    const existing = tabs.find(tab => typeof tab.url === 'string' && tab.url.startsWith(url))
    if (existing?.id !== undefined) {
        await browser.tabs.update(existing.id, { active: true })
        return
    }
    await browser.tabs.create({ url })
}

export async function syncOnboardingHint(): Promise<void> {
    const complete = await isOnboardingComplete()
    await browser.action.setTitle({
        title: complete ? PRODUCT_NAME : `${PRODUCT_NAME} · 请完成初始化`,
    })
}

/** 未完成时：未连接打开欢迎页，已连接打开管理台首页。 */
export async function continueOnboarding(): Promise<void> {
    const complete = await isOnboardingComplete()
    await syncOnboardingHint()
    if (complete) return
    const cfg = await getConfig()
    if (cfg.token) {
        const { openAdminPage } = await import('./open-admin')
        await openAdminPage('overview')
        return
    }
    await openWelcomePage()
}

/** 未完成时刷新工具栏提示；`openPage` 为真时按连接状态带到对应首启页。 */
export async function promptOnboardingIfNeeded(openPage = false): Promise<void> {
    const complete = await isOnboardingComplete()
    await syncOnboardingHint()
    if (!complete && openPage) await continueOnboarding()
}
