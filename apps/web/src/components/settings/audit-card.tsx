import { useEffect, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Btn, EmptyHint, NumberedPagination, timeAgo } from '@/components/shared'
import { apiCall, type AdminConfig } from '@/lib/api'

interface AuditEvent {
    eventId: string
    kind: string
    detail: string | null
    source: string | null
    created_at: string
}

interface AuditPage {
    events: AuditEvent[]
    total: number
    page: number
}

const PAGE_SIZE = 10

const EVENT_TITLES: Readonly<Record<string, string>> = {
    'auth.failed': '登录失败',
    'auth.rate_limited': '登录尝试受限',
    'setup.done': '初始化账号',
    'token.mcp_issued': '签发 MCP 接入令牌',
    'provider.saved': '更新 AI 配置',
    'settings.changed': '更新偏好',
    'webhook.saved': '保存 Webhook',
    'webhook.removed': '移除 Webhook',
    'nav.published': '发布导航站',
    'nav.unpublished': '下线导航站',
    'nav.deleted': '删除导航站',
    'user.registered': '注册账号',
    'user.exported': '导出用户数据',
    'data.exported': '导出全部数据',
    'data.reset_for_reimport': '清空数据以重新导入',
    'bookmarks.purge_archived': '清空归档书签',
    'password.changed': '修改密码',
}

function eventTitle({ kind, detail }: AuditEvent) {
    if (kind === 'auth.login') {
        if (detail === '通过管理台授权连接浏览器') return '连接浏览器扩展'
        if (detail === '通过插件授权登录管理台') return '登录管理台'
        return '登录成功'
    }
    if (kind === 'token.revoked') {
        if (detail?.startsWith('退出登录')) return '退出登录'
        if (detail?.startsWith('撤销其他登录会话')) return '退出其他会话'
        if (detail === '撤销 MCP 接入令牌') return detail
        return '撤销访问权限'
    }
    if (kind === 'bookmarks.dead_archived') {
        const count = detail?.match(/^一键归档\s+(\d+)\s+条失效书签/)?.[1]
        return count ? `归档 ${count} 条失效书签` : '归档失效书签'
    }
    return EVENT_TITLES[kind] ?? '其他操作'
}

function groupEvents(events: AuditEvent[]) {
    const groups: AuditEvent[][] = []
    for (const event of events) {
        const previous = groups.at(-1)
        const first = previous?.[0]
        if (
            previous && first?.kind === 'auth.login' && event.kind === 'auth.login' &&
            event.detail?.startsWith('登录成功') && first.detail === event.detail &&
            event.source && first.source === event.source &&
            new Date(first.created_at).toDateString() === new Date(event.created_at).toDateString()
        ) {
            previous.push(event)
        } else {
            groups.push([event])
        }
    }
    return groups
}

export function AuditCard({ cfg }: { cfg: AdminConfig }) {
    const [result, setResult] = useState<AuditPage | null>(null)
    const [page, setPage] = useState(1)
    const [revision, setRevision] = useState(0)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(false)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError(false)
        apiCall<AuditPage>(cfg, `/audit?scope=personal&page=${page}&limit=${PAGE_SIZE}`)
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

    return (
        <div className="pt-1">
            {error ? (
                <div role="alert" className="flex items-center justify-between gap-3 px-2 py-2">
                    <span className="text-muted-foreground">操作日志加载失败</span>
                    <Btn size="xs" onClick={() => setRevision(r => r + 1)}>重试</Btn>
                </div>
            ) : (
                <>
                    <div className="flex justify-end px-2">
                        <Btn size="xs" disabled={loading} onClick={() => {
                            setPage(1)
                            setRevision(r => r + 1)
                        }}>刷新</Btn>
                    </div>
                    {result === null ? (
                        <EmptyHint>正在加载安全记录…</EmptyHint>
                    ) : result.events.length === 0 ? (
                        <EmptyHint>暂无安全记录</EmptyHint>
                    ) : (
                        <ul aria-label="操作日志列表" aria-busy={loading}>
                            {groupEvents(result.events).map((events, index) => (
                                <li key={events[0]!.eventId}>
                                    {index > 0 && <div aria-hidden="true" className="h-px bg-border/60" />}
                                    <AuditRow events={events} />
                                </li>
                            ))}
                        </ul>
                    )}
                    {result && result.total > PAGE_SIZE && (
                        <NumberedPagination label="操作日志分页" page={result.page} total={result.total} pageSize={PAGE_SIZE}
                            disabled={loading} onPageChange={setPage} />
                    )}
                </>
            )}
        </div>
    )
}

function AuditRow({ events }: { events: AuditEvent[] }) {
    const latest = events[0]!
    const title = eventTitle(latest)
    const attention = latest.kind === 'auth.failed' || latest.kind === 'auth.rate_limited'

    return (
        <details className="data-row group/audit-event rounded-md">
            <summary className="data-row list-row cursor-pointer list-none focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                <span className={attention ? 'text-destructive' : undefined}>
                    {title}{events.length > 1 && <span className="ml-2 text-xs text-muted-foreground">{events.length} 次</span>}
                </span>
                <time dateTime={latest.created_at} className="ml-auto shrink-0 text-xs text-muted-foreground">
                    {timeAgo(latest.created_at)}
                </time>
                <ChevronDown aria-hidden="true" className="size-4 shrink-0 text-muted-foreground group-open/audit-event:rotate-180" />
            </summary>
            <div className="space-y-1.5 px-2 pb-2.5 text-xs text-muted-foreground">
                {events.map(event => (
                    <div key={event.eventId} className="break-words">
                        <div className="flex flex-wrap gap-x-2">
                            <time dateTime={event.created_at}>{new Date(event.created_at).toLocaleString('zh-CN', { hour12: false })}</time>
                            {event.source && <span>来源 {event.source.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '')}</span>}
                        </div>
                        {event.detail && event.detail !== title && <p>{event.detail}</p>}
                    </div>
                ))}
            </div>
        </details>
    )
}
