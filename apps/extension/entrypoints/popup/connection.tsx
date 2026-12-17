import { useEffect, useState } from 'react'
import { browser } from 'wxt/browser'
import { getConfig, trackEvent, type ExtensionConfig } from '../../src/lib/api'
import { disconnectService, probeService, selectService } from '../../src/lib/service-connection'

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
                    const service = await probeService(address)
                    setNote('服务可用 · ' + service.url)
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
                await selectService(cfg, address)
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
            {!linked && (
                <p className="muted text-[13px] leading-relaxed">
                    前往管理台登录或注册后，插件会自动连接。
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
                    }}
                >
                    {linked ? '切换服务' : '自建服务地址'}
                    <span aria-hidden="true">{editing ? '▴' : '▾'}</span>
                </button>
                {editing ? (
                    <div className="mt-2">
                        {known.length > 0 && (
                            <select
                                className="field"
                                aria-label="已保存的服务"
                                disabled={busy}
                                value={known.some(s => s.url === address) ? address : ''}
                                onChange={e => {
                                    reset()
                                    setAddress(e.target.value)
                                }}
                            >
                                <option value="">使用新地址</option>
                                {known.map(s => (
                                    <option key={s.url} value={s.url}>
                                        {s.label} · {s.url}
                                    </option>
                                ))}
                            </select>
                        )}
                        <input
                            type="url"
                            className="field"
                            aria-label="服务地址"
                            placeholder="http://192.168.1.10:3000"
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
                    <p className="muted mt-1 break-all text-xs">{address || '请填写自建服务地址'}</p>
                )}
                <div className="mt-2 flex justify-between text-xs">
                    <button className="accent py-1" disabled={busy || !address.trim()} onClick={() => void run('test')}>
                        测试连接
                    </button>
                    {editing && known.some(s => s.url === address) && (
                        <button className="muted" disabled={busy} onClick={() => setConfirm('remove')}>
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
                    <div className="flex justify-between">
                        <button onClick={reset}>取消</button>
                        <button className="text-red-600" onClick={() => void run(confirm)}>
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
                        <span>my-favorites · v{browser.runtime.getManifest().version}</span>
                        {linked && (
                            <button disabled={busy} onClick={() => setConfirm('disconnect')}>
                                断开连接
                            </button>
                        )}
                    </div>
                </>
            )}
        </main>
    )
}
