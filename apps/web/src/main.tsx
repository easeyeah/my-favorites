import { canonicalServiceOrigin } from '@mf/shared'
import { acceptLaunch } from '@/lib/browser-link'
/** my-favorites Web 管理台入口（F6.2）：自建端单容器自带，打开服务端地址即是管理台 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '@/App'
import { isMock } from '@/lib/mock'
import { shareParamsToAdd } from '@/lib/capture-landing'
import './index.css'

// D143：系统分享落地（Web Share Target GET，Android/桌面安装后可用）→ 归一为 #bookmarks?add= 单点；
// bookmarklet 直接产出同样的 hash，共用 Library 的落地消费逻辑。
const shared = location.hash ? null : shareParamsToAdd(location.search)
if (shared) {
    history.replaceState(
        null,
        '',
        `${location.pathname}#bookmarks?add=${encodeURIComponent(shared.url)}${
            shared.title ? `&title=${encodeURIComponent(shared.title)}` : ''
        }`,
    )
}

// D143：PWA 安装支持——仅生产构建、非演示模式注册最小 network-only SW（不做离线壳）
const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env
if (viteEnv?.PROD && !isMock() && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        void navigator.serviceWorker.register('/sw.js').catch(() => undefined)
    })
}

// D82：?mock 演示态外部变更模拟入口（真实模式无操作）
// D139：动态加载——生产主 bundle 不含 mock 模拟器
if (isMock()) {
    void import('@/lib/mock/backend').then(({ installMockSimulator }) => installMockSimulator())
}

function mount() {
    createRoot(document.getElementById('root')!).render(
        <StrictMode>
            <App />
        </StrictMode>,
    )
}
function boot() {
    if (location.hash.startsWith('#mf='))
        void acceptLaunch()
            .catch(() => console.warn('插件登录衔接不可用，请检查连接或手动登录'))
            .finally(mount)
    else mount()
}
const canonicalOrigin = location.protocol.startsWith('http') ? canonicalServiceOrigin(location.origin) : location.origin
if (canonicalOrigin !== location.origin)
    location.replace(canonicalOrigin + location.pathname + location.search + location.hash)
else boot()
