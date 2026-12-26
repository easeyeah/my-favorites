import { browser } from 'wxt/browser'
import { useEffect, useState } from 'react'
import { getConfig } from '../../src/lib/api'
import { sameServiceOrigin } from '@mf/shared'
import { connectAccount, makeChallenge, PAIR_HASH, RETRY } from '../../src/lib/connect-account'

const HANDSHAKE_MS = 7000 // 管理台请求预算 5 秒，预留标签通信时间
type Target = { origin: string; tabId: number }
export function pairTarget(tab?: chrome.tabs.Tab): Target | undefined {
    if (!tab?.id || !tab.url || !/^https?:/.test(tab.url)) return
    const url = new URL(tab.url)
    if (url.pathname === '/' && !url.search && url.hash === PAIR_HASH) return { origin: url.origin, tabId: tab.id }
}

// 仅用户打开工具栏弹窗时获得 activeTab。只交换一次性挑战摘要和公开扩展 ID。
async function signal(target: Target, challenge: string, finish = false) {
    const [result] = await chrome.scripting
        .executeScript({
            target: { tabId: target.tabId },
            args: [target.origin + '/' + PAIR_HASH, challenge, chrome.runtime.id, finish, HANDSHAKE_MS],
            func: (url, challenge, extensionId, finish, timeout) => {
                const expected = new URL(String(url))
                if (
                    location.pathname !== expected.pathname ||
                    location.search !== expected.search ||
                    location.hash !== expected.hash ||
                    window !== window.top
                )
                    return false
                const detail = { challenge, extensionId }
                if (finish) {
                    window.dispatchEvent(new CustomEvent('mf-pair-finish', { detail }))
                    return true
                }
                return new Promise<boolean>(resolve => {
                    const done = (ok: boolean) => {
                        clearTimeout(timer)
                        window.removeEventListener('mf-pair-reply', reply)
                        resolve(ok)
                    }
                    const reply = (event: Event) => {
                        const data = (event as CustomEvent).detail
                        if (data?.challenge === challenge) done(data.ok === true)
                    }
                    const timer = setTimeout(() => done(false), Number(timeout))
                    window.addEventListener('mf-pair-reply', reply)
                    window.dispatchEvent(new CustomEvent('mf-pair-start', { detail }))
                })
            },
        })
        .catch(() => {
            throw new Error('请刷新管理台，允许插件访问当前网站，再从工具栏重新打开插件。')
        })
    if (!result?.result) throw new Error(RETRY)
}

function failure(e: unknown) {
    return e instanceof Error && e.name === 'Error' && /[一-鿿]/.test(e.message)
        ? e.message
        : '无法验证服务，请检查网络并刷新管理台后重试。'
}
export function Pair({ target, manage }: { target: Target; manage: () => void }) {
    const [error, setError] = useState('')
    const [account, setAccount] = useState('')
    const [trust, setTrust] = useState(false)
    const [approved, setApproved] = useState(false)
    useEffect(() => {
        async function connect() {
            const cfg = await getConfig()
            if (cfg.token && !sameServiceOrigin(cfg.serverUrl, target.origin)) throw new Error('插件已连接其他服务，请先断开原连接。')
            // 任意网页都可以伪造路由。陌生服务首次仅核验服务地址。
            const trusted =
                (cfg.activeServer && sameServiceOrigin(cfg.activeServer, target.origin)) ||
                (cfg.token && sameServiceOrigin(cfg.serverUrl, target.origin)) ||
                cfg.servers?.some(s => sameServiceOrigin(s.url, target.origin)) ||
                browser.runtime.getManifest().host_permissions?.includes(target.origin + '/*')
            if (!trusted && !approved) return setTrust(true)
            const { secret, challenge } = await makeChallenge()
            await signal(target, challenge)
            const result = await connectAccount(cfg, target.origin, secret, target.tabId)
            if (result.created)
                void browser.runtime
                    .sendMessage({ type: 'setup-inbox' })
                    .catch(() => console.warn('请在浏览器与同步中检查收纳盒'))
            await signal(target, challenge, true)
            setAccount(result.username)
        }
        void connect().catch(e => setError(failure(e)))
    }, [target, approved])
    return (
        <main className="popup">
            <header className="flex items-center gap-2">
                <img src="/brand/mark-color.svg" alt="" className="size-7" />
                <h1 role="status" className="text-[15px] font-semibold">
                    {account ? '浏览器已连接' : error ? '未能连接' : trust ? '确认服务地址' : '正在连接管理台…'}
                </h1>
            </header>
            <p className="muted break-all text-xs">{target.origin}</p>
            {account && <p className="break-all text-sm">已登录 {account}，可以开始收藏网页了。</p>}
            {error && <p role="alert">{error}</p>}
            {trust && (
                <>
                    <p className="text-sm">请核对上方地址。连接后，收藏的网页将保存到此服务。</p>
                    <button
                        className="primary"
                        onClick={() => {
                            setTrust(false)
                            setApproved(true)
                        }}
                    >
                        信任此服务地址
                    </button>
                </>
            )}
            {(error || trust) && (
                <button className="accent" onClick={manage}>
                    检查服务与账号
                </button>
            )}
        </main>
    )
}
