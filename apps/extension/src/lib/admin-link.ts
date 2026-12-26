import { makeChallenge, connectAccount, PAIR_HASH, RETRY } from './connect-account'
import { isBrowserAction, sameServiceOrigin, type BrowserAction, type BrowserImportPayload } from '@mf/shared'
import { tokenDigest } from './token-digest'
import { browser } from 'wxt/browser'
import { extensionClientHeaders, getConfig, type ExtensionConfig } from './api'

const LAUNCH_WINDOW_MS = 30_000 // 仅允许刚由插件创建的标签发起免密衔接
// 允许填写登录或注册表单，服务端一次性授权仍仅有效 30 秒。
const PAIR_LAUNCH_MS = 10 * 60_000
type Execute = (
    action: BrowserAction,
    cfg: ExtensionConfig,
    username: string,
    userId: string,
    payload: BrowserImportPayload,
) => Promise<unknown>
export function installAdminLink(execute: Execute, setupInbox: () => Promise<unknown>) {
    let redeeming = false
    async function handle(
        message: { action: string; code?: string; scope?: unknown; revision?: unknown },
        sender: chrome.runtime.MessageSender,
    ) {
        if (!sender.url || sender.frameId !== 0 || !sender.tab?.id || sender.id) return
        const url = new URL(sender.url)
        if (
            !message ||
            typeof message.action !== 'string' ||
            url.pathname !== '/' ||
            url.search ||
            sender.origin !== url.origin
        )
            return
        const cfg = await getConfig()
        if (!sameServiceOrigin(url.origin, cfg.serverUrl)) return
        // 仅限曾经联动退出、尚未切服或重新连接的本机。摘要不离开插件。
        if (message.action === 'resume') {
            if (cfg.token || !cfg.resumeAccount || !cfg.activeServer || !sameServiceOrigin(cfg.activeServer, url.origin) || redeeming) return
            const pair = await makeChallenge()
            await browser.storage.session.set({
                pairLaunch: {
                    ...pair,
                    tab: sender.tab.id,
                    at: Date.now(),
                    serverUrl: url.origin,
                    resume: cfg.resumeAccount,
                },
            })
            return { challenge: pair.challenge }
        }
        if (message.action === 'pair') {
            if (redeeming || cfg.token || !cfg.activeServer || !sameServiceOrigin(cfg.activeServer, url.origin)) return
            redeeming = true
            try {
                // 管理台已通过 replaceState 清理启动片段，消息来源可能仍带初始 URL。
                const tabUrl = (await browser.tabs.get(sender.tab.id)).url
                if (!tabUrl) return
                const parsed = new URL(tabUrl)
                if (parsed.pathname !== '/' || parsed.search || parsed.hash !== PAIR_HASH || !sameServiceOrigin(parsed.origin, url.origin))
                    return
                const { pairLaunch: launch } = (await browser.storage.session.get('pairLaunch')) as {
                    pairLaunch?: {
                        tab: number
                        at: number
                        serverUrl: string
                        challenge: string
                        secret: string
                        resume?: string
                    }
                }
                if (
                    !launch ||
                    (launch.resume && launch.resume !== cfg.resumeAccount) ||
                    launch.tab !== sender.tab.id ||
                    !sameServiceOrigin(launch.serverUrl, url.origin) ||
                    launch.challenge !== message.code ||
                    Date.now() - launch.at > PAIR_LAUNCH_MS
                )
                    throw new Error(RETRY)
                await browser.storage.session.remove('pairLaunch')
                await connectAccount(cfg, url.origin, launch.secret, launch.tab, launch.resume)
                void setupInbox().catch(() => console.warn('请在浏览器与同步中检查收纳盒'))
                return { ok: true }
            } finally {
                redeeming = false
            }
        }
        if (!cfg.token)
            return (message.action === 'status' || message.action === 'logout') && !!cfg.activeServer && sameServiceOrigin(cfg.activeServer, url.origin)
                ? { error: 'disconnected' }
                : undefined
        const { action, code } = message
        async function post(path: string, body: object) {
            const res = await fetch(url.origin + '/api/v1/auth/browser-' + path, {
                method: 'POST',
                credentials: 'omit',
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
                headers: {
                    authorization: 'Bearer ' + cfg.token,
                    'content-type': 'application/json',
                    ...(await extensionClientHeaders()),
                },
                body: JSON.stringify(body),
            })
            if (!res.ok) {
                if (path === 'verify' && res.status === 403) throw new Error('identity_mismatch')
                throw new Error('连接验证失败，请在工具栏插件中断开后重新连接。')
            }
            const current = await getConfig()
            if (current.token !== cfg.token || !sameServiceOrigin(current.serverUrl, cfg.serverUrl))
                throw new Error('连接已变化，请刷新页面。')
            return res.json()
        }
        if (action === 'login') {
            if (redeeming) return
            redeeming = true
            try {
                const { adminLaunch: g } = (await browser.storage.session.get('adminLaunch')) as {
                    adminLaunch?: { tab: number; at: number; digest: string; serverUrl: string }
                }
                if (
                    !g ||
                    g.tab !== sender.tab.id ||
                    g.digest !== (await tokenDigest(cfg.token)) ||
                    !sameServiceOrigin(g.serverUrl, cfg.serverUrl) ||
                    Date.now() - g.at > LAUNCH_WINDOW_MS
                )
                    return
                await browser.storage.session.remove('adminLaunch')
                return await post('ticket', { action })
            } finally {
                redeeming = false
            }
        }
        if (!isBrowserAction(action) || typeof code !== 'string' || !/^[a-f0-9]{64}$/.test(code)) return
        const { username, userId } = await post('verify', { action, code })
        const payload: BrowserImportPayload = {}
        if (message.scope === 'all' || message.scope === 'bar' || message.scope === 'other') payload.scope = message.scope
        if (typeof message.revision === 'string' && message.revision) payload.revision = message.revision
        const result = await execute(action, cfg, username, userId, payload)
        // 退出在断开前再次检查身份，成功时旧凭据必须已清空。
        if (action === 'logout') return result
        const current = await getConfig()
        if (current.token !== cfg.token || !sameServiceOrigin(current.serverUrl, cfg.serverUrl))
            throw new Error('连接已变化，请刷新页面。')
        return result
    }
    browser.runtime.onMessageExternal.addListener((message, sender, respond) => {
        void handle(message, sender).then(
            result => respond(result ?? null),
            err => respond({ error: err instanceof Error ? err.message : '请检查插件连接' }),
        )
        return true
    })
}
