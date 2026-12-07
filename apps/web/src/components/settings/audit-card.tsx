import { useEffect, useState } from 'react'
import { Webhook } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Btn, EmptyHint, NumberedPagination, timeAgo } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { apiCall, auth } from '@/lib/api'

interface AuditEvent {
    id: number
    eventId: string
    kind: string
    detail: string | null
    source: string | null
    created_at: string
}

/** kind → 徽章文案 + 语义色（失效=红 / 限速=琥珀 / 正常=绿，规范同状态点） */
const AUDIT_KINDS: Record<
    string,
    { label: string; badge: 'destructive' | 'warning' | 'success' | 'secondary' | 'outline' }
> = {
    'auth.login': { label: '登录', badge: 'success' },
    'auth.failed': { label: '登录失败', badge: 'destructive' },
    'auth.rate_limited': { label: '限速', badge: 'warning' },
    'setup.done': { label: '初始化', badge: 'secondary' },
    'token.revoked': { label: '令牌', badge: 'secondary' },
    'provider.saved': { label: 'AI 配置', badge: 'outline' },
    'settings.changed': { label: '偏好', badge: 'outline' },
    'webhook.saved': { label: 'Webhook', badge: 'outline' },
    'webhook.removed': { label: 'Webhook', badge: 'outline' },
    'nav.published': { label: '发布', badge: 'outline' },
    'nav.unpublished': { label: '下线', badge: 'outline' },
    'system.registration_changed': { label: '注册设置', badge: 'secondary' },
    'user.created': { label: '添加用户', badge: 'secondary' },
    'user.updated': { label: '更新用户', badge: 'secondary' },
    'user.registered': { label: '账号注册', badge: 'secondary' },
    'user.exported': { label: '导出用户', badge: 'secondary' },
    'data.exported': { label: '导出数据', badge: 'secondary' },
    'bookmarks.dead_archived': { label: '归档失效', badge: 'warning' },
    'bookmarks.purge_archived': { label: '清空归档', badge: 'destructive' },
    'password.changed': { label: '修改密码', badge: 'secondary' },
}

export function AuditCard() {
    const { cfg } = useShell()
    const [result, setResult] = useState<{
        events: AuditEvent[]
        total: number
        page: number
        totalPages: number
    } | null>(null)
    const [page, setPage] = useState(1)
    const [revision, setRevision] = useState(0)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(false)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError(false)
        apiCall<NonNullable<typeof result>>(cfg, `/audit?page=${page}&limit=25`)
            .then(r => {
                if (!cancelled) setResult(r)
            })
            .catch(() => {
                if (!cancelled) setError(true)
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [cfg, page, revision])

    const refresh = () => {
        setPage(1)
        setRevision(r => r + 1)
    }

    return (
        <div className="text-sm">
            <SectionTitle
                right={
                    <Btn onClick={refresh} disabled={loading}>
                        {loading ? '加载中…' : '刷新'}
                    </Btn>
                }
            >
                最近动作 · 只读
            </SectionTitle>
            {error ? (
                <div role="alert" className="flex items-center justify-between gap-3 py-4">
                    <span className="text-muted-foreground">操作日志加载失败，请重试。</span>
                    <Btn onClick={() => setRevision(r => r + 1)}>重试</Btn>
                </div>
            ) : result === null ? (
                <EmptyHint>加载中…</EmptyHint>
            ) : result.events.length === 0 ? (
                <EmptyHint>暂无记录</EmptyHint>
            ) : (
                <ul aria-label="操作日志列表" aria-busy={loading}>
                    {result.events.map((e, index) => {
                        const k = AUDIT_KINDS[e.kind] ?? { label: '其他操作', badge: 'secondary' as const }
                        return (
                            <li key={e.eventId}>
                                {index > 0 && <div className="bg-border/60 h-px" aria-hidden="true" />}
                                <div className="data-row flex items-start gap-3 px-2 py-2.5">
                                    <Badge
                                        variant={k.badge}
                                        title={`动作标识：${e.kind}`}
                                        className="w-[72px] shrink-0 justify-center"
                                    >
                                        {k.label}
                                    </Badge>
                                    <span className="min-w-0 flex-1 break-words">{e.detail || k.label}</span>
                                    <span className="text-muted-foreground hidden shrink-0 text-xs sm:inline">
                                        {e.source ?? ''}
                                    </span>
                                    <time
                                        className="text-muted-foreground w-[76px] shrink-0 text-right text-xs"
                                        title={new Date(e.created_at).toLocaleString('zh-CN', { hour12: false })}
                                        dateTime={e.created_at}
                                    >
                                        {timeAgo(e.created_at)}
                                    </time>
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}
            {result && !error && (
                <NumberedPagination
                    label="操作日志分页"
                    page={result.page}
                    total={result.total}
                    pageSize={25}
                    disabled={loading}
                    onPageChange={setPage}
                />
            )}
            <p className="text-muted-foreground mt-2 text-[11px]">
                记录账号安全、配置、发布与系统管理操作；各日志库保留最近 1000 条，不记录密码或令牌内容。
            </p>
        </div>
    )
}
