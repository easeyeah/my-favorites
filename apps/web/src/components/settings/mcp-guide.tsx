import { useRoute } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { MCP_TOOL_GROUPS } from '@/lib/mcp-guide'

/** 管理台内 MCP 介绍：能力说明、安全边界与工具清单。接入动作留在 MCP 接入页。 */
export function McpGuide() {
    const { go } = useRoute()

    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                藏舟通过 MCP（Model Context Protocol）把书签库和资料库交给 Claude、Cursor 等 AI 客户端使用。
                接入请回到
                <button
                    type="button"
                    className="text-primary mx-1 hover:underline"
                    onClick={() => go('capabilities', undefined, 'mcp')}
                >
                    MCP 接入
                </button>
                签发令牌并复制配置。客户端连上后会自己发现工具，不必在对话里点名工具名。
            </p>

            <div>
                <SectionTitle>能做什么</SectionTitle>
                <ul className="text-muted-foreground list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed">
                    <li>查看目录、列出书签、看最近收藏，并了解浏览器同步是否开启。</li>
                    <li>按关键词检索书签或资料，需要时阅读已存全文。</li>
                    <li>代为收藏网址，改标题、备注或目录，并新建、重命名、搬动目录。</li>
                    <li>把点名的书签转入资料库，并导出资料 Markdown。</li>
                    <li>提出删除建议；只有你在对话里确认后才会真正删除。</li>
                </ul>
            </div>

            <div>
                <SectionTitle>使用时要注意</SectionTitle>
                <ul className="text-muted-foreground list-disc space-y-1.5 pl-5 text-[13px] leading-relaxed">
                    <li>私密书签和隐私域名内容对 MCP 不可见，也不能被改、移或列入删除建议。</li>
                    <li>删除永不自动执行。AI 须先列出将删内容，得到你本轮明确确认后再执行。</li>
                    <li>收藏、改、移、建目录会写入版本历史，可在书签库撤销。</li>
                    <li>浏览器收藏夹是否跟着变，取决于是否开启双向同步。</li>
                    <li>专用 MCP 令牌长期有效，且只能访问 MCP 端点。请妥善保管，不要写进公开仓库。</li>
                </ul>
            </div>

            {MCP_TOOL_GROUPS.map(group => (
                <div key={group.title}>
                    <SectionTitle>{group.title}</SectionTitle>
                    <p className="settings-help mb-2">{group.summary}</p>
                    <ul className="divide-y divide-border/40">
                        {group.tools.map(tool => (
                            <li key={tool.name} className="py-2.5 text-sm">
                                <code className="font-mono font-medium">{tool.name}</code>
                                <p className="settings-help mt-0.5">{tool.desc}</p>
                            </li>
                        ))}
                    </ul>
                </div>
            ))}
        </div>
    )
}
