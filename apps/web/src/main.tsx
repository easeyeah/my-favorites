/** my-favorites Web 管理台入口（F6.2）：自建端单容器自带，打开服务端地址即是管理台 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '@/App'
import { isMock } from '@/lib/mock'
import './index.css'

// D82：?mock 演示态外部变更模拟入口（真实模式无操作）
// D139：动态加载——生产主 bundle 不含 mock 模拟器
if (isMock()) {
    void import('@/lib/mock/backend').then(({ installMockSimulator }) => installMockSimulator())
}

createRoot(document.getElementById('root')!).render(
    <StrictMode>
        <App />
    </StrictMode>,
)
