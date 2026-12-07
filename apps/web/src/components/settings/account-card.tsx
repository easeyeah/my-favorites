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
import { ApiError, apiCall, auth, fetchers, storeToken, type TokenRow } from '@/lib/api'

// ---------- 连接与令牌 ----------

/**
 * D67 账号与安全：修改密码 / 令牌管理（补 §10⑥ UI）/ 退出登录。
 * 连接类配置（服务形态/地址/账号登录）已收敛到插件 options「服务」分区——
 * 管理台是服务端托管页面，只管"当前会话的身份与凭据"。
 */
export function AccountCard() {
    const { cfg, setCfg, serverInfo, refreshBadges, connected, currentUser } = useShell()
    const me = currentUser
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

    const logout = async () => {
        try {
            await apiCall(cfg, '/auth/logout', { method: 'POST' })
        } catch {
            /* 离线也照常清除本地 */
        }
        // D68 修复「退出不干净」：退出=本设备忘记全部已记忆凭据。mf-tokens 里可能存在
        // 历史变体键（localhost/带斜杠等——指向同一物理服务器的不同 URL 字符串），精确清
        // cfg.serverUrl 命中不了它们，之后切地址/reload 会经 loadConfig 的 tokenFor 兜底链
        // 免登录复活会话。语义取舍：全量清除 > 切换免重登的便利（信任优先）。
        localStorage.removeItem('mf-tokens')
        storeToken('', true)
        sessionStorage.clear()
        toast.ok('已退出登录')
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
                <Badge variant="secondary">{me ? (me.isAdmin ? '系统管理员' : '普通用户') : '当前会话'}</Badge>
                <span className="text-muted-foreground text-xs">{cfg.serverUrl}</span>
                {serverInfo && <span className="text-muted-foreground text-xs">v{serverInfo.version}</span>}
                <button className="text-destructive ml-auto text-xs hover:underline" onClick={() => void logout()}>
                    退出登录
                </button>
            </div>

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
        </div>
    )
}
