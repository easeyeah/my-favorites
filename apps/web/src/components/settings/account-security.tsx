import { useCallback, useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Btn, EmptyHint, NumberedPagination, timeAgo, toast } from '@/components/shared'
import { apiCall, fetchers, type AdminConfig, type TokenRow } from '@/lib/api'
import { isMock } from '@/lib/mock'

const PAGE_SIZE = 10

function sessionName(label: TokenRow['label']) {
    if (!label || label === 'device') return '其他客户端'
    if (label === 'extension') return '浏览器扩展'
    if (label === 'web-admin') return '管理台浏览器'
    return label
}

function demoSessions(): TokenRow[] {
    const now = new Date().toISOString()
    const yesterday = new Date(Date.now() - 86_400_000).toISOString()
    return [
        { token_id: 'tok-demo', label: 'web-admin', current: true, created_at: now, expires_at: null, revoked_at: null, last_used_at: now },
        { token_id: 'tok-ext', label: 'extension', current: false, created_at: yesterday, expires_at: null, revoked_at: null, last_used_at: yesterday },
    ]
}

export function AccountSessions({ cfg }: { cfg: AdminConfig }) {
    const [tokens, setTokens] = useState<TokenRow[] | null>(() => isMock() ? demoSessions() : null)
    const [loading, setLoading] = useState(!isMock())
    const [error, setError] = useState(false)
    const [revoking, setRevoking] = useState<string | null>(null)
    const [page, setPage] = useState(1)
    const total = tokens?.length ?? 0
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
    const currentPage = Math.min(page, pages)

    const refreshTokens = useCallback(async () => {
        setLoading(true)
        setError(false)
        try {
            const { tokens: all } = await fetchers.tokens(cfg)
            setTokens(
                all
                    .filter(t => t.label !== 'mcp' && !t.revoked_at &&
                        (!t.expires_at || new Date(t.expires_at).getTime() > Date.now()))
                    .sort((a, b) => Number(!!b.current) - Number(!!a.current) ||
                        (b.last_used_at ?? b.created_at).localeCompare(a.last_used_at ?? a.created_at)),
            )
        } catch {
            setError(true)
        } finally {
            setLoading(false)
        }
    }, [cfg])

    useEffect(() => {
        if (!isMock()) void refreshTokens()
    }, [refreshTokens])

    async function revoke(token?: TokenRow) {
        if (revoking) return
        if (!token && !window.confirm('退出其他所有会话？其他浏览器和扩展需要重新登录，本次登录保留。MCP 接入令牌仍然有效。')) return
        setRevoking(token?.token_id ?? 'others')
        try {
            if (!isMock()) {
                if (token) {
                    await fetchers.revokeToken(cfg, token.token_id)
                } else {
                    await apiCall(cfg, '/auth/tokens/revoke-others', { method: 'POST' })
                }
            }
            setTokens(items => items?.filter(item => token ? item.token_id !== token.token_id : item.current) ?? null)
            if (!token) setPage(1)
            toast.ok(token ? '该会话已退出' : '其他会话已退出')
            if (!isMock()) await refreshTokens()
        } catch {
            toast.err('退出会话失败，请重试')
        } finally {
            setRevoking(null)
        }
    }

    const canRevokeOthers = tokens?.some(t => t.current) && tokens.some(t => !t.current)
    return (
        <div>
            {canRevokeOthers && (
                <div className="mb-2 flex justify-end">
                    <Btn primary onClick={() => void revoke()} disabled={loading || error || revoking !== null}>
                        {revoking === 'others' ? '正在退出…' : '退出其他会话'}
                    </Btn>
                </div>
            )}
            {error ? (
                <div role="alert" className="flex items-center justify-between gap-2 px-2 py-2">
                    <span className="text-muted-foreground">会话加载失败</span>
                    <Btn size="xs" onClick={() => void refreshTokens()}>重试</Btn>
                </div>
            ) : tokens === null ? (
                <EmptyHint>正在加载会话…</EmptyHint>
            ) : tokens.length === 0 ? (
                <EmptyHint>暂无登录会话</EmptyHint>
            ) : (
                <ul aria-label="登录会话列表" aria-busy={loading}>
                    {tokens.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map((token, index) => (
                        <li key={token.token_id}>
                            {index > 0 && <div aria-hidden="true" className="h-px bg-border/60" />}
                            <SessionRow token={token} disabled={loading || revoking !== null} pending={revoking === token.token_id}
                                onRevoke={() => void revoke(token)} />
                        </li>
                    ))}
                </ul>
            )}
            {!error && pages > 1 && (
                <NumberedPagination label="登录会话分页" page={currentPage} total={total} pageSize={PAGE_SIZE}
                    onPageChange={setPage} disabled={loading || revoking !== null} />
            )}
        </div>
    )
}

function SessionRow({ token, disabled, pending, onRevoke }: {
    token: TokenRow
    disabled: boolean
    pending: boolean
    onRevoke: () => void
}) {
    const name = sessionName(token.label)
    return (
        <details className="data-row group/session-row rounded-md">
            <summary className="data-row list-row cursor-pointer list-none focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <span className="min-w-0 break-all">{name}</span>
                {token.current && <Badge variant="secondary">本次登录</Badge>}
                <div className="ml-auto flex items-center gap-2">
                    <span className="text-xs text-muted-foreground">
                        {token.last_used_at ? `最近使用 ${timeAgo(token.last_used_at)}` : '尚未使用'}
                    </span>
                    <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open/session-row:rotate-180" />
                    {!token.current && (
                        <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={event => {
                            event.preventDefault()
                            onRevoke()
                        }} aria-label={`退出${name}会话`}>
                            {pending ? '正在退出…' : '退出'}
                        </Button>
                    )}
                </div>
            </summary>
            <div className="px-2 pb-2.5 text-xs text-muted-foreground">
                签发于 {new Date(token.created_at).toLocaleString('zh-CN', { hour12: false })} ·{' '}
                {token.expires_at ? `到期于 ${new Date(token.expires_at).toLocaleString('zh-CN', { hour12: false })}` : '长期有效'}
            </div>
        </details>
    )
}
