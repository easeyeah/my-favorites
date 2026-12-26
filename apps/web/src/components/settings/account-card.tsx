import { LOGOUT_NOTICE, logoutBrowser } from '@/lib/browser-link'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { KeyRound, Loader2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { EmptyHint, toast } from '@/components/shared'
import { SettingsDisclosure } from '@/components/settings/section-title'
import { useShell } from '@/components/layout'
import { isMock } from '@/lib/mock'
import {
    ApiError,
    apiCall,
    auth,
    fetchers,
    storeToken,
    type AdminConfig,
    type BillingCatalog,
} from '@/lib/api'
import type { EntitlementSnapshot } from '@mf/shared'
import { clearAnalyticsClientState, invalidateAnalyticsConsent } from '@/lib/analytics'
import {
    ANALYTICS_CATEGORY_LABELS,
    DEPLOYMENT_PRESENTATION,
    type AnalyticsConsentCategory,
    type AnalyticsPersonalSettings,
} from '@mf/shared'

/** D206：退出登录时联动当前浏览器中同账号的插件。 */
export function AccountCard() {
    const { cfg, connected, currentUser, deployment } = useShell()
    const [loggingOut, setLoggingOut] = useState(false)
    const logout = async () => {
        if (loggingOut) return
        setLoggingOut(true)
        const notices = [await logoutBrowser(cfg)]
        try {
            await apiCall(cfg, '/auth/logout', { method: 'POST', redirect: 'error' }, 5000)
        } catch {
            notices.push('本机已清除网页登录信息，服务端未确认退出，请恢复网络后检查会话。')
        }
        // D68 修复「退出不干净」：退出=本设备忘记全部已记忆凭据。mf-tokens 里可能存在
        // 历史变体键（localhost/带斜杠等——指向同一物理服务器的不同 URL 字符串），精确清
        // cfg.serverUrl 命中不了它们，之后切地址/reload 会经 loadConfig 的 tokenFor 兜底链
        // 免登录复活会话。语义取舍：全量清除 > 切换免重登的便利（信任优先）。
        localStorage.removeItem('mf-tokens')
        clearAnalyticsClientState()
        storeToken('', true)
        sessionStorage.clear()
        const notice = notices.filter(Boolean).join(' ')
        if (notice) sessionStorage.setItem(LOGOUT_NOTICE, notice)
        else toast.ok('已退出登录')
        setTimeout(() => {
            window.location.replace('/')
        }, 400)
    }

    return (
        <div className="settings-stack text-sm">
            {/* 当前身份条 */}
            <div className="bg-muted/40 flex flex-wrap items-center gap-2 rounded-xl p-4">
                <span className={cn('size-1.5 rounded-full', connected ? 'bg-emerald-500' : 'bg-red-400')} />
                <span className="min-w-0 break-all font-medium">{currentUser?.username ?? '当前账号'}</span>
                {deployment && <Badge variant="secondary">{DEPLOYMENT_PRESENTATION[deployment].label}</Badge>}
                <Button size="xs" variant="ghost" className="ml-auto text-destructive" disabled={loggingOut} onClick={() => void logout()}>
                    {loggingOut ? '正在退出…' : '退出登录'}
                </Button>
            </div>

            {deployment === 'selfhosted' && (
                <p className="settings-help">
                    {DEPLOYMENT_PRESENTATION.selfhosted.hosting} 存储、备份和升级由你管理。
                </p>
            )}
        </div>
    )
}

export function AccountPassword({ cfg }: { cfg: AdminConfig }) {
    const [oldPw, setOldPw] = useState('')
    const [newPw, setNewPw] = useState('')
    const [confirmPw, setConfirmPw] = useState('')
    const [pwErr, setPwErr] = useState('')
    const [pwBusy, setPwBusy] = useState(false)
    const [pwOk, setPwOk] = useState(false)
    /** 错误码 → 一行可行动文案 */
    const pwErrText = (msg: string): string => {
        if (msg === 'invalid_password') return '当前密码不对，再想想？'
        if (msg === 'password_too_short_min_8') return '新密码至少 8 位'
        if (msg === 'rate_limited') return '尝试过于频繁，已被限速，稍后再试'
        if (msg === 'env_password_managed_externally')
            return '密码由部署环境变量 ADMIN_PASSWORD 管理，请在部署配置中修改'
        if (msg === 'unauthorized') return '登录态已过期，请重新登录'
        return `修改失败：${msg}`
    }

    const changePassword = async () => {
        setPwErr('')
        setPwOk(false)
        if (!oldPw || !newPw) {
            setPwErr('请填写当前密码与新密码')
            return
        }
        if (newPw.length < 8) {
            setPwErr('新密码至少 8 位')
            return
        }
        if (newPw !== confirmPw) {
            setPwErr('两次输入的新密码不一致')
            return
        }
        setPwBusy(true)
        try {
            await auth.changePassword(cfg, oldPw, newPw)
            setPwOk(true)
            setOldPw('')
            setNewPw('')
            setConfirmPw('')
            toast.ok('密码已更新，其他设备无需重新登录（令牌仍有效）')
        } catch (e) {
            setPwErr(pwErrText(e instanceof ApiError ? e.message : String(e)))
        } finally {
            setPwBusy(false)
        }
    }

    return (
        <form onSubmit={e => {
            e.preventDefault()
            if (!pwBusy && !pwOk) void changePassword()
        }}>
            <p className="settings-help mb-2">
                更新密码后，现有登录会话继续有效。
            </p>
            <div className="grid gap-2 sm:grid-cols-3">
                <Input
                    type="password"
                    aria-label="当前密码"
                    autoComplete="current-password"
                    placeholder="当前密码"
                    aria-invalid={!!pwErr}
                    value={oldPw}
                    onChange={e => {
                        setOldPw(e.target.value)
                        if (pwErr) setPwErr('')
                    }}
                />
                <Input
                    type="password"
                    aria-label="新密码"
                    autoComplete="new-password"
                    placeholder="新密码（≥8 位）"
                    aria-invalid={!!pwErr}
                    value={newPw}
                    onChange={e => {
                        setNewPw(e.target.value)
                        if (pwErr) setPwErr('')
                    }}
                />
                <Input
                    type="password"
                    aria-label="确认新密码"
                    autoComplete="new-password"
                    placeholder="确认新密码"
                    value={confirmPw}
                    onChange={e => {
                        setConfirmPw(e.target.value)
                        setPwErr('')
                    }}
                />
            </div>
            {pwErr && <p role="alert" className="text-destructive mt-2 text-[13px]">{pwErr}</p>}
            <div className="mt-3">
                <Button type="submit" size="sm" disabled={pwBusy || pwOk}>
                    {pwBusy ? <Loader2 className="animate-spin" /> : <KeyRound />} {pwOk ? '已更新' : '更新密码'}
                </Button>
            </div>
        </form>
    )
}

function formatYuan(cents: number): string {
    return `¥${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`
}

function formatSnapshotQuota(bytes: number | null): string {
    if (bytes === null) return '不限'
    if (bytes >= 1_000_000_000) {
        const gb = bytes / 1_000_000_000
        return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`
    }
    return `${Math.round(bytes / 1_000_000)} MB`
}

function formatHostingExpiry(iso: string | null): string {
    return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '长期有效'
}

function planSummary(plan: EntitlementSnapshot): string {
    const bookmarks = '书签不限'
    const snapshots = `快照 ${formatSnapshotQuota(plan.snapshotLimitBytes)}`
    const model = plan.officialAi ? '官方模型可用' : '整理可用规则或自备模型'
    return `${bookmarks} · ${snapshots} · ${model}`
}

export function AccountCloudServices() {
    const { subscription: cloud } = useShell()
    const subscription = cloud?.view
    const plan = subscription?.subscription
    return (
        <div>
            {cloud?.error ? (
                <p className="settings-help">
                    暂时无法读取云服务信息。请稍后刷新。
                </p>
            ) : !subscription ? (
                <EmptyHint>正在读取云服务…</EmptyHint>
            ) : !plan ? (
                <EmptyHint>暂无云服务信息</EmptyHint>
            ) : (
                <div className="settings-stack text-sm">
                    <div className="settings-block space-y-3">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0">
                                <p className="text-lg font-bold leading-6">
                                    {plan.plan === 'pro' ? '云 Pro' : '云 Free'}
                                </p>
                                <p className="settings-help mt-1">{planSummary(plan)}</p>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                {plan.pro && <Badge variant="outline">永久 Pro 资格</Badge>}
                                <Badge
                                    variant={
                                        plan.readOnly
                                            ? 'destructive'
                                            : plan.hostingState === 'trial'
                                              ? 'warning'
                                              : 'success'
                                    }
                                >
                                    {plan.readOnly
                                        ? '已到期 · 只读'
                                        : plan.hostingState === 'trial'
                                          ? '体验中'
                                          : '托管中'}
                                </Badge>
                            </div>
                        </div>
                        {plan.firstImportUnlimited && plan.trialEndsAt && (
                            <p className="settings-help">
                                全量整理体验至 {new Date(plan.trialEndsAt).toLocaleString('zh-CN', { hour12: false })}。
                            </p>
                        )}
                        {plan.readOnly && (
                            <p role="alert" className="text-destructive">
                                托管已到期，续费后恢复写入。你仍可查看和导出数据。
                            </p>
                        )}
                        <p>
                            <a className="text-sm text-primary hover:underline" href="#account/payments">查看支付记录</a>
                        </p>
                    </div>

                    <CloudBillingActions plan={plan} />

                    <div>
                        <h4 className="settings-section-title mb-3">当前权益</h4>
                        <dl className="grid grid-cols-3 gap-3">
                            <div className="rounded-xl bg-muted/40 px-3 py-3">
                                <dt className="text-muted-foreground text-xs">书签</dt>
                                <dd className="mt-1 font-medium">
                                    不限
                                </dd>
                            </div>
                            <div className="rounded-xl bg-muted/40 px-3 py-3">
                                <dt className="text-muted-foreground text-xs">快照</dt>
                                <dd className="mt-1 font-medium">{formatSnapshotQuota(plan.snapshotLimitBytes)}</dd>
                            </div>
                            <div className="rounded-xl bg-muted/40 px-3 py-3">
                                <dt className="text-muted-foreground text-xs">公开导航站</dt>
                                <dd className="mt-1 font-medium">
                                    {plan.navSiteLimit === null ? '不限' : `${plan.navSiteLimit} 个`}
                                </dd>
                            </div>
                        </dl>
                        <p className="mt-3">
                            {plan.officialAi ? '官方模型：可用' : '官方模型：请使用规则整理或自备模型'}
                        </p>
                    </div>

                    <SettingsDisclosure summary="账号与说明" className="text-[13px]">
                        <div className="mt-4 space-y-4">
                            <div className="rounded-xl bg-muted/40 px-3 py-3">
                                <div className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <p className="text-muted-foreground text-xs">账号 ID</p>
                                        <code className="mt-1 block break-all select-all leading-5">{plan.userId}</code>
                                    </div>
                                    <Button size="xs" variant="ghost" className="shrink-0" onClick={async () => {
                                        try {
                                            await navigator.clipboard.writeText(plan.userId)
                                            toast.ok('已复制账号 ID')
                                        } catch {
                                            toast.err('请选中账号 ID 手动复制')
                                        }
                                    }}>复制账号 ID</Button>
                                </div>
                            </div>

                            <dl className="grid gap-3 sm:grid-cols-2">
                                <div>
                                    <dt className="text-muted-foreground text-xs">托管到期</dt>
                                    <dd className="mt-1 leading-5">{formatHostingExpiry(plan.hostingExpiresAt)}</dd>
                                    <a className="mt-1 inline-block text-xs text-primary hover:underline" href="#account/payments">查看支付记录</a>
                                </div>
                                {plan.trialEndsAt && (
                                    <div>
                                        <dt className="text-muted-foreground text-xs">全量整理体验</dt>
                                        <dd className="mt-1 leading-5">
                                            至 {new Date(plan.trialEndsAt).toLocaleString('zh-CN', { hour12: false })}
                                        </dd>
                                    </div>
                                )}
                            </dl>

                            <div className="space-y-1">
                                {subscription.source === 'cached' && (
                                    <p className="settings-help">上次获取的服务信息</p>
                                )}
                                <p className="settings-help">自备模型始终可用。</p>
                                <p className="settings-help">书签不限条数。快照和公开导航站达到上限后只暂停新增，不自动删除。</p>
                            </div>
                        </div>
                    </SettingsDisclosure>
                </div>
            )}
        </div>
    )
}

function CloudBillingActions({ plan }: { plan: EntitlementSnapshot }) {
    const { cfg } = useShell()
    const [catalog, setCatalog] = useState<BillingCatalog | null>(null)
    const [error, setError] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [pendingOrder, setPendingOrder] = useState<string | null>(null)
    const [paidNotice, setPaidNotice] = useState<{ orderId: string; kind: 'purchase' | 'renew' } | null>(null)
    const kind = plan.pro ? 'renew' : 'purchase'
    const amount = kind === 'purchase' ? catalog?.purchaseCents : catalog?.renewCents
    const actionLabel = kind === 'purchase' ? '开通 Pro' : '续费托管'
    const actionHint = kind === 'purchase'
        ? '含永久 Pro 资格与首年托管。'
        : plan.readOnly
          ? '续费后恢复写入。'
          : '延续托管有效期。'

    useEffect(() => {
        let active = true
        void fetchers.billing(cfg).then(
            next => { if (active) { setCatalog(next); setError(null) } },
            (err: unknown) => {
                if (!active) return
                setCatalog(null)
                setError(err instanceof ApiError ? err.message : '支付信息暂不可用')
            },
        )
        return () => { active = false }
    }, [cfg])

    useEffect(() => {
        const orderId = sessionStorage.getItem('mf-paid-order')
        const paidKind = sessionStorage.getItem('mf-paid-kind')
        if (orderId && (paidKind === 'purchase' || paidKind === 'renew')) {
            setPaidNotice({ orderId, kind: paidKind })
            sessionStorage.removeItem('mf-paid-order')
            sessionStorage.removeItem('mf-paid-kind')
        }
    }, [])

    useEffect(() => {
        if (!pendingOrder) return
        let active = true
        const timer = window.setInterval(() => {
            void fetchers.billingOrder(cfg, pendingOrder).then(order => {
                if (!active || order.status !== 'paid') return
                setPendingOrder(null)
                sessionStorage.setItem('mf-paid-order', pendingOrder)
                sessionStorage.setItem('mf-paid-kind', kind)
                toast.ok(kind === 'purchase' ? '已开通 Pro' : '托管已续费')
                window.location.reload()
            }).catch(() => {})
        }, 2000)
        return () => {
            active = false
            window.clearInterval(timer)
        }
    }, [cfg, pendingOrder, kind])

    const pay = async (channel: BillingCatalog['channels'][number]['id']) => {
        if (busy) return
        setBusy(true)
        try {
            const order = await fetchers.checkout(cfg, kind, channel)
            if (isMock() || channel === 'mock') {
                if (isMock()) await fetchers.mockPay(cfg, order.orderId)
                if (order.payUrl && !isMock()) window.open(order.payUrl, '_blank', 'noopener,noreferrer')
                if (isMock()) {
                    sessionStorage.setItem('mf-paid-order', order.orderId)
                    sessionStorage.setItem('mf-paid-kind', kind)
                    toast.ok(kind === 'purchase' ? '已开通 Pro' : '托管已续费')
                    window.location.reload()
                    return
                }
            } else if (order.payUrl) {
                window.open(order.payUrl, '_blank', 'noopener,noreferrer')
            }
            setPendingOrder(order.orderId)
            toast.ok('已打开支付页，到账后权益会自动生效')
        } catch (err) {
            toast.err(err instanceof ApiError ? err.message : '暂时无法发起支付')
        } finally {
            setBusy(false)
        }
    }

    if (error) return <p className="settings-help">{error}</p>
    if (!catalog) return <p className="settings-help">正在读取支付方式…</p>
    if (!catalog.paymentReady || catalog.channels.length === 0) {
        return <p className="settings-help">{catalog.hint ?? '支付尚未开通，请稍后再试或联系运营开通。'}</p>
    }
    return (
        <div className="space-y-3">
            {paidNotice && (
                <p className="rounded-xl bg-muted/40 px-3 py-3">
                    {paidNotice.kind === 'purchase' ? '已开通 Pro。' : '托管已续费。'}
                    {' '}
                    <a className="text-primary hover:underline" href={`#account/payments/${encodeURIComponent(paidNotice.orderId)}`}>
                        查看支付记录
                    </a>
                </p>
            )}
        <div className="rounded-xl bg-muted/50 p-5 shadow-xs">
            <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
                <div className="min-w-0">
                    <p className="text-base font-semibold leading-6">{actionLabel}</p>
                    {amount != null && (
                        <p className="mt-1 text-2xl font-bold tracking-tight">{formatYuan(amount)}</p>
                    )}
                    <p className="settings-help mt-1">{actionHint}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {catalog.channels.map((channel, index) => (
                        <Button
                            key={channel.id}
                            variant={index === 0 ? 'default' : 'outline'}
                            disabled={busy}
                            onClick={() => void pay(channel.id)}
                        >
                            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
                            {channel.label}
                        </Button>
                    ))}
                </div>
            </div>
            {pendingOrder && <p className="settings-help mt-3">等待支付到账…</p>}
        </div>
        </div>
    )
}

