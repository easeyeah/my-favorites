/**
 * D214 统一登录：账号属于当前服务，部署能力决定注册和首启入口。
 * 留空用户名仍可使用旧单管理员密码登录；旧服务兼容 registrationOpen。
 */
import { useEffect, useRef, useState } from 'react'
import { MonitorPlay, AlertCircle, KeyRound, ShieldCheck, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ApiError, auth, probeHealth, storeToken, type AdminConfig } from '@/lib/api'
import { clearAnalyticsClientState, invalidateAnalyticsConsent } from '@/lib/analytics'
import { LOGOUT_NOTICE, resumeBrowser } from '@/lib/browser-link'
import { isMock, MOCK_KEY } from '@/lib/mock'
import { clearCapabilityCache, derivePreLoginCapabilities } from '@/lib/capabilities'

export function LoginPage({
    cfg,
    onSaveConfig,
    onAuthed,
}: {
    cfg: AdminConfig
    onSaveConfig: (c: AdminConfig) => void
    onAuthed: () => void
}) {
    const mock = isMock()
    const [logoutNotice] = useState(() => sessionStorage.getItem(LOGOUT_NOTICE))
    useEffect(() => { sessionStorage.removeItem(LOGOUT_NOTICE) }, [])
    const [serverUrl, setServerUrl] = useState(cfg.serverUrl || window.location.origin)
    const [username, setUsername] = useState('')
    const [password, setPassword] = useState('')
    const [remember, setRemember] = useState(true)
    const [err, setErr] = useState('')
    const [busy, setBusy] = useState(false)
    const [registerMode, setRegisterMode] = useState(false)
    const [confirm, setConfirm] = useState('')
    const [registerAvailable, setRegisterAvailable] = useState(false)
    const probeId = useRef(0)
    const [deployment, setDeployment] = useState<'selfhosted' | 'cloud'>('selfhosted')
    const [legacyService, setLegacyService] = useState(true)
    // D134/D214：自建首启初始化需引导凭据；官方云无首启提权面
    const [setupRequired, setSetupRequired] = useState(false)
    const [registerToken, setRegisterToken] = useState('')
    const [setupOpen, setSetupOpen] = useState(false)
    const [setupPassword, setSetupPassword] = useState('')
    const [setupToken, setSetupToken] = useState('')
    const [setupErr, setSetupErr] = useState('')

    const refreshRegistrationPolicy = async (target: string) => {
        if (mock) return
        const id = ++probeId.current
        const info = await probeHealth(target)
        if (probeId.current !== id) return
        if (info?.ok) {
            const view = derivePreLoginCapabilities(info)
            setDeployment(view.deployment)
            setLegacyService(view.legacy)
            setRegisterAvailable(view.register)
            setSetupRequired(view.setup)
        }
    }
    const isCloud = deployment === 'cloud'
    const showAddress = !isCloud || serverUrl.replace(/\/$/, '') !== window.location.origin

    useEffect(() => {
        void refreshRegistrationPolicy(cfg.serverUrl)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    useEffect(() => {
        if (!registerAvailable) setRegisterMode(false)
    }, [registerAvailable])

    const authed = async (token: string, next: AdminConfig, rememberToken: boolean) => {
        // D213：身份/实例变更时清理旧账号分析待发队列与授权缓存
        clearAnalyticsClientState()
        invalidateAnalyticsConsent()
        // D214：切换实例/账号清空旧能力缓存
        clearCapabilityCache()
        storeToken(token, rememberToken, next.serverUrl)
        // 令牌必须同步进 App 的 cfg state；只写存储会让后续 probe 仍持旧 token。
        await resumeBrowser({ ...next, token })
        onSaveConfig({ ...next, token })
        onAuthed()
    }

    const submit = async () => {
        if (!password || busy) return
        if (registerMode && password !== confirm) {
            setErr('两次输入的密码不一致')
            return
        }
        setBusy(true)
        setErr('')
        const next = { ...cfg, serverUrl: serverUrl.replace(/\/$/, '') }
        onSaveConfig(next)
        try {
            if (registerMode) {
                const res = await auth.register(
                    next,
                    username,
                    password,
                    'web-admin',
                    legacyService && setupRequired ? registerToken : undefined,
                )
                await authed(res.token, next, remember)
                return
            }
            if (username) {
                const res = await auth.loginAccount(next, username, password, 'web-admin')
                await authed(res.token, next, remember)
                return
            }
            // 兼容旧版单管理员：无用户名 = owner 密码登录。
            const res = await auth.login(next, password, 'web-admin')
            await authed(res.token, next, remember)
        } catch (e) {
            const status = e instanceof ApiError ? e.status : 0
            const msg = e instanceof ApiError ? e.message : String(e)
            if (msg === 'auth_disabled') {
                if (!isCloud) setSetupOpen(true)
                setErr(
                    isCloud
                        ? '请使用用户名和密码登录'
                        : '服务端还没有设置管理员密码（首次启动）。完成一次初始化即可。',
                )
            } else if (msg === 'username_taken') {
                setErr('这个用户名已被注册，换一个试试')
            } else if (msg === 'invalid_username') {
                setErr('用户名需 3-32 位字母、数字、- 或 _')
            } else if (msg === 'password_too_short_min_8') {
                setErr('密码至少 8 位')
            } else if (msg === 'register_closed') {
                setRegisterAvailable(false)
                setErr(
                    isCloud
                        ? '该服务端已关闭注册，请稍后再试或联系官方支持'
                        : '自建实例为单用户，不开放注册；请使用首启时创建的账号登录',
                )
            } else if (msg === 'setup_token_required') {
                setSetupRequired(true)
                setErr('全新实例的第一个账号需要部署引导凭据（服务器 data/bootstrap-token.txt 或 MF_SETUP_TOKEN）')
            } else if (msg === 'user_limit_reached') {
                setErr('该实例用户数已达上限，请联系管理员')
            } else if (msg === 'account_disabled') {
                setErr(isCloud ? '该账号已被停用，请联系官方支持' : '该账号已被停用')
            } else if (status === 429) {
                setErr('尝试过于频繁，已被限速，请稍后再试')
            } else if (status === 401) {
                setErr(username || registerMode ? '用户名或密码不对，再想想？' : '密码不对，再想想？')
            } else {
                setErr(`登录失败：${msg}`)
            }
        } finally {
            setBusy(false)
        }
    }

    const submitSetup = async () => {
        if (!setupPassword || setupPassword.length < 8) {
            setSetupErr('管理员密码至少 8 位')
            return
        }
        try {
            setSetupErr('')
            const target = { ...cfg, serverUrl: serverUrl.replace(/\/$/, '') }
            await auth.setup(target, setupPassword, setupToken)
            const res = await auth.login(target, setupPassword, 'web-admin')
            await authed(res.token, target, true)
            setSetupOpen(false)
        } catch (e) {
            setSetupErr(e instanceof ApiError ? e.message : String(e))
        }
    }

    return (
        <div className="bg-muted/40 flex min-h-screen items-center justify-center p-6 text-foreground">
            <div className="w-full max-w-sm">
                <div className="bg-card rounded-2xl p-8 shadow-sm">
                    <div className="mb-7 text-center">
                        <img src="/brand/mark-color.svg" alt="my-favorites" className="mx-auto size-12" />
                        <div className="mt-3 text-[17px] font-bold tracking-tight">my-favorites</div>
                        <div className="text-muted-foreground mt-1 text-xs">收藏、整理和查找书签，支持 AI 辅助分类</div>
                    </div>

                    {logoutNotice && !mock && <p role="alert" className="mb-4 text-sm text-amber-700">{logoutNotice}</p>}
                    <form
                        onSubmit={event => {
                            event.preventDefault()
                            void submit()
                        }}
                    >
                        {showAddress && (
                            <>
                                <label htmlFor="login-server-url" className="text-muted-foreground mb-1 block text-xs">
                                    服务端地址
                                </label>
                                <Input
                                    id="login-server-url"
                                    type="url"
                                    className="mb-4 font-mono text-xs"
                                    value={serverUrl}
                                    onChange={event => {
                                        probeId.current++
                                        setServerUrl(event.target.value)
                                        setDeployment('selfhosted')
                                        setRegisterAvailable(false)
                                        setSetupRequired(false)
                                        setRegisterToken('')
                                    }}
                                    onBlur={() => void refreshRegistrationPolicy(serverUrl)}
                                    placeholder="http://nas-home.local:3000"
                                    autoComplete="url"
                                    required
                                />
                            </>
                        )}

                        <label htmlFor="login-username" className="text-muted-foreground mb-1 block text-xs">
                            {registerMode ? '用户名（3-32 位字母/数字/-/_）' : '用户名'}
                        </label>
                        <Input
                            id="login-username"
                            value={username}
                            onChange={event => setUsername(event.target.value)}
                            autoComplete="username"
                            autoCapitalize="none"
                            placeholder="alice"
                            required={registerMode}
                            aria-describedby={!registerMode ? 'login-username-hint' : undefined}
                        />
                        {!registerMode && (
                            <p id="login-username-hint" className="text-muted-foreground mb-3 mt-1 text-[11px]">
                                {isCloud
                                    ? '使用注册邮箱/用户名对应的账号登录'
                                    : '自建为单用户：使用首启账号登录；旧版本可留空用户名，仅输入密码。'}
                            </p>
                        )}

                        <label htmlFor="login-password" className="text-muted-foreground mb-1 mt-3 block text-xs">
                            {registerMode ? '设置密码（≥8 位）' : '密码'}
                        </label>
                        <Input
                            id="login-password"
                            type="password"
                            value={password}
                            onChange={event => setPassword(event.target.value)}
                            autoComplete={registerMode ? 'new-password' : 'current-password'}
                            minLength={registerMode ? 8 : undefined}
                            placeholder="••••••••••"
                            required
                        />
                        {registerMode && (
                            <>
                                <label
                                    htmlFor="login-confirm-password"
                                    className="text-muted-foreground mb-1 mt-3 block text-xs"
                                >
                                    确认密码
                                </label>
                                <Input
                                    id="login-confirm-password"
                                    type="password"
                                    value={confirm}
                                    onChange={event => setConfirm(event.target.value)}
                                    autoComplete="new-password"
                                    minLength={8}
                                    placeholder="••••••••••"
                                    required
                                />
                            </>
                        )}

                        {registerMode && legacyService && setupRequired && (
                            <>
                                <label
                                    htmlFor="login-register-token"
                                    className="text-muted-foreground mb-1 mt-3 block text-xs"
                                >
                                    部署引导凭据（旧版本服务端首个账号注册需要）
                                </label>
                                <Input
                                    id="login-register-token"
                                    type="password"
                                    value={registerToken}
                                    onChange={event => setRegisterToken(event.target.value)}
                                    autoComplete="off"
                                    placeholder="bootstrap-token.txt 内容或 MF_SETUP_TOKEN"
                                    required
                                />
                            </>
                        )}

                        {/* D149：演示模式显式开关——开关即切换并重新加载页面，
                            不再依赖 ?mock/?nomock 地址栏暗号（曾有用户被粘住的演示态困了一天） */}
                        <label
                            htmlFor="login-demo"
                            className="mt-3 flex cursor-pointer items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs"
                        >
                            <input
                                id="login-demo"
                                type="checkbox"
                                checked={mock}
                                onChange={event => {
                                    if (event.target.checked) localStorage.setItem(MOCK_KEY, '1')
                                    else localStorage.removeItem(MOCK_KEY)
                                    const u = new URL(location.href)
                                    u.searchParams.delete('mock')
                                    u.searchParams.delete('nomock')
                                    location.replace(u.toString())
                                }}
                                className="accent-[var(--primary)]"
                            />
                            <span className="text-muted-foreground">
                                <MonitorPlay aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 演示模式：浏览虚构样例数据，不连服务端、不动真实库
                            </span>
                        </label>

                        <label
                            htmlFor="login-remember"
                            className="text-muted-foreground mt-3 flex cursor-pointer items-center gap-2 text-xs"
                        >
                            <input
                                id="login-remember"
                                type="checkbox"
                                checked={remember}
                                onChange={event => setRemember(event.target.checked)}
                                className="accent-[var(--primary)]"
                            />
                            记住此设备（生成本机长期令牌）
                        </label>

                        <Button
                            className="mt-5 w-full rounded-lg"
                            type="submit"
                            disabled={busy || !password || (registerMode && !username)}
                        >
                            {busy ? <KeyRound className="animate-spin" /> : <ShieldCheck />}
                            {mock ? '进入演示模式' : registerMode ? '注册并登录' : '登录'}
                        </Button>
                        {!mock && <p className="text-center text-xs text-muted-foreground">{location.hash === '#settings/browser?pair=1' ? '登录后将连接当前浏览器，双向同步默认关闭。' : '登录后即可管理书签。要使用插件，可在首页连接浏览器，无需再次输入密码。'}</p>}
                    </form>

                    {registerAvailable ? (
                        <button
                            type="button"
                            className="text-muted-foreground mt-3 w-full text-center text-xs hover:underline"
                            onClick={() => {
                                setRegisterMode(value => !value)
                                setErr('')
                            }}
                        >
                            {registerMode ? '已有账号？返回登录' : '没有账号？注册一个'}
                        </button>
                    ) : (
                        <p className="text-muted-foreground mt-3 text-center text-xs">
                            {isCloud
                                ? '当前实例未开放注册，请稍后再试或联系官方支持。'
                                : '自建实例为单用户，不开放注册。'}
                        </p>
                    )}

                    {mock && (
                        <p className="text-muted-foreground mt-3 rounded-lg bg-muted px-3 py-2 text-center text-[11px]">
                            <MonitorPlay aria-hidden size={15} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 演示模式：任意密码即可进入，数据仅存于浏览器内存
                        </p>
                    )}

                    {err && (
                        <p role="alert" className="mt-3 flex items-start gap-1.5 text-sm text-red-500">
                            <AlertCircle className="mt-0.5 size-4 shrink-0" />
                            <span>{err}</span>
                        </p>
                    )}

                    {!mock && (
                        <p className="text-muted-foreground mt-4 flex items-center justify-center gap-1 text-center text-[11px]">
                            <UserRound className="size-3" />{' '}
                            {isCloud
                                ? '官方云账号仅管理本账号与设备；书签数据可随时完整导出'
                                : '各服务的账号和书签相互独立，请使用当前服务的账号登录'}
                        </p>
                    )}
                </div>
            </div>

            <Dialog open={setupOpen} onOpenChange={setSetupOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>首次启动 · 创建本机账号</DialogTitle>
                        <DialogDescription>
                            该自建服务端尚未初始化。请使用部署引导凭据创建唯一本机账号；自建不支持多用户，完成后即可登录使用。
                        </DialogDescription>
                    </DialogHeader>
                    <form
                        id="initial-admin-setup"
                        onSubmit={event => {
                            event.preventDefault()
                            void submitSetup()
                        }}
                        className="space-y-3"
                    >
                        <div>
                            <label htmlFor="setup-password" className="text-muted-foreground mb-1 block text-xs">
                                管理员密码（≥8 位）
                            </label>
                            <Input
                                id="setup-password"
                                type="password"
                                autoComplete="new-password"
                                minLength={8}
                                value={setupPassword}
                                onChange={event => setSetupPassword(event.target.value)}
                                required
                            />
                        </div>
                        <div>
                            <label htmlFor="setup-token" className="text-muted-foreground mb-1 block text-xs">
                                引导凭据 Setup Token
                            </label>
                            <Input
                                id="setup-token"
                                className="font-mono text-xs"
                                value={setupToken}
                                onChange={event => setSetupToken(event.target.value)}
                                placeholder="本机开发模式可留空"
                                aria-describedby="setup-token-hint"
                            />
                            <p id="setup-token-hint" className="text-muted-foreground mt-1 text-[11px]">
                                生产部署由 MF_SETUP_TOKEN 或 dataDir 引导文件提供。
                            </p>
                        </div>
                        {setupErr && (
                            <p role="alert" className="text-sm text-red-500">
                                {setupErr}
                            </p>
                        )}
                    </form>
                    <DialogFooter>
                        <Button type="button" variant="outline" size="sm" onClick={() => setSetupOpen(false)}>
                            稍后再说
                        </Button>
                        <Button type="submit" form="initial-admin-setup" size="sm" disabled={setupPassword.length < 8}>
                            完成初始化并登录
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}
