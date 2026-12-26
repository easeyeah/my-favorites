/**
 * D214 统一登录：账号属于当前服务，部署能力决定注册和首启入口。
 * 留空用户名仍可使用旧单管理员密码登录；旧服务兼容 registrationOpen。
 */
import { PRODUCT_NAME, reportedDeployment } from '@mf/shared'
import { useEffect, useRef, useState } from 'react'
import { CircleAlert } from 'lucide-react'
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
import { ApiError, auth, probeHealth, storeToken, type AdminConfig, type HealthInfo } from '@/lib/api'
import { clearAnalyticsClientState, invalidateAnalyticsConsent } from '@/lib/analytics'
import { LOGOUT_NOTICE, PAIR_HASH, resumeBrowser } from '@/lib/browser-link'
import { clearCapabilityCache, derivePreLoginCapabilities } from '@/lib/capabilities'

function LoginFeedback({ message, notice }: { message: string; notice?: boolean }) {
    return (
        <p role="alert" className={'flex items-start gap-2 text-xs leading-relaxed ' + (
            notice ? 'text-amber-800 dark:text-amber-200' : 'text-red-700 dark:text-red-300'
        )}>
            <CircleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
            <span>{message}</span>
        </p>
    )
}

export function LoginPage({
    cfg,
    initialHealth,
    onSaveConfig,
    onAuthed,
}: {
    cfg: AdminConfig
    initialHealth: HealthInfo | null
    onSaveConfig: (c: AdminConfig) => void
    onAuthed: () => void
}) {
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
    const [health, setHealth] = useState(initialHealth)
    const [checking, setChecking] = useState(false)
    const [probeFailed, setProbeFailed] = useState(false)
    const probeId = useRef(0)
    const serverInput = useRef<HTMLInputElement>(null)
    const { register: registerAvailable, setup: setupRequired, legacy: legacyService } = derivePreLoginCapabilities(health)
    const deployment = reportedDeployment(health)
    const isCloud = deployment === 'cloud'
    const showAddress = !isCloud || serverUrl.trim().replace(/\/$/, '') !== window.location.origin
    const needsSetup = setupRequired && !isCloud && !legacyService
    const showLegacyHint = Boolean(health && legacyService && !registerMode && !isCloud)
    const pairing = location.hash === PAIR_HASH
    const title = !health ? '连接书签服务' : needsSetup ? '初始化自部署实例'
        : isCloud ? (registerMode ? '注册官方云账号' : '登录官方云')
        : registerMode ? '注册账号' : deployment === 'selfhosted' ? '登录自部署实例' : '登录书签服务'
    const [registerToken, setRegisterToken] = useState('')
    const [setupOpen, setSetupOpen] = useState(false)
    const [setupPassword, setSetupPassword] = useState('')
    const [setupToken, setSetupToken] = useState('')
    const [setupErr, setSetupErr] = useState('')

    const refreshRegistrationPolicy = async (target: string) => {
        const id = ++probeId.current
        setChecking(true)
        setProbeFailed(false)
        const info = await probeHealth(target.trim())
        if (probeId.current !== id) return
        setHealth(info)
        setChecking(false)
        setProbeFailed(!info)
        if (!derivePreLoginCapabilities(info).register) setRegisterMode(false)
    }

    useEffect(() => {
        if (!initialHealth) void refreshRegistrationPolicy(cfg.serverUrl || window.location.origin)
        return () => { probeId.current++ }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const changeAddress = (target: string) => {
        probeId.current++
        setServerUrl(target)
        setHealth(null)
        setChecking(false)
        setProbeFailed(false)
        setRegisterMode(false)
        setUsername('')
        setPassword('')
        setConfirm('')
        setRegisterToken('')
        setSetupOpen(false)
        setSetupPassword('')
        setSetupToken('')
        setSetupErr('')
        setErr('')
    }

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
        if (!password || busy || !health || (isCloud && !username.trim())) return
        if (registerMode && password !== confirm) {
            setErr('两次输入的密码不一致')
            return
        }
        setBusy(true)
        setErr('')
        const next = { serverUrl: serverUrl.trim().replace(/\/$/, ''), token: '' }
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
                if (!isCloud && (setupRequired || legacyService)) setSetupOpen(true)
                else setErr('无法登录。请确认当前服务和账号。')
            } else if (msg === 'username_taken') {
                setErr('用户名已被使用，请换一个。')
            } else if (msg === 'invalid_username') {
                setErr('用户名需 3-32 位字母、数字、- 或 _')
            } else if (msg === 'password_too_short_min_8') {
                setErr('密码至少 8 位')
            } else if (msg === 'register_closed') {
                setRegisterMode(false)
                void refreshRegistrationPolicy(serverUrl)
                setErr('注册暂未开放。已有账号可直接登录。')
            } else if (msg === 'setup_token_required') {
                setErr('请填写部署引导凭据后再注册。')
            } else if (msg === 'user_limit_reached') {
                setErr('该实例用户数已达上限，请联系管理员')
            } else if (msg === 'account_disabled') {
                setErr(isCloud ? '该账号已被停用，请联系官方支持' : '该账号已被停用')
            } else if (status === 429) {
                setErr('尝试次数过多，请稍后再试。')
            } else if (status === 401) {
                setErr(username || registerMode ? '用户名或密码不正确。' : '密码不正确。')
            } else {
                setErr(registerMode ? '暂时无法注册，请稍后重试。' : '暂时无法登录，请稍后重试。')
            }
        } finally {
            setBusy(false)
        }
    }

    const submitSetup = async () => {
        if (busy || !health || isCloud) return
        if (!setupPassword || setupPassword.length < 8) {
            setSetupErr('管理员密码至少 8 位')
            return
        }
        setBusy(true)
        try {
            setSetupErr('')
            const target = { serverUrl: serverUrl.trim().replace(/\/$/, ''), token: '' }
            await auth.setup(target, setupPassword, setupToken)
            const res = await auth.login(target, setupPassword, 'web-admin')
            await authed(res.token, target, true)
            setSetupOpen(false)
        } catch (e) {
            const reason = e instanceof ApiError ? e.message : String(e)
            setSetupErr(reason === 'setup_token_invalid' || reason === 'setup_token_required'
                ? '请核对部署引导凭据。'
                : reason === 'password_too_short_min_8' ? '密码至少 8 位。' : '暂时无法初始化，请检查服务后重试。')
        } finally {
            setBusy(false)
        }
    }

    return (
        <main className="bg-muted/40 flex min-h-screen items-center justify-center px-4 py-8 text-foreground">
            <div className="bg-card w-full max-w-sm rounded-2xl p-6 shadow-sm sm:p-8">
                <header className="mb-6 text-center">
                    <img src="/brand/mark-color.svg" alt="" className="mx-auto size-10" />
                    <p className="mt-3 text-sm font-semibold tracking-tight">{PRODUCT_NAME}</p>
                    <h1 className="mt-1 text-xl font-semibold tracking-tight">{title}</h1>
                    {pairing && health && !registerMode && !needsSetup && (
                        <p className="text-muted-foreground mt-2 text-xs">登录后连接当前浏览器，并默认同步收藏夹。</p>
                    )}
                </header>

                {showAddress && (
                    <div className="mb-4">
                        <label htmlFor="login-server-url" className="mb-1.5 block text-xs font-medium">服务端地址</label>
                        <Input
                            id="login-server-url"
                            ref={serverInput}
                            type="url"
                            className="font-mono text-xs"
                            value={serverUrl}
                            disabled={busy}
                            onChange={event => changeAddress(event.target.value)}
                            onBlur={event => {
                                if (!health && !checking && event.currentTarget.value.trim() && event.currentTarget.validity.valid)
                                    void refreshRegistrationPolicy(event.currentTarget.value)
                            }}
                            placeholder="http://nas-home.local:3000"
                            autoComplete="url"
                            required
                            aria-describedby={!health ? 'login-server-status' : undefined}
                            aria-invalid={probeFailed || undefined}
                        />
                        {!health && (
                            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                                <p id="login-server-status" role={probeFailed ? 'alert' : 'status'}
                                    className={probeFailed ? 'text-xs text-red-700 dark:text-red-300' : 'text-muted-foreground text-xs'}>
                                    {checking ? '正在检查…' : probeFailed ? '连接失败，请核对地址。' : '检查地址后继续。'}
                                </p>
                                <Button type="button" size="sm" variant="outline" disabled={checking || !serverUrl.trim()}
                                    onClick={() => {
                                        if (serverInput.current?.reportValidity()) void refreshRegistrationPolicy(serverUrl)
                                    }}>
                                    检查连接
                                </Button>
                            </div>
                        )}
                    </div>
                )}

                {health && (needsSetup ? (
                    <div className="space-y-3">
                        <p className="text-muted-foreground text-sm">首次使用，请先设置管理员密码。</p>
                        <Button type="button" className="w-full" size="lg" disabled={busy} onClick={() => setSetupOpen(true)}>
                            初始化自部署实例
                        </Button>
                    </div>
                ) : (
                    <form
                        onSubmit={event => {
                            event.preventDefault()
                            void submit()
                        }}
                        className="space-y-4"
                    >
                        <div>
                            <label htmlFor="login-username" className="mb-1.5 block text-xs font-medium">用户名</label>
                            <Input
                                id="login-username"
                                value={username}
                                onChange={event => { setUsername(event.target.value); setErr('') }}
                                autoComplete="username"
                                autoCapitalize="none"
                                placeholder={deployment === 'selfhosted' && !registerMode ? 'admin' : undefined}
                                required={registerMode || isCloud}
                                aria-describedby={registerMode || showLegacyHint ? 'login-username-hint' : undefined}
                            />
                            {(registerMode || showLegacyHint) && (
                                <p id="login-username-hint" className="text-muted-foreground mt-1.5 text-xs">
                                    {registerMode ? '3–32 位字母、数字、短横线或下划线。' : '旧版管理员可留空。'}
                                </p>
                            )}
                        </div>
                        <div>
                            <label htmlFor="login-password" className="mb-1.5 block text-xs font-medium">密码</label>
                            <Input
                                id="login-password"
                                type="password"
                                value={password}
                                onChange={event => { setPassword(event.target.value); setErr('') }}
                                autoComplete={registerMode ? 'new-password' : 'current-password'}
                                minLength={registerMode ? 8 : undefined}
                                placeholder={registerMode ? '至少 8 位' : undefined}
                                required
                            />
                        </div>
                        {registerMode && (
                            <div>
                                <label htmlFor="login-confirm-password" className="mb-1.5 block text-xs font-medium">确认密码</label>
                                <Input
                                    id="login-confirm-password"
                                    type="password"
                                    value={confirm}
                                    onChange={event => { setConfirm(event.target.value); setErr('') }}
                                    autoComplete="new-password"
                                    minLength={8}
                                    required
                                />
                            </div>
                        )}
                        {registerMode && legacyService && setupRequired && (
                            <div>
                                <label htmlFor="login-register-token" className="mb-1.5 block text-xs font-medium">部署引导凭据</label>
                                <Input
                                    id="login-register-token"
                                    type="password"
                                    value={registerToken}
                                    onChange={event => { setRegisterToken(event.target.value); setErr('') }}
                                    autoComplete="off"
                                    placeholder="Setup Token"
                                    required
                                />
                            </div>
                        )}
                        <label htmlFor="login-remember" className="text-muted-foreground flex w-fit cursor-pointer items-center gap-2 text-xs">
                            <input
                                id="login-remember"
                                type="checkbox"
                                checked={remember}
                                onChange={event => setRemember(event.target.checked)}
                                className="accent-primary"
                            />
                            记住此设备
                        </label>
                        {(err || logoutNotice) && <LoginFeedback message={err || logoutNotice || ''} notice={!err} />}
                        <Button
                            className="w-full"
                            size="lg"
                            type="submit"
                            disabled={busy || !password || ((registerMode || isCloud) && !username.trim())}
                        >
                            {busy ? (registerMode ? '正在注册…' : '正在登录…') : registerMode ? '注册并登录' : '登录'}
                        </Button>
                    </form>
                ))}
                {(!health || needsSetup) && logoutNotice && (
                    <div className="mt-4"><LoginFeedback message={logoutNotice} notice /></div>
                )}
                <footer className="mt-5 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
                    {health && registerAvailable && !needsSetup && (
                        <Button type="button" variant="link" size="sm" className="px-1 text-xs"
                            disabled={busy}
                            onClick={() => {
                                setRegisterMode(value => !value)
                                setPassword('')
                                setConfirm('')
                                setRegisterToken('')
                                setErr('')
                            }}>
                            {registerMode ? '返回登录' : '注册账号'}
                        </Button>
                    )}
                    <Button asChild variant="ghost" size="sm" className="px-2 text-xs text-muted-foreground">
                        <a href="?mock">体验演示</a>
                    </Button>
                </footer>
            </div>

            <Dialog open={setupOpen} onOpenChange={setSetupOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>初始化自部署实例</DialogTitle>
                        <DialogDescription>
                            使用服务器的部署引导凭据，为此实例的 admin 账号设置密码。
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
                                管理员密码
                            </label>
                            <Input
                                id="setup-password"
                                type="password"
                                autoComplete="new-password"
                                minLength={8}
                                value={setupPassword}
                                placeholder="至少 8 位"
                                onChange={event => { setSetupPassword(event.target.value); setSetupErr('') }}
                                required
                            />
                        </div>
                        <div>
                            <label htmlFor="setup-token" className="text-muted-foreground mb-1 block text-xs">
                                部署引导凭据
                            </label>
                            <Input
                                id="setup-token"
                                type="password"
                                className="font-mono text-xs"
                                value={setupToken}
                                onChange={event => { setSetupToken(event.target.value); setSetupErr('') }}
                                placeholder="Setup Token"
                                autoComplete="off"
                                aria-describedby="setup-token-hint"
                            />
                            <p id="setup-token-hint" className="text-muted-foreground mt-1 text-[11px]">
                                从服务器的 MF_SETUP_TOKEN 或 bootstrap-token.txt 获取。
                            </p>
                        </div>
                        {setupErr && <LoginFeedback message={setupErr} />}
                    </form>
                    <DialogFooter>
                        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setSetupOpen(false)}>
                            取消
                        </Button>
                        <Button type="submit" form="initial-admin-setup" size="sm" disabled={busy || setupPassword.length < 8}>
                            {busy ? '正在初始化…' : '完成初始化并登录'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </main>
    )
}
