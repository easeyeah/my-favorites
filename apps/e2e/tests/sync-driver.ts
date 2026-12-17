import { expect, type Page } from '@playwright/test'

// 引擎回归需要保留 chrome.bookmarks 上下文。用户操作链另由 options-ui 的管理台用例覆盖。
export async function driveSync(page: Page, action: 'on' | 'off' | 'now' | 'confirm' | 'restore' | 'status') {
    const result = await page.evaluate(async action => {
        const response = await chrome.runtime.sendMessage(
            action === 'status'
                ? { type: 'sync-status' }
                : action === 'on' || action === 'off'
                  ? { type: 'sync-set', on: action === 'on' }
                  : { type: 'sync-now', confirmDeletes: action === 'confirm', cancelDeletes: action === 'restore' },
        )
        if (!response || response.error) throw new Error(response?.error ?? '同步服务不可达')
        return chrome.runtime.sendMessage({ type: 'sync-status' })
    }, action)
    if (action === 'on' || action === 'off') expect(result.on).toBe(action === 'on')
    if (action === 'on') expect(result.info).toBeDefined()
    return result
}
