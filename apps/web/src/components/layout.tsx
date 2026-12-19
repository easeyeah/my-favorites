import { deploymentLabel, reportedDeployment, type DeploymentKind } from '@mf/shared'
import { useCloudSubscription } from '@/lib/use-cloud-subscription'
import { BrowserBadge, useBrowserConnection } from './browser-connection'
/**
 * 应用外壳：小而美的个人工具，不是「页面里套个 app」。
 * 顶部一条轻导航（品牌 + 横向页签 + 状态），下面是居中窄栏、随页面自然滚动——
 * 没有固定高度窗格、没有内部滚动条、没有点阵画布和悬浮卡片。
 * 路由用 location.hash：#tab?key=value，刷新/前进后退均可恢复。
 */
import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react'
import { MonitorPlay, BookMarked, Globe, House, LibraryBig, Search, Settings, Sparkles } from 'lucide-react'
import { cn } from '@/lib/utils'
import { syncNotifyStyle, Toaster } from '@/components/shared'
import { CommandPalette } from '@/components/command-palette'
import { isMock, MOCK_KEY } from '@/lib/mock'
import { startEventStream, stopEventStream, useServerChanges } from '@/lib/events'
import { loadModules, saveModules, type ModuleId, type ModuleState } from '@/lib/modules'
import {
    cachedCapabilitiesHealth,
    cachedCapabilitiesIdentity,
    deriveAuthCapabilities,
    rememberCapabilitiesIdentity,
} from '@/lib/capabilities'
import {
    auth,
    fetchers,
    probeHealth,
    type AdminConfig,
    type AuthIdentity,
    type FolderTreeNode,
    type HealthInfo,
} from '@/lib/api'

export const TAB_KEYS = ['overview', 'bookmarks', 'materials', 'nav', 'settings', 'capabilities'] as const
export type TabKey = (typeof TAB_KEYS)[number]

export interface Route {
    tab: TabKey
    sub?: string // 二级页：如 #settings/account · #capabilities/ai
    params: URLSearchParams
}

