import { DEPLOYMENT_KINDS, deploymentLabel, type DeploymentKind } from '@mf/shared'
import { useEffect, useRef, useState } from 'react'
import { browser } from 'wxt/browser'
import { getConfig, trackEvent, type ExtensionConfig } from '../../src/lib/api'
import { continueOnboarding, isOnboardingComplete } from '../../src/lib/onboarding'
import { DEFAULT_SELFHOSTED_ORIGIN, discoverLocalSelfhosted, disconnectService, officialCloudOrigin, probeService, selectService } from '../../src/lib/service-connection'

export function OnboardingHint() {
    const [pending, setPending] = useState(false)
    useEffect(() => {
        const refresh = () => void isOnboardingComplete().then(done => setPending(!done)).catch(() => setPending(true))
        refresh()
        const onChange = (changes: Record<string, unknown>) => {
            if (changes.onboardingComplete || changes.token) refresh()
        }
        browser.storage.onChanged.addListener(onChange)
        return () => browser.storage.onChanged.removeListener(onChange)
    }, [])
    if (!pending) return null
    return (
        <div className="rounded-xl bg-[var(--tint)] p-3">
            <p className="text-[13px] font-medium leading-6">请完成初始化</p>
            <p className="muted mt-1 text-xs leading-5">连接服务并走完安装引导后，就可以开始收藏和整理。</p>
            <button
                className="accent mt-2 text-xs font-medium"
                onClick={() => {
                    void browser.runtime.sendMessage({ type: 'open-welcome' }).catch(() => continueOnboarding())
                }}
            >
                继续完成初始化
            </button>
        </div>
    )
}

export function Pending() {
    const [pending, setPending] = useState('')
    useEffect(() => {
        async function check() {
            const result = await browser.runtime.sendMessage({ type: 'inbox-status' })
            setPending(
                result?.pending
                    ? result.pending +
                          ' 条待同步 · ' +
                          (/401|unauthorized/.test(result.lastError ?? '')
                              ? '未登录，请重新连接'
                              : '恢复连接后自动重试')
                    : '',
            )
        }
        const update = () => void check().catch(() => setPending('暂时无法检查待同步书签'))
        const onChange = (changes: Record<string, unknown>) => {
            if (changes.mfPendingOps || changes.mfInboxLastError) update()
        }
        update()
        browser.storage.onChanged.addListener(onChange)
        return () => browser.storage.onChanged.removeListener(onChange)
    }, [])
    return pending ? (
        <p id="inbox-pending" className="mb-2 text-xs text-amber-700 dark:text-amber-400">
            {pending}
        </p>
    ) : null
}

