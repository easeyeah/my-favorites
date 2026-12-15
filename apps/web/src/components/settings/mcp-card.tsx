import { Copy } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'

/** D64/D143 MCP 接入介绍：书签库与资料库对 AI 工具开放（端点 + 六工具 + 鉴权 + 连接器配置） */
export function McpCard() {
    const { cfg } = useShell()
    const endpoint = `${cfg.serverUrl.replace(/\/$/, '')}/api/v1/mcp`
    // 已登录时示例直接带真实令牌（自建单管理员场景，免手工替换）；未登录用占位符并指路
    const token = cfg.token ?? ''
    const example = JSON.stringify(
        { url: endpoint, headers: token ? { Authorization: `Bearer ${token}` } : {} },
        null,
        2,
    )
    const copy = (text: string, label: string): void => {
        void navigator.clipboard
            .writeText(text)
            .then(() => toast.ok(token ? `${label}已复制（含令牌，请妥善保管）` : `${label}已复制`))
            .catch(() => toast.err('复制失败'))
    }
    const tools: Array<{ name: string; desc: string }> = [
        { name: 'bookmarks_search', desc: '书签检索：关键词 / 目录（含子树）/ 状态，返回摘要级元数据' },
        { name: 'bookmarks_get', desc: '按 id 读书签详情与已存全文' },
        { name: 'bookmarks_add', desc: 'AI 替你收藏：URL 必填，目录可空（落收纳盒自动归位）' },
        { name: 'materials_search', desc: '资料检索：关键词 / AI 分类 / 类型 / 标签（摘要级）' },
        { name: 'materials_get', desc: '按 id 读资料详情，含已存全文——AI 可直接阅读原文' },
        { name: 'materials_recent', desc: '最近入库 + 类型计数（「最近收藏了什么」类询问）' },
    ]
    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                书签库与资料库对 AI 工具开放：Claude、Cursor 等通过 MCP（Model Context Protocol）检索、收藏并阅读已存全文。AI
                是收藏库的一等消费者。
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
                <SectionTitle>鉴权</SectionTitle>
                <div className="bg-muted/60 rounded-xl px-3 py-2.5 text-[13px] leading-relaxed">
                    {token ? (
                        <p>
                            无需单独的 API Key——MCP 与管理台登录同源，使用
                            <code className="font-mono"> Authorization: Bearer &lt;令牌&gt;</code>
                            （下方配置示例已包含当前登录令牌，含敏感信息请妥善保管、不要外发）。
                        </p>
                    ) : (
                        <>
                            <p>
                                服务端设置了管理员密码（或已完成首启设置）时，MCP 需要 Bearer
                                令牌——与管理台登录同源，无需单独的 API Key。登录管理台后复制下方示例并替换
                                <code className="font-mono"> &lt;令牌&gt;</code>{' '}
                                占位符（扩展端可在插件设置页登录后获取）。
                            </p>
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
                    <li>复制下方接入配置示例（或端点地址）。</li>
                    <li>在客户端的 MCP 连接器（自定义连接器 / mcpServers）里粘贴为 URL。</li>
                    <li>
                        {token
                            ? '示例已包含当前登录令牌，粘贴即用。'
                            : '添加请求头 Authorization: Bearer <令牌>（按「鉴权」指引签发/替换）。'}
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