/** D217：云端极简同意——总开关 + 成本容量单独明示；无产品分析仪表盘 */
export function CloudAnalyticsConsent({ cfg }: { cfg: AdminConfig }) {
    const [settings, setSettings] = useState<AnalyticsPersonalSettings | null>(null)
    const [busy, setBusy] = useState(false)

    const load = async () => {
        try {
            setSettings(await fetchers.analyticsSettings(cfg))
        } catch {
            setSettings(null)
        }
    }

    useEffect(() => {
        if (isMock()) {
            setSettings({
                enabled: false,
                updatedAt: null,
                categories: { product_usage: true, reliability: true, cost_capacity: false },
                officialSharing: false,
                officialSharingNote: '演示：云端同意分层',
                reportTimezone: 'UTC',
                rawRetentionDays: 90,
                dailyRetentionMonths: 13,
                minGroupAccounts: 10,
                searchIdleMs: 300_000,
                dataSummary: {
                    events: 0,
                    placements: 0,
                    searchSessions: 0,
                    bookmarkOpens: 0,
                    anonymousClicks: 0,
                    dailyRollups: 0,
                    oldest: null,
                    newest: null,
                    note: '',
                },
                failures: {},
                pending: { queued: 0, note: '' },
            })
            return
        }
        void load()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg.serverUrl, cfg.token])

    const save = async (patch: {
        enabled?: boolean
        categories?: Partial<{ product_usage: boolean; reliability: boolean; cost_capacity: boolean }>
    }) => {
        setBusy(true)
        try {
            if (isMock()) {
                setSettings(s =>
                    s
                        ? {
                              ...s,
                              enabled: patch.enabled ?? s.enabled,
                              categories: { ...s.categories!, ...patch.categories },
                              updatedAt: new Date().toISOString(),
                          }
                        : s,
                )
                invalidateAnalyticsConsent()
                toast.ok('已保存（演示）')
                return
            }
            const r = await fetchers.saveAnalyticsSettings(cfg, patch)
            invalidateAnalyticsConsent()
            setSettings(s =>
                s
                    ? {
                          ...s,
                          enabled: r.enabled,
                          updatedAt: r.updatedAt ?? s.updatedAt,
                          categories: r.categories ?? s.categories,
                      }
                    : s,
            )
            toast.ok(r.enabled ? '已开启分析授权' : '已关闭分析授权')
        } catch (e) {
            toast.err(e instanceof ApiError ? e.message : String(e))
        } finally {
            setBusy(false)
        }
    }

    if (!settings) {
        return (
            <div>
                <EmptyHint>正在读取授权状态…</EmptyHint>
            </div>
        )
    }

    const cats = settings.categories ?? { product_usage: true, reliability: true, cost_capacity: false }

    return (
        <div>
            <div className="space-y-3 rounded-xl bg-muted/50 p-4 text-sm">
                <p className="settings-help">
                    官方云在征得同意后采集聚合计数（不含网址/标题/正文等），供改进产品；管理台不提供分析仪表盘。关闭后立即停止采集。
                </p>
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={settings.enabled}
                        disabled={busy}
                        onChange={e => void save({ enabled: e.target.checked })}
                    />
                    <span className="font-medium">同意采集产品使用与可靠性聚合数据</span>
                </label>
                {settings.enabled && (
                    <label className="flex items-start gap-2 pl-6">
                        <input
                            type="checkbox"
                            className="mt-0.5 size-4 accent-primary"
                            checked={cats.cost_capacity}
                            disabled={busy}
                            onChange={e =>
                                void save({
                                    categories: { cost_capacity: e.target.checked },
                                })
                            }
                        />
                        <span>
                            <span className="font-medium">
                                {ANALYTICS_CATEGORY_LABELS.cost_capacity as string}
                            </span>
                            <span className="settings-help block">
                                单独明示；未勾选不上报 AI/存储等容量成本类指标。
                            </span>
                        </span>
                    </label>
                )}
                {settings.enabled && (
                    <ul className="text-muted-foreground list-inside list-disc pl-1">
                        {(Object.keys(ANALYTICS_CATEGORY_LABELS) as AnalyticsConsentCategory[])
                            .filter(k => k !== 'cost_capacity')
                            .map(k => (
                                <li key={k}>{ANALYTICS_CATEGORY_LABELS[k]}（同意后默认开启）</li>
                            ))}
                    </ul>
                )}
                {settings.updatedAt && (
                    <p className="text-muted-foreground">最近更新：{new Date(settings.updatedAt).toLocaleString('zh-CN')}</p>
                )}
            </div>
        </div>
    )
}
