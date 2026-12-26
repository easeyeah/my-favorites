import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { apiCall } from '@/lib/api'
import { MCP_GUIDE_SUB } from '@/lib/mcp-guide'
import { isMock } from '@/lib/mock'

/** D64/D143/D237/D240/D250/D251/D270 MCP 接入：端点、专用令牌与配置示例。工具说明见介绍页。 */
export function McpCard() {
    const { cfg } = useShell()
    const { go } = useRoute()
    const endpoint = `${cfg.serverUrl.replace(/\/$/, '')}/api/v1/mcp`
    const loggedIn = !!cfg.token || isMock()
    const [mcpToken, setMcpToken] = useState('')
    const [tokenActive, setTokenActive] = useState(false)
    const [busy, setBusy] = useState(false)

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

    useEffect(() => {
        void refreshStatus()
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

    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                书签库与资料库对 AI 工具开放：Claude、Cursor 等通过 MCP 使用收藏夹。
                删除须在 AI 对话中确认后才会执行。浏览器收藏夹是否跟着变，取决于是否开启双向同步。
            </p>
            <button
                type="button"
                className="text-primary text-[13px] hover:underline"
                onClick={() => go('capabilities', undefined, MCP_GUIDE_SUB)}
            >
                查看 MCP 介绍
            </button>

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

            <p className="settings-help">
                隐私说明：隐私域名与私密书签在资料层不存在，MCP 侧天然零暴露。
            </p>
        </div>
    )
}
