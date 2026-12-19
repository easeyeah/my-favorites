/**
 * D242：欢迎页只负责未连接时的连接。连上后进入管理台首页完成首启。
 */
import { Icon } from '../../src/components/icon'
import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { browser } from 'wxt/browser'
import { api, getConfig, trackEvent } from '../../src/lib/api'
import { flattenBookmarkTree, type TreeNode } from '../../src/lib/import'
import { openAdminPage, openConnection } from '../../src/lib/open-admin'
import { BrandHeader } from '../../src/components/skeleton'
import './panel.css'

function Welcome() {
    const [connected, setConnected] = useState<boolean | null>(null)
    const [treeCount, setTreeCount] = useState<number | null>(null)
    const [opening, setOpening] = useState(false)
    const [error, setError] = useState('')

    useEffect(() => {
        void trackEvent('onboarding_viewed', { step: 1 }, 'welcome')
    }, [])

    useEffect(() => {
        const check = async () => {
            const cfg = await getConfig()
            if (!cfg.serverUrl || !cfg.token) {
                setConnected(false)
                return
            }
            try {
                await api('/auth/me', {})
                setConnected(true)
            } catch {
                setConnected(false)
            }
        }
        void check()
        window.addEventListener('focus', check)
        return () => window.removeEventListener('focus', check)
    }, [])

    useEffect(() => {
        void browser.bookmarks
            .getTree()
            .then(tree => setTreeCount(flattenBookmarkTree(tree as unknown as TreeNode[], 'all').length))
            .catch(() => setTreeCount(null))
    }, [])

    useEffect(() => {
        if (connected !== true || opening) return
        setOpening(true)
        void openAdminPage('overview').catch(() => {
            setOpening(false)
            setError('无法打开管理台，请检查服务地址后重试。')
        })
    }, [connected, opening])

    return (
        <main className="min-h-screen bg-neutral-50 px-6 py-12 leading-7 dark:bg-neutral-950">
            <div className="mx-auto max-w-3xl">
                <div className="mb-8 flex items-center gap-3">
                    <BrandHeader />
                    <span className="rounded-full bg-neutral-200 px-2.5 py-1 text-xs leading-5 text-neutral-500 dark:bg-neutral-800">
                        安装引导
                    </span>
                </div>
                <div className="mb-8 text-center">
                    <div className="text-4xl">
                        <Icon name="bookmark" size={38} />
                    </div>
                    <h2 className="mt-3 text-xl font-bold leading-8">欢迎使用 my-favorites</h2>
                    <p className="mt-2 text-sm leading-7 text-neutral-500">
                        {connected === true
                            ? '已连接服务，正在打开管理台完成首次导入。'
                            : '先连接书签服务。连上之后，就可以在管理台导入本机书签。'}
                    </p>
                </div>
                {error && (
                    <p className="mb-5 rounded-xl bg-red-50 p-4 text-sm leading-6 text-red-700 dark:bg-red-950 dark:text-red-300">
                        {error}
                    </p>
                )}
                {connected === null && (
                    <div className="rounded-2xl bg-neutral-100 p-5 text-center text-sm leading-7 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                        正在检查服务连接。
                    </div>
                )}
                {connected === false && (
                    <div className="rounded-2xl border-[1.5px] border-indigo-500 bg-white p-6 text-center shadow-sm dark:bg-neutral-900">
                        <p className="text-sm font-semibold leading-6">导入前需要先连接服务</p>
                        <p className="mt-2 text-sm leading-7 text-neutral-500">
                            {treeCount !== null
                                ? `检测到本机可导入 ${treeCount.toLocaleString()} 条。连上之后即可在管理台开始。`
                                : '连上之后，就可以在管理台读取浏览器书签或导入文件。'}
                        </p>
                        <button
                            className="mt-5 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                            onClick={openConnection}
                        >
                            连接服务
                        </button>
                        <p className="mt-4 text-sm leading-7 text-neutral-400">
                            已登录管理台的话，也可以在管理台点「连接浏览器」。
                        </p>
                    </div>
                )}
                {connected === true && (
                    <div className="rounded-2xl bg-neutral-100 p-5 text-center text-sm leading-7 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
                        正在打开管理台…
                        <div className="mt-4">
                            <button
                                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
                                onClick={() => {
                                    setError('')
                                    void openAdminPage('overview').catch(() =>
                                        setError('无法打开管理台，请检查服务地址后重试。'),
                                    )
                                }}
                            >
                                打开管理台
                            </button>
                        </div>
                    </div>
                )}
            </div>
        </main>
    )
}

createRoot(document.getElementById('root')!).render(<Welcome />)