function readRoute(): Route {
    const raw = location.hash.replace(/^#/, '')
    const [path, query = ''] = raw.split('?')
    const [name, sub] = (path ?? '').split('/')
    const tab = name as TabKey
    return {
        tab: TAB_KEYS.includes(tab) ? tab : 'overview',
        sub,
        params: new URLSearchParams(query),
    }
}

export const RouteContext = createContext<
    Route & { go: (tab: TabKey, params?: Record<string, string>, sub?: string) => void }
>({
    ...readRoute(),
    go: () => {},
})
export const useRoute = () => useContext(RouteContext)

export interface Badges {
    inbox: number
}

interface ShellState {
    cfg: AdminConfig
    setCfg: (c: AdminConfig) => void
    serverInfo: HealthInfo | null
    deployment?: DeploymentKind
    subscription?: ReturnType<typeof useCloudSubscription>
    currentUser: AuthIdentity | null
    connected: boolean
    badges: Badges
    refreshBadges: () => void
    modules: ModuleState
    setModules: (m: ModuleState) => void
}

export const ShellContext = createContext<ShellState>({
    cfg: { serverUrl: '', token: '' },
    setCfg: () => {},
    serverInfo: null,
    currentUser: null,
    connected: false,
    badges: { inbox: 0 },
    refreshBadges: () => {},
    modules: loadModules(),
    setModules: () => {},
})
export const useShell = () => useContext(ShellContext)

// 收纳盒不设独立页签（昨日定案）：它是书签库内置视图，随 core 存在——
// 入口 = 书签页左树置顶「📥 收纳盒」节点（带待处理角标）+ 首页自动化动态；见 lib/modules.ts 注释。
// 资料库（D61）是独立页签：卡片流形态与书签树形列表差异大，用户拍板单独立面。
const NAV: Array<{ key: TabKey; label: string; icon: typeof House; module?: ModuleId }> = [
    { key: 'overview', label: '今天', icon: House },
    { key: 'bookmarks', label: '书签', icon: BookMarked },
    { key: 'materials', label: '资料', icon: LibraryBig },
    { key: 'nav', label: '导航站', icon: Globe, module: 'navsite' },
]

export function Shell({
    cfg,
    setCfg,
    children,
}: {
    cfg: AdminConfig
    setCfg: (c: AdminConfig) => void
    children: ReactNode
}) {
    const browserState = useBrowserConnection(cfg)
    const [route, setRoute] = useState<Route>(readRoute)
    const [serverInfo, setServerInfo] = useState<ShellState['serverInfo']>(null)
    const [currentUser, setCurrentUser] = useState<AuthIdentity | null>(null)
    const [healthChecked,setHealthChecked] = useState(false)
    const [connected, setConnected] = useState(false)
    const [badges, setBadges] = useState<Badges>({ inbox: 0 })
    const [modules, setModulesState] = useState<ModuleState>(loadModules)
    // 全局命令面板（Ctrl/⌘+K）：全局可达的搜索，不占版面
    const [paletteOpen, setPaletteOpen] = useState(false)
    const mock = isMock()
    const deployment = reportedDeployment(currentUser) ?? reportedDeployment(serverInfo)
    const subscription = useCloudSubscription(cfg, deriveAuthCapabilities(currentUser).viewSubscription ? currentUser?.userId : undefined)
    const plan = subscription?.view?.subscription
    const serviceLabel = deploymentLabel(deployment)

    const setModules = useCallback(
        (m: ModuleState) => {
            saveModules(m)
            setModulesState(m)
            // D127：开关随账号落库，服务端据此拒绝已关闭能力的入口；失败仍保留本地态，下一次加载再校正。
            void fetchers.savePrefs(cfg, { modules: m }).catch(() => {})
        },
        [cfg],
    )

    // D127：以账号级设置为准（localStorage 仅作离线缓存）；旧账号无 prefs 时保持默认。
    useEffect(() => {
        let active = true
        fetchers
            .prefs(cfg)
            .then(p => {
                if (!active || !p.modules) return
                // D158：账号级模块与本地默认合并——响应缺键（旧服务端/旧账号数据）不把新模块当关闭
                const merged = { ...loadModules(), ...p.modules }
                saveModules(merged)
                setModulesState(merged)
            })
            .catch(() => {})
        return () => {
            active = false
        }
    }, [cfg])

    useEffect(() => {
        const onHash = () => setRoute(readRoute())
        window.addEventListener('hashchange', onHash)
        return () => window.removeEventListener('hashchange', onHash)
    }, [])

    // Ctrl/⌘+K 呼出全局搜索（任何页可达）
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault()
                setPaletteOpen(v => !v)
            }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
    }, [])

    const go = useCallback((tab: TabKey, params?: Record<string, string>, sub?: string) => {
        const p = new URLSearchParams(params ?? {})
        const target = `#${tab}${sub ? `/${sub}` : ''}${p.size > 0 ? `?${p}` : ''}`
        if (location.hash === target) setRoute(readRoute())
        else location.hash = target
    }, [])

    // 角标计数（导航上的活数字：收纳盒待处理）
    const refreshBadges = useCallback(() => {
        fetchers
            .folderTree(cfg)
            .then((tree: FolderTreeNode[]) => {
                const inbox = tree.find(f => f.is_system_inbox === 1)
                setBadges({ inbox: inbox?.totalCount ?? 0 })
            })
            .catch(() => {})
    }, [cfg])

    useEffect(() => {
        // D214：先取同连接能力缓存，再实时刷新；切换服务/账号时缓存 key 变化不会沿用旧服务
        const cached = cachedCapabilitiesHealth(cfg.serverUrl)
        if (cached) {
            setHealthChecked(true)
            setServerInfo(cached)
            setConnected(Boolean(cached.ok))
        }
        let active = true
        probeHealth(cfg.serverUrl).then(info => {
            if (!active) return
            setHealthChecked(true)
            setServerInfo(info)
            setConnected(Boolean(info?.ok))
        })
        return () => { active = false }
    }, [cfg.serverUrl])
    useEffect(() => {
        let active = true
        // 先切到新连接对应的缓存（或空），避免切换账号瞬间沿用旧能力
        setCurrentUser(cachedCapabilitiesIdentity(cfg))
        auth.me(cfg)
            .then(me => {
                if (active) {
                    setCurrentUser(me)
                    rememberCapabilitiesIdentity(cfg, me)
                }
            })
            .catch(() => {
                if (active) setCurrentUser(null)
            })
        return () => {
            active = false
        }
    }, [cfg])
    useEffect(refreshBadges, [refreshBadges])
    // D81：管理台实时刷新——订阅服务端变更门铃（SSE），角标随浏览器/扩展动作秒级更新。
    // 页面级列表/树刷新由各页 useServerChanges 自行订阅（编辑中表单守卫在页面侧）。
    useEffect(() => {
        if (connected) startEventStream(cfg)
        return () => stopEventStream()
    }, [cfg, connected])
    useServerChanges(refreshBadges, connected)
    // D28：boot 同步通知方式进缓存（整理成功提示按档位过滤）
    useEffect(() => {
        void syncNotifyStyle(cfg)
    }, [cfg])

    // 角标机制保留（refreshBadges 广播钩子仍被各页调用）；当前无挂载点——
    // 收纳盒待处理数挂在书签库左树「📥 收纳盒」节点上（library 自己计算）
    const badgeOf = (_key: TabKey): number | null => null

    const navBtn = (key: TabKey, label: string, Icon: typeof House) => {
        const n = badgeOf(key)
        const active = route.tab === key
        return (
            <button
                key={key}
                onClick={() => go(key)}
                className={cn(
                    'flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors',
                    active
                        ? 'bg-primary font-medium text-primary-foreground'
                        : 'text-muted-foreground hover:bg-accent/60 hover:text-foreground',
                )}
            >
                <Icon className="size-3.5 shrink-0" />
                <span>{label}</span>
                {n !== null && (
                    <span className="rounded-full bg-destructive/10 px-1.5 text-center text-[10px] leading-4 font-bold text-destructive">
                        {n}
                    </span>
                )}
            </button>
        )
    }

    const visibleNav = NAV.filter(n => !n.module || modules[n.module])

    return (
        <RouteContext.Provider value={{ ...route, go }}>
            <ShellContext.Provider
                value={{ cfg, setCfg, serverInfo, deployment, subscription, currentUser, connected, badges, refreshBadges, modules, setModules }}
            >
                <div className="min-h-screen">
                    {/* 顶部轻导航：logo 在上，导航在下 */}
                    <header className="bg-background/85 sticky top-0 z-40 border-b border-border/60 backdrop-blur">
                        <div className="mx-auto w-full max-w-[920px] px-5 pt-3">
                            <div className="flex h-12 items-center justify-between">
                                <div className="flex shrink-0 items-center">
                                    <button className="flex shrink-0 items-center gap-2" onClick={() => go('overview')}>
                                        {/* 品牌图形标（assets/brand/，D37）：三卡片阶梯，mark-color 透明底 */}
                                        <img src="/brand/mark-color.svg" alt="" className="size-8 shrink-0" />
                                        <span className="text-[14px] font-bold tracking-tight">my-favorites</span>
                                    </button>
                                    {deployment && (
                                        <button type="button" onClick={() => go('settings', undefined, 'account')}
                                            aria-label={'当前服务：' + serviceLabel}
                                            title={cfg.serverUrl}
                                            className="text-muted-foreground ml-2 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-[11px] hover:text-foreground">
                                            {serviceLabel}{plan && <span className="hidden sm:inline"> · {plan.plan === 'pro' ? 'Pro' : 'Free'}</span>}
                                        </button>
                                    )}
                                    {mock && (
                                        <span className="text-muted-foreground ml-2 rounded-full bg-muted px-1.5 py-px text-[10px]">
                                            演示
                                        </span>
                                    )}
                                </div>
                                <div className="flex items-center gap-2">
                                    {!connected && healthChecked && <span className="text-xs text-red-600">服务离线</span>}
                                    {cfg.token && !mock && <BrowserBadge state={browserState}/>}
                                    {currentUser?.username && <button title="账号与安全" onClick={()=>go('settings',{},'account')} className="hidden max-w-32 truncate text-xs text-muted-foreground sm:block">{currentUser.username}</button>}
                                </div>
                            </div>
                            {/* V2 复审：页签独立横向滚动，「设置」常驻不被挤出——窄屏不再需要横滚整条导航找设置；
                                窄屏保留全局搜索图标 */}
                            <nav className="mt-3 flex items-center gap-1 pb-4">
                                <div className="scroll-slim -mx-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-1">
                                    {visibleNav.map(({ key, label, icon: Icon }) => navBtn(key, label, Icon))}
                                </div>
                                <button
                                    onClick={() => setPaletteOpen(true)}
                                    title="全局搜索（Ctrl/⌘+K）"
                                    className="text-muted-foreground hover:bg-accent/60 hover:text-foreground mr-1 flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors"
                                >
                                    <Search className="size-3.5" /> <span className="hidden sm:inline">搜索</span>
                                    <kbd className="text-muted-foreground/60 hidden sm:inline rounded border px-1 text-[10px]">⌘K</kbd>
                                </button>
                                {navBtn('capabilities', '能力', Sparkles)}
                                {navBtn('settings', '设置', Settings)}
                            </nav>
                        </div>
                    </header>

                    {deployment === 'cloud' && plan?.readOnly && (
                        <div className="bg-amber-50 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200">
                            <div className="mx-auto flex w-full max-w-[920px] flex-wrap items-center gap-x-3 gap-y-1 px-5 py-2 text-xs">
                                <span>托管到期，当前为只读。可继续查看和导出数据。</span>
                                <a className="font-medium underline underline-offset-2" href="#settings/data">前往导出</a>
                            </div>
                        </div>
                    )}

                    {/* D149：演示模式显性横幅 + 一键退出——?mock 一次进入永久粘住的坑的反制：
                        数据是假的一句话说清，退出不用记 ?nomock 咒语 */}
                    {mock && (
                        <div className="bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                            <div className="mx-auto flex w-full max-w-[920px] items-center gap-3 px-5 py-1.5 text-xs">
                                <span className="min-w-0 flex-1">
                                    <MonitorPlay aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 演示模式：页面数据为浏览器内存中的虚构样例，与服务端真实库无关。
                                </span>
                                <button
                                    onClick={() => {
                                        localStorage.removeItem(MOCK_KEY)
                                        const u = new URL(location.href)
                                        u.searchParams.delete('mock')
                                        u.searchParams.set('nomock', '1')
                                        location.replace(u.toString())
                                    }}
                                    className="hover:bg-amber-100 dark:hover:bg-amber-900 shrink-0 rounded-md px-2 py-0.5 font-medium transition-colors"
                                >
                                    退出演示
                                </button>
                            </div>
                        </div>
                    )}

                    {/* 居中窄栏，自然滚动 */}
                    <main className="pb-4">{children}</main>
                </div>
                <Toaster />
                <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} cfg={cfg} go={go} />
            </ShellContext.Provider>
        </RouteContext.Provider>
    )
}
