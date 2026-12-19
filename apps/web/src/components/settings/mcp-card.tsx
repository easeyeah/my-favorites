import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { NumberedPagination, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { apiCall } from '@/lib/api'
import { isMock } from '@/lib/mock'

const PENDING_PAGE_SIZE = 10

interface PendingDelete {
    id: string
    kind: 'bookmark' | 'folder'
    target_id: string
    title: string
    url: string | null
    folder_path: string[]
    bookmark_count: number
    created_at: string
}

/** D64/D143/D237/D240 MCP 接入：收藏夹对 AI 工具开放（端点 + 工具 + 专用令牌 + 待确认删除） */
export function McpCard() {
    const { cfg } = useShell()
    const endpoint = `${cfg.serverUrl.replace(/\/$/, '')}/api/v1/mcp`
    const loggedIn = !!cfg.token || isMock()
    const [mcpToken, setMcpToken] = useState('')
    const [tokenActive, setTokenActive] = useState(false)
    const [busy, setBusy] = useState(false)
    const [pending, setPending] = useState<PendingDelete[]>([])
    const [pendingPage, setPendingPage] = useState(1)
    const [pendingBusy, setPendingBusy] = useState(false)

    const example = JSON.stringify(
        { url: endpoint, headers: mcpToken ? { Authorization: `Bearer ${mcpToken}` } : {} },
        null,
        2,
    )
    const copy = (text: string, label: string): void => {
        void navigator.clipboard
            .writeText(text)
            .then(() => toast.ok(mcpToken ? `${label}已复制（含令牌，请妥善保管）` : `${label}已复制`))
            .catch(() => toast.err('复制失败'))
    }
    const tools: Array<{ name: string; desc: string }> = [
        { name: 'library_status', desc: '收藏夹概况：书签/目录/资料计数，以及浏览器双向同步是否开启' },
        { name: 'folders_list', desc: '列出目录树、路径与不含私密的计数' },
        { name: 'bookmarks_list', desc: '列出指定目录下的直接子书签，按收藏夹顺序' },
        { name: 'bookmarks_recent', desc: '最近收藏的书签，按收藏时间倒序' },
        { name: 'bookmarks_search', desc: '书签检索：关键词 / 目录（含子树）/ 状态，返回摘要级元数据' },
        { name: 'bookmarks_get', desc: '按 id 读书签详情与已存全文' },
        { name: 'bookmarks_add', desc: 'AI 替你收藏：URL 必填，目录名或目录 id 可空（落收纳盒自动归位）' },
        { name: 'bookmarks_update', desc: '改书签标题、URL 或备注，写入可撤销版本' },
        { name: 'bookmarks_move', desc: '把书签移到目标目录，写入可撤销版本' },
        { name: 'bookmarks_remove', desc: '建议删除书签：只生成待确认清单，不会立刻删除' },
        { name: 'folders_create', desc: '新建目录，可指定父目录，写入可撤销版本' },
        { name: 'folders_update', desc: '重命名目录；系统收纳盒不可改' },
        { name: 'folders_move', desc: '移动目录到新的父目录；系统收纳盒不可移' },
        { name: 'folders_remove', desc: '建议删除目录及其内容：只生成待确认清单' },
        { name: 'materials_search', desc: '资料检索：关键词 / AI 分类 / 类型 / 标签（摘要级）' },
        { name: 'materials_get', desc: '按 id 读资料详情，含已存全文——AI 可直接阅读原文' },
        { name: 'materials_recent', desc: '最近入库资料 + 类型计数' },
    ]

    const refreshStatus = async (): Promise<void> => {
        if (!loggedIn) {
            setTokenActive(false)
            return
        }
        if (isMock()) return
        try {
            const status = await apiCall<{ active: boolean }>(cfg, '/auth/mcp-token')
            setTokenActive(status.active)
        } catch {
            setTokenActive(false)
        }
    }

    const refreshPending = async (): Promise<void> => {
        try {
            const data = await apiCall<{ items: PendingDelete[]; total: number }>(cfg, '/mcp/pending-deletes')
            setPending(data.items ?? [])
            setPendingPage(1)
        } catch {
            setPending([])
        }
    }

    useEffect(() => {
        void refreshStatus()
        void refreshPending()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [cfg.token, cfg.serverUrl])

    const issueToken = async (): Promise<void> => {
        setBusy(true)
        try {
            if (isMock()) {
                setMcpToken('mock-mcp-token')
                setTokenActive(true)
                toast.ok('已签发 MCP 令牌（演示）')
                return
            }
            const issued = await apiCall<{ token: string }>(cfg, '/auth/mcp-token', { method: 'POST' })
            setMcpToken(issued.token)
            setTokenActive(true)
            toast.ok('已签发 MCP 令牌，请立即复制配置；原值只显示这一次')
        } catch {
            toast.err('签发失败，请重试')
        } finally {
            setBusy(false)
        }
    }

    const revokeToken = async (): Promise<void> => {
        setBusy(true)
        try {
            if (isMock()) {
                setMcpToken('')
                setTokenActive(false)
                toast.ok('已撤销 MCP 令牌（演示）')
                return
            }
            await apiCall(cfg, '/auth/mcp-token', { method: 'DELETE' })
            setMcpToken('')
            setTokenActive(false)
            toast.ok('已撤销 MCP 令牌')
        } catch {
            toast.err('撤销失败，请重试')
        } finally {
            setBusy(false)
        }
    }

    const confirmDelete = async (id: string): Promise<void> => {
        setPendingBusy(true)
        try {
            await apiCall(cfg, `/mcp/pending-deletes/${id}/confirm`, { method: 'POST' })
            toast.ok('已删除')
            await refreshPending()
        } catch {
            toast.err('确认删除失败，请重试')
        } finally {
            setPendingBusy(false)
        }
    }

    const dismissDelete = async (id: string): Promise<void> => {
        setPendingBusy(true)
        try {
            await apiCall(cfg, `/mcp/pending-deletes/${id}/dismiss`, { method: 'POST' })
            toast.ok('已取消这条删除建议')
            await refreshPending()
        } catch {
            toast.err('取消失败，请重试')
        } finally {
            setPendingBusy(false)
        }
    }

    const pendingPages = Math.max(1, Math.ceil(pending.length / PENDING_PAGE_SIZE))
    const pendingCurrent = Math.min(pendingPage, pendingPages)
    const pendingSlice = pending.slice((pendingCurrent - 1) * PENDING_PAGE_SIZE, pendingCurrent * PENDING_PAGE_SIZE)

    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                书签库与资料库对 AI 工具开放：Claude、Cursor 等通过 MCP（Model Context Protocol）查看目录、列出书签、检索、改、移、收藏并阅读已存全文。
                删除只会生成待确认清单，须在本页确认后才会执行。浏览器收藏夹是否跟着变，取决于是否开启双向同步。
            </p>

            <div>
                <SectionTitle>端点</SectionTitle>
                <div className="bg-muted/60 flex items-center gap-2 rounded-xl px-3 py-2.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-xs">{endpoint}</code>
                    <Button variant="ghost" size="sm" onClick={() => copy(endpoint, '端点地址')}>
                        <Copy className="size-3.5" /> 复制
                    </Button>
                </div>
            </div>

            <div>
                <SectionTitle>可用工具</SectionTitle>
                <ul className="divide-y divide-border/40">
                    {tools.map(t => (
                        <li key={t.name} className="py-2 text-[13px]">
                            <code className="font-mono font-medium">{t.name}</code>
                            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{t.desc}</p>
                        </li>
                    ))}
                </ul>
            </div>

            <div>
                <SectionTitle>待确认删除</SectionTitle>
                <p className="text-muted-foreground mb-2 text-[13px] leading-relaxed">
                    AI 通过 MCP 提出的删除建议会出现在这里。确认后才真正删除；取消后数据保持不变。
                </p>
                {pending.length === 0 ? (
                    <p className="text-muted-foreground text-[13px]">目前没有待确认的删除建议。</p>
                ) : (
                    <>
                        <ul>
                            {pendingSlice.map((item, index) => (
                                <li key={item.id}>
                                    {index > 0 ? <div className="bg-border/40 mx-2 h-px" /> : null}
                                    <div className="data-row flex items-center gap-3 rounded-lg px-2 py-2.5">
                                        <div className="min-w-0 flex-1">
                                            <p className="truncate text-[13px] font-medium">{item.title}</p>
                                            <p className="text-muted-foreground mt-0.5 truncate text-xs">
                                                {item.kind === 'folder'
                                                    ? `目录 · ${item.bookmark_count} 条书签`
                                                    : (item.url ?? '书签')}
                                                {item.folder_path.length > 0 ? ` · ${item.folder_path.join(' / ')}` : ''}
                                            </p>
                                        </div>
                                        <Button
                                            variant="outline"
                                            size="xs"
                                            disabled={pendingBusy}
                                            onClick={() => void confirmDelete(item.id)}
                                        >
                                            确认删除
                                        </Button>
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={pendingBusy}
                                            onClick={() => void dismissDelete(item.id)}
                                        >
                                            取消
                                        </Button>
                                    </div>
                                </li>
                            ))}
                        </ul>
                        <NumberedPagination
                            page={pendingCurrent}
                            total={pending.length}
                            pageSize={PENDING_PAGE_SIZE}
                            onPageChange={setPendingPage}
                            disabled={pendingBusy}
                            label="待确认删除分页"
                        />
                    </>
                )}
            </div>

            <div>
                <SectionTitle>鉴权</SectionTitle>
                <div className="bg-muted/60 space-y-3 rounded-xl px-3 py-2.5 text-[13px] leading-relaxed">
                    {loggedIn ? (
                        <>
                            <p>
                                请签发专用 MCP 令牌，填进客户端的
                                <code className="font-mono"> Authorization: Bearer &lt;令牌&gt;</code>
                                。该令牌长期有效，且只能访问 MCP 端点。登录会话令牌仍可调用 MCP，但会随会话过期。
                            </p>
                            <p className="text-muted-foreground">
                                {tokenActive
                                    ? mcpToken
                                        ? '新令牌已生成，原值只显示这一次，请立即复制下方配置。'
                                        : '已有一枚有效 MCP 令牌。重新签发会使旧令牌立即失效。'
                                    : '尚未签发 MCP 令牌。'}
                            </p>
                            {mcpToken ? (
                                <code className="block truncate font-mono text-xs">{mcpToken}</code>
                            ) : null}
                            <div className="flex flex-wrap gap-2">
                                <Button variant="outline" size="sm" disabled={busy} onClick={() => void issueToken()}>
                                    {tokenActive ? '重新签发' : '签发 MCP 令牌'}
                                </Button>
                                {tokenActive ? (
                                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void revokeToken()}>
                                        撤销
                                    </Button>
                                ) : null}
                            </div>
                        </>
                    ) : (
                        <>
                            <p>需要鉴权时，请先登录管理台，再签发专用 MCP 令牌。</p>
                            <p className="text-muted-foreground mt-1.5">
                                服务端未设置密码（纯内网本地使用）时无需鉴权，直接连接；公网暴露务必设置密码。
                            </p>
                        </>
                    )}
                </div>
            </div>

            <div>
                <SectionTitle>接入步骤（Claude / Cursor）</SectionTitle>
                <ol className="text-muted-foreground list-decimal space-y-1.5 pl-5 text-[13px] leading-relaxed">
                    <li>登录后签发 MCP 令牌。</li>
                    <li>复制下方接入配置示例（或端点地址）。</li>
                    <li>在客户端的 MCP 连接器（自定义连接器 / mcpServers）里粘贴为 URL。</li>
                    <li>
                        {mcpToken
                            ? '示例已包含刚签发的 MCP 令牌，粘贴即用。'
                            : '若示例未含令牌，请添加请求头 Authorization: Bearer <MCP 令牌>。'}
                    </li>
                </ol>
                <Button variant="outline" size="sm" className="mt-3" onClick={() => copy(example, '接入配置')}>
                    复制接入配置示例
                </Button>
            </div>

            <p className="text-muted-foreground text-[11px]">
                隐私说明：隐私域名与私密书签在资料层不存在，MCP 侧天然零暴露。
            </p>
        </div>
    )
}
