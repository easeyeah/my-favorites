import { PRODUCT_NAME, sameServiceOrigin } from '@mf/shared'
import { makeChallenge } from './connect-account'
import { tokenDigest } from './token-digest'
import { browser } from 'wxt/browser'
import { getConfig } from './api'

export async function openConnection() {
    try {
        await chrome.action.openPopup()
        return
    } catch {
        // 欢迎页等扩展标签里，工具栏弹窗经常找不到活动窗口，改为直接打开连接页。
    }
    try {
        await browser.tabs.create({ url: browser.runtime.getURL('/popup.html') })
        return
    } catch {
        const hint = `请点击浏览器工具栏中的 ${PRODUCT_NAME} 连接服务。`
        if (typeof window === 'undefined') throw new Error(hint)
        window.alert(hint)
    }
}

// 新标签先登记再导航，URL 仅含公开的插件 ID、目的页和一次性挑战摘要。
export async function openAdminPage(route = 'overview') {
    const { serverUrl, token, activeServer, servers } = await getConfig()
    // 首次使用或已移除地址时，不将用户带到开发环境的默认回环地址。
    if (!token && !activeServer && !servers?.some(s => sameServiceOrigin(s.url, serverUrl))) return openConnection()
    const target = new URL(serverUrl)
    if (!/^https?:$/.test(target.protocol)) throw new Error('请检查服务地址')
    const pair = token ? undefined : await makeChallenge()
    target.hash = new URLSearchParams({
        mf: browser.runtime.id,
        route: pair ? 'pair' : route,
        ...(pair ? { challenge: pair.challenge } : {}),
    }).toString()
    const tab = await browser.tabs.create({ url: 'about:blank' })
    if (tab.id === undefined) throw new Error('无法创建管理台标签')
    if (token)
        await browser.storage.session.set({
            adminLaunch: { tab: tab.id, at: Date.now(), serverUrl, digest: await tokenDigest(token) },
        })
    else if (pair)
        await browser.storage.session.set({
            pairLaunch: { tab: tab.id, at: Date.now(), serverUrl, ...pair },
        })
    await browser.tabs.update(tab.id, { url: target.href })
}
