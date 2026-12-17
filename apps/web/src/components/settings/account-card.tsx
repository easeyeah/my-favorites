import { LOGOUT_NOTICE, logoutBrowser } from '@/lib/browser-link'
import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { KeyRound, Loader2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Btn, EmptyHint, NumberedPagination, timeAgo, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { isMock } from '@/lib/mock'
import { SectionTitle } from '@/components/settings/section-title'
import {
    ApiError,
    apiCall,
    auth,
    fetchers,
    storeToken,
    type AdminConfig,
    type EntitlementView,
    type TokenRow,
} from '@/lib/api'
import { deriveAuthCapabilities, deploymentOf } from '@/lib/capabilities'
import { AuditCard } from '@/components/settings/audit-card'
import { clearAnalyticsClientState, invalidateAnalyticsConsent } from '@/lib/analytics'
import {
    ANALYTICS_CATEGORY_LABELS,
    type AnalyticsConsentCategory,
    type AnalyticsPersonalSettings,
} from '@mf/shared'

// ---------- 连接与令牌 ----------

/**
 * D67 账号与安全：修改密码 / 令牌管理（补 §10⑥ UI）/ 退出登录。
 * 用户退出时先联动当前浏览器中同账号的插件，其他设备保持登录。
 */
export function AccountCard() {
    const { cfg, setCfg, serverInfo, refreshBadges, connected, currentUser } = useShell()
    const me = currentUser
    const caps = deriveAuthCapabilities(me)
    const [subscription, setSubscription] = useState<EntitlementView | null>(null)
    const [subscriptionError, setSubscriptionError] = useState(false)
    const [oldPw, setOldPw] = useState('')
    const [newPw, setNewPw] = useState('')
    const [confirmPw, setConfirmPw] = useState('')
    const [pwErr, setPwErr] = useState('')
    const [pwBusy, setPwBusy] = useState(false)
    const [pwOk, setPwOk] = useState(false)
    const [tokens, setTokens] = useState<TokenRow[] | null>(null)
    const [revoking, setRevoking] = useState<string | null>(null)
    const [tokenPage, setTokenPage] = useState(1)
    const tokenPages = Math.max(1, Math.ceil((tokens?.length ?? 0) / 10))
    const visibleTokenPage = Math.min(tokenPage, tokenPages)

    useEffect(() => {
        if (isMock()) {
            setTokens([
                {
                    token_id: 'tok-demo',
                    current: true,
                    label: '本机浏览器（演示）',
                    created_at: new Date().toISOString(),
                    expires_at: null,
                    revoked_at: null,
                    last_used_at: new Date().toISOString(),
                },
                {
                    token_id: 'tok-ext',
                    label: '扩展 · Chrome（演示）',
                    created_at: new Date(Date.now() - 86400_000 * 3).toISOString(),
                    expires_at: null,
                    revoked_at: null,
                    last_used_at: new Date(Date.now() - 3600_000).toISOString(),
                },
            ])
            return
        }
        void refreshTokens()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    useEffect(() => {
        setSubscription(null)
        if (!caps.viewSubscription || isMock()) return
        let active = true
        setSubscriptionError(false)
        fetchers
            .entitlement(cfg)
            .then(view => {
                if (active) setSubscription(view)
            })
            .catch(() => {
                if (active) setSubscriptionError(true)
            })
        return () => {
            active = false
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg, caps.viewSubscription])

    const refreshTokens = async () => {
        try {
            const r = await fetchers.tokens(cfg)
            setTokens(
                r.tokens
                    .filter(t => !t.revoked_at && (!t.expires_at || new Date(t.expires_at).getTime() > Date.now()))
                    .sort(
                        (a, b) =>
                            Number(!!b.current) - Number(!!a.current) ||
                            (b.last_used_at ?? b.created_at).localeCompare(a.last_used_at ?? a.created_at),
                    ),
            )
        } catch {
            setTokens(null)
        }
    }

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

    const revoke = async (tokenId: string, label: string | null) => {
        setRevoking(tokenId)
        try {
            await fetchers.revokeToken(cfg, tokenId)
            toast.ok(`已撤销「${label ?? tokenId.slice(0, 8)}」，该设备下次请求需重新登录`)
            await refreshTokens()
        } catch (e) {
            toast.err(e instanceof ApiError ? e.message : String(e))
        } finally {
            setRevoking(null)
        }
    }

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
        <div className="space-y-6 text-sm">
            {/* 当前身份条 */}
            <div className="bg-muted/40 flex flex-wrap items-center gap-2 rounded-xl p-4">
                <span className={cn('size-1.5 rounded-full', connected ? 'bg-emerald-500' : 'bg-red-400')} />
                <span className="font-medium">{me?.username ?? '本机管理员'}</span>
                <Badge variant="secondary">
                    {me
                        ? deploymentOf(me, serverInfo) === 'cloud'
                            ? '云端账号'
                            : '本机账号'
                        : '当前会话'}
                </Badge>
                <span className="text-muted-foreground text-xs">{cfg.serverUrl}</span>
                {serverInfo && <span className="text-muted-foreground text-xs">v{serverInfo.version}</span>}
                <button className="text-destructive ml-auto text-xs hover:underline" disabled={loggingOut} onClick={() => void logout()}>
                    {loggingOut ? '正在退出…' : '退出登录'}
                </button>
            </div>

            {/* D217：云端产品分析同意（无七视图；自建不显示） */}
            {deploymentOf(me, serverInfo) === 'cloud' && <CloudAnalyticsConsent cfg={cfg} />}

            {/* D214：云端订阅/余额/到期状态（自建不显示） */}
            {caps.viewSubscription && (
                <div>
                    <SectionTitle>订阅与余额</SectionTitle>
                    {subscriptionError ? (
                        <p className="text-muted-foreground text-xs">
                            订阅信息暂不可用；查看、导出与已有数据不受影响。
                        </p>
                    ) : !subscription ? (
                        <EmptyHint>正在读取订阅状态…</EmptyHint>
                    ) : !subscription.subscription ? (
                        <EmptyHint>暂无订阅信息</EmptyHint>
                    ) : (
                        <div className="space-y-2 rounded-xl bg-muted/40 p-4 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                                <Badge variant="secondary">
                                    {subscription.subscription.plan === 'pro' ? '云 Pro' : '云 Free'}
                                </Badge>
                                {subscription.subscription.pro && <Badge variant="outline">永久资格</Badge>}
                                <Badge
                                    variant={
                                        subscription.subscription.readOnly
                                            ? 'destructive'
                                            : subscription.subscription.hostingState === 'trial'
                                              ? 'warning'
                                              : 'success'
                                    }
                                >
                                    {subscription.subscription.readOnly
                                        ? '已到期 · 只读'
                                        : subscription.subscription.hostingState === 'trial'
                                          ? '体验中'
                                          : '托管中'}
                                </Badge>
                                {subscription.source === 'cached' && (
                                    <span className="text-muted-foreground">缓存数据，变更后请稍候刷新</span>
                                )}
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="break-all">账号 ID　<code className="select-all">{subscription.subscription.userId}</code></span>
                                <Button size="xs" variant="ghost" onClick={async () => {
                                    try {
                                        await navigator.clipboard.writeText(subscription.subscription!.userId)
                                        toast.ok('已复制账号 ID')
                                    } catch {
                                        toast.err('请选中账号 ID 手动复制')
                                    }
                                }}>复制账号 ID</Button>
                            </div>
                            {subscription.subscription.firstImportUnlimited && <p>首次导入可导入全部书签，体验结束后恢复套餐上限。</p>}
                            {subscription.subscription.trialEndsAt && <p>全量整理体验至 {new Date(subscription.subscription.trialEndsAt).toLocaleString('zh-CN', { hour12: false })}</p>}
                            <div className="text-muted-foreground grid gap-1 sm:grid-cols-2">
                                <span>
                                    托管到期：
                                    {subscription.subscription.hostingExpiresAt
                                        ? new Date(subscription.subscription.hostingExpiresAt).toLocaleString('zh-CN', {
                                              hour12: false,
                                          })
                                        : '长期有效'}
                                </span>
                                <span>官方 AI 点数：{subscription.subscription.aiPoints}</span>
                                <span>
                                    书签上限：
                                    {subscription.subscription.bookmarkLimit === null
                                        ? '不限'
                                        : `${subscription.subscription.bookmarkLimit} 条`}
                                </span>
                                <span>
                                    快照总量：
                                    {subscription.subscription.snapshotLimitBytes === null
                                        ? '不限'
                                        : `${Math.round(subscription.subscription.snapshotLimitBytes / 1_000_000)} MB`}
                                </span>
                                <span>
                                    公开导航站：
                                    {subscription.subscription.navSiteLimit === null
                                        ? '不限'
                                        : `${subscription.subscription.navSiteLimit} 个`}
                                </span>
                            </div>
                            {subscription.subscription.readOnly && (
                                <p role="alert" className="text-destructive">
                                    托管已到期，当前为只读：可查看、完整导出或迁移到自建，续费后恢复写入；已有数据不会被自动删除。
                                </p>
                            )}
                            <p className="text-muted-foreground">
                                个人自备模型（BYOK）不消耗官方点数；书签与快照到期超量只暂停新增，不自动删除。
                            </p>
                        </div>
                    )}
                </div>
            )}

            {/* 修改密码 */}
            <div>
                <SectionTitle>修改密码</SectionTitle>
                <p className="text-muted-foreground mb-2 text-[11px]">
                    当前账号密码；修改后重新登录用新密码，其他已登录设备不受影响
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                    <Input
                        type="password"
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
                        placeholder="确认新密码"
                        value={confirmPw}
                        onChange={e => setConfirmPw(e.target.value)}
                    />
                </div>
                {pwErr && <p className="text-destructive mt-2 text-[11px]">{pwErr}</p>}
                <div className="mt-3">
                    <Btn primary onClick={() => void changePassword()} disabled={pwBusy || pwOk}>
                        {pwBusy ? <Loader2 className="animate-spin" /> : <KeyRound />} {pwOk ? '已更新' : '更新密码'}
                    </Btn>
                </div>
            </div>

            {/* 令牌管理（补 §10⑥：签发端点早已齐备，此前无 UI） */}
            <div>
                <SectionTitle
                    right={
                        <Btn
                            disabled={!tokens || !tokens.some(t => t.current) || tokens.length < 2 || revoking !== null}
                            onClick={async () => {
                                if (
                                    !window.confirm(
                                        '撤销其他所有登录会话？其他浏览器、扩展及使用这些令牌的工具需要重新登录，当前会话保留。',
                                    )
                                )
                                    return
                                setRevoking('others')
                                try {
                                    if (isMock()) {
                                        setTokens(items => items?.filter(t => t.current) ?? null)
                                        setTokenPage(1)
                                        toast.ok('已撤销其他会话（演示）')
                                        return
                                    }
                                    const r = await apiCall<{ revoked: number }>(cfg, '/auth/tokens/revoke-others', {
                                        method: 'POST',
                                    })
                                    toast.ok(`已撤销 ${r.revoked} 个其他会话`)
                                    setTokenPage(1)
                                    await refreshTokens()
                                } catch {
                                    toast.err('撤销失败，请重试')
                                } finally {
                                    setRevoking(null)
                                }
                            }}
                        >
                            撤销其他会话
                        </Btn>
                    }
                >
                    登录会话 / 访问令牌
                </SectionTitle>
                <p className="text-muted-foreground mb-2 text-[11px]">
                    仅显示有效会话；每次登录独立签发，有效期通常为 30 天，多条记录不代表多台设备。
                </p>
                {tokens === null ? (
                    <EmptyHint>令牌列表不可用（未登录或离线）</EmptyHint>
                ) : tokens.length === 0 ? (
                    <EmptyHint>暂无活跃令牌</EmptyHint>
                ) : (
                    <div>
                        {tokens.slice((visibleTokenPage - 1) * 10, visibleTokenPage * 10).map((t, index) => (
                            <div key={t.token_id}>
                                {index > 0 && <div className="bg-border/60 h-px" aria-hidden="true" />}
                                <div className="data-row flex items-center gap-3 px-2 py-2.5">
                                    <div className="min-w-0 flex-1">
                                        <p className="flex items-center gap-2 text-[13px] font-medium">
                                            <span className="truncate">
                                                {t.label === 'device'
                                                    ? '未命名客户端'
                                                    : t.label === 'extension'
                                                      ? '浏览器扩展'
                                                      : t.label === 'web-admin'
                                                        ? '管理台浏览器'
                                                        : (t.label ?? '未命名客户端')}
                                            </span>
                                            {t.current && <Badge variant="secondary">当前会话</Badge>}
                                        </p>
                                        <p className="text-muted-foreground text-[11px]">
                                            签发 {timeAgo(t.created_at)}
                                            {t.last_used_at ? ` · 最近使用 ${timeAgo(t.last_used_at)}` : ' · 尚未使用'}
                                            {t.expires_at
                                                ? ` · ${new Date(t.expires_at) > new Date() ? `${new Date(t.expires_at).toLocaleDateString()} 到期` : '已过期'}`
                                                : ' · 长期有效'}
                                        </p>
                                    </div>
                                    {t.token_id === 'tok-demo' && isMock() ? null : (
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={revoking === t.token_id}
                                            onClick={() => void revoke(t.token_id, t.label)}
                                        >
                                            {revoking === t.token_id ? '撤销中…' : '撤销'}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        ))}
                        <NumberedPagination
                            label="登录会话分页"
                            page={visibleTokenPage}
                            total={tokens.length}
                            pageSize={10}
                            onPageChange={setTokenPage}
                        />
                    </div>
                )}
            </div>

            {/* D214：个人安全记录归入账号与安全（旧记录/匿名失败仅受限审计） */}
            <AuditCard scope="personal" pageSize={10} title="个人安全记录 · 只读" />
        </div>
    )
}

/** D217：云端极简同意——总开关 + 成本容量单独明示；无产品分析仪表盘 */
function CloudAnalyticsConsent({ cfg }: { cfg: AdminConfig }) {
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
                <SectionTitle>产品分析授权</SectionTitle>
                <EmptyHint>正在读取授权状态…</EmptyHint>
            </div>
        )
    }

    const cats = settings.categories ?? { product_usage: true, reliability: true, cost_capacity: false }

    return (
        <div>
            <SectionTitle>产品分析授权</SectionTitle>
            <div className="space-y-3 rounded-xl bg-muted/40 p-4 text-xs">
                <p className="text-muted-foreground">
                    官方云在征得同意后采集聚合计数（不含网址/标题/正文等），供改进产品；管理台不提供分析仪表盘。关闭后立即停止采集。
                </p>
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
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
                            className="mt-0.5"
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
                            <span className="text-muted-foreground block">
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