export function Connection({
    initial,
    back,
    expired,
    pairing,
}: {
    initial: ExtensionConfig
    back?: () => void
    expired?: boolean
    pairing?: boolean
}) {
    const [cfg, setCfg] = useState(initial)
    const savedAddress =
        cfg.activeServer || cfg.servers?.find(s => s.url === cfg.serverUrl)?.url || (cfg.token ? cfg.serverUrl : '')
    const [address, setAddress] = useState(savedAddress)
    const [editing, setEditing] = useState(!address)
    const [busy, setBusy] = useState(false)
    const [note, setNote] = useState('')
    const [error, setError] = useState('')
    const [confirm, setConfirm] = useState<'disconnect' | 'remove'>()
    const known = cfg.servers ?? []
    const linked = !!cfg.token
    const [expected, setExpected] = useState<DeploymentKind>()
    const expectedRef = useRef(expected)
    expectedRef.current = expected
    const [foundLocal, setFoundLocal] = useState('')
    const activeKind = cfg.deployment ?? known.find(s => s.url === savedAddress)?.deployment
    const cloudOrigin = officialCloudOrigin()
    const knownOf = (kind: DeploymentKind) =>
        known.find(s => (s.deployment ?? (s.mode === 'self' ? 'selfhosted' : s.mode)) === kind)?.url ?? ''
    const groups = [
        ...DEPLOYMENT_KINDS.map(kind => ({
            label: deploymentLabel(kind),
            items: known.filter(s => (s.deployment ?? (s.mode === 'self' ? 'selfhosted' : s.mode)) === kind),
        })),
        { label: '旧版连接', items: known.filter(s => !s.deployment && !s.mode) },
    ]
    const fillSelfhosted = (detected = foundLocal) => knownOf('selfhosted') || detected || DEFAULT_SELFHOSTED_ORIGIN
    const fillCloud = () => cloudOrigin || knownOf('cloud')
    const choose = (kind: DeploymentKind) => {
        reset()
        setExpected(kind)
        setAddress(kind === 'cloud' ? fillCloud() : fillSelfhosted())
        if (kind === 'selfhosted') {
            void discoverLocalSelfhosted().then(url => {
                if (!url || expectedRef.current !== 'selfhosted') return
                setFoundLocal(url)
                setAddress(current => (!current || current === DEFAULT_SELFHOSTED_ORIGIN ? url : current))
            })
        }
    }
    useEffect(() => {
        if (savedAddress) return
        let cancelled = false
        void discoverLocalSelfhosted().then(url => {
            if (cancelled || !url || expectedRef.current === 'cloud') return
            setFoundLocal(url)
            setExpected(current => current ?? 'selfhosted')
            setAddress(current => current || url)
        })
        return () => {
            cancelled = true
        }
    }, [savedAddress])
    function reset() {
        setConfirm(undefined)
        setError('')
        setNote('')
    }
    async function run(action: 'test' | 'open' | 'disconnect' | 'remove') {
        if (busy) return
        setBusy(true)
        reset()
        try {
            if (action === 'test') {
                const startedAt = Date.now()
                try {
                    const service = await probeService(address, expected)
                    setNote(`服务可用 · ${deploymentLabel(service.deployment)} · ${service.url}`)
                    void trackEvent('connection_result', { ok: true, method: 'popup' }, 'popup')
                    void trackEvent(
                        'operation_finished',
                        { kind: 'connect', ok: true, durationMs: Math.min(600_000, Date.now() - startedAt) },
                        'popup',
                    )
                } catch (probeErr) {
                    void trackEvent(
                        'connection_result',
                        { ok: false, method: 'popup', reason: 'network' },
                        'popup',
                    )
                    void trackEvent(
                        'operation_finished',
                        {
                            kind: 'connect',
                            ok: false,
                            durationMs: Math.min(600_000, Date.now() - startedAt),
                            errorCode: 'network',
                        },
                        'popup',
                    )
                    throw probeErr
                }
            } else if (action === 'open') {
                await selectService(cfg, address, expected)
                await browser.runtime.sendMessage({ type: 'sync-ensure-default' }).catch(() => undefined)
                const result = await browser.runtime.sendMessage({ type: 'open-admin' })
                if (!result?.ok) throw new Error('管理台打开失败，请重新打开插件。')
                window.close()
            } else {
                const removed = action === 'remove'
                const revoked = await disconnectService(cfg, removed ? address : undefined)
                const next = await getConfig()
                setCfg(next)
                setAddress(next.activeServer ?? '')
                setEditing(!next.activeServer)
                setExpected(undefined)
                if (!revoked)
                    setError('已清除本机对应凭据，服务端未确认撤销。恢复网络后请在管理台「账号与安全」撤销插件会话。')
                else setNote(removed ? '已移除服务地址' : '已断开，管理台仍可使用。')
            }
        } catch (e) {
            setError(e instanceof Error ? e.message : '操作未完成，请重试。')
        } finally {
            setBusy(false)
        }
    }
    return (
        <main className="popup connection" aria-busy={busy}>
            <header className="flex items-center gap-2">
                <img src="/brand/mark-color.svg" alt="" className="size-7" />
                <h1 className="flex-1 truncate text-[15px] font-semibold">
                    {linked ? cfg.accountName || '当前账号' : '连接你的书签库'}
                </h1>
                {back && (linked || pairing) && (
                    <button className="accent text-xs" disabled={busy} onClick={back}>
                        {pairing ? '返回授权' : '返回'}
                    </button>
                )}
            </header>
            <OnboardingHint />
            {!linked && (
                <p className="muted text-[13px] leading-relaxed">
                    先选官方云或自部署。选好后会自动填入常用地址，一般不用自己填写。登录完成后，插件会自动连接。
                </p>
            )}
            {linked && expired && (
                <p className="text-xs text-amber-700 dark:text-amber-400">
                    授权已失效。请断开连接，再前往管理台重新授权。
                </p>
            )}
            <Pending />
            <section className="rounded-xl bg-[var(--surface)] p-3">
                <button
                    className="flex w-full items-center justify-between font-medium"
                    disabled={busy}
                    aria-expanded={editing}
                    onClick={() => {
                        reset()
                        setEditing(!editing)
                        setAddress(savedAddress)
                        setExpected(undefined)
                    }}
                >
                    {linked ? '切换服务' : '服务连接'}
                    <span aria-hidden="true">{editing ? '▴' : '▾'}</span>
                </button>
                {editing ? (
                    <div className="mt-2">
                        <div className="mb-2 flex flex-wrap gap-2 text-xs">
                            {(['cloud', 'selfhosted'] as const).map(kind => (
                                <button type="button" key={kind} aria-pressed={expected === kind} disabled={busy}
                                    className={`rounded-md px-2 py-1.5 ${expected === kind ? 'accent bg-[var(--tint)] font-semibold' : 'muted hover:bg-[var(--hover)]'}`}
                                    onClick={() => choose(kind)}>连接{deploymentLabel(kind)}</button>
                            ))}
                        </div>
                        {expected && (
                            <p className="muted mb-2 text-xs">
                                {expected === 'selfhosted'
                                    ? foundLocal
                                        ? `已找到本机书签服务 ${foundLocal}。如果服务装在 NAS 或其他电脑，再改成那台设备的地址。`
                                        : `已填入本机默认地址 ${DEFAULT_SELFHOSTED_ORIGIN}。如果服务装在 NAS 或其他电脑，再改成那台设备的地址。`
                                    : fillCloud()
                                      ? '已填入官方云地址。确认后即可前往管理台登录。'
                                      : '这份扩展还没有官方云地址。本机或自己的服务器请改选「连接自部署」。如果有人发给你预览地址，再填到下面。'}
                            </p>
                        )}
                        {known.length > 0 && (
                            <select
                                className="field"
                                aria-label="已保存的服务"
                                disabled={busy}
                                value={known.some(s => s.url === address) ? address : ''}
                                onChange={e => {
                                    reset()
                                    setAddress(e.target.value)
                                    setExpected(undefined)
                                }}
                            >
                                <option value="">使用新地址</option>
                                {groups.filter(group => group.items.length).map(group => (
                                    <optgroup key={group.label} label={group.label}>
                                        {group.items.map(s => (
                                            <option key={s.url} value={s.url}>{s.label} · {s.url}</option>
                                        ))}
                                    </optgroup>
                                ))}
                            </select>
                        )}
                        <input
                            type="url"
                            className="field"
                            aria-label="服务地址"
                            placeholder={expected === 'cloud' ? 'https:// 开头的官方云地址' : DEFAULT_SELFHOSTED_ORIGIN}
                            autoComplete="off"
                            spellCheck={false}
                            disabled={busy}
                            value={address}
                            onChange={e => {
                                reset()
                                setAddress(e.target.value)
                            }}
                        />
                        {linked && address !== cfg.serverUrl && (
                            <p className="muted mt-2 text-xs">切换服务会关闭本机同步。</p>
                        )}
                    </div>
                ) : (
                    <p className="muted mt-1 break-all text-xs">{address ? `${deploymentLabel(activeKind)} · ${address}` : '请先选择官方云或自部署'}</p>
                )}
                <div className="mt-2 flex items-center justify-between gap-2">
                    <button
                        type="button"
                        className="accent py-1 text-xs"
                        disabled={busy || !address.trim()}
                        onClick={() => void run('test')}
                    >
                        测试连接
                    </button>
                    {editing && known.some(s => s.url === address) && (
                        <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('remove')}>
                            移除地址
                        </button>
                    )}
                </div>
            </section>
            {error && (
                <p role="alert" className="break-words text-xs text-red-600">
                    {error}
                </p>
            )}
            {note && (
                <p role="status" className="break-all text-xs">
                    {note}
                </p>
            )}
            {confirm ? (
                <div>
                    <p className="mb-3 text-xs leading-relaxed">
                        {confirm === 'remove' ? '移除此地址及保存的连接？' : '断开当前浏览器？'}
                        {(confirm === 'disconnect' || address === cfg.serverUrl) && '本机同步将关闭，书签会保留。'}
                    </p>
                    <div className="flex gap-2">
                        <button type="button" className="btn flex-1" disabled={busy} onClick={reset}>
                            取消
                        </button>
                        <button
                            type="button"
                            className="btn btn-danger flex-1"
                            disabled={busy}
                            onClick={() => void run(confirm)}
                        >
                            {confirm === 'remove' ? '确认移除' : '确认断开'}
                        </button>
                    </div>
                </div>
            ) : (
                <>
                    {(!linked || editing) && (
                        <button className="primary" disabled={busy || !address.trim()} onClick={() => void run('open')}>
                            {busy ? '处理中…' : editing ? '保存并前往管理台' : '前往管理台登录'}
                        </button>
                    )}
                    {busy && linked && !editing && <p role="status">处理中…</p>}
                    <div className="muted flex items-center justify-between text-xs">
                        <span>藏舟 · v{browser.runtime.getManifest().version}</span>
                        {linked && (
                            <button type="button" className="btn" disabled={busy} onClick={() => setConfirm('disconnect')}>
                                断开连接
                            </button>
                        )}
                    </div>
                </>
            )}
        </main>
    )
}
