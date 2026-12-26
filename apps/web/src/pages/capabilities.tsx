import { DEPLOYMENT_PRESENTATION } from '@mf/shared'
import { deriveAuthCapabilities } from '@/lib/capabilities'
/**
 * 能力：顶栏右侧独立入口（D191），与「设置」并列。
 * 承接原设置「高级」组——功能模块 / AI / MCP / Webhook 是产品能力接线，不是账号偏好。
 * hash：#capabilities/<sub>；左栏两组常显（AI / 集成），无折叠。
 */
import { useEffect, type ReactNode } from 'react'
import { Bot, ChartColumn, Database, Share2, Sparkles, Webhook } from 'lucide-react'
import { PageHeader, PageScroll } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { ModulesCard } from '@/components/settings/modules-card'
import { LearningCard } from '@/components/settings/learning-card'
import { ProvidersCard } from '@/components/settings/providers-card'
import { WebhooksCard } from '@/components/settings/webhooks-card'
import { McpCard } from '@/components/settings/mcp-card'
import { McpGuide } from '@/components/settings/mcp-guide'
import { AiUsageCard } from '@/components/settings/ai-usage-card'
import { CaptureCard } from '@/components/settings/capture-card'
import { MCP_GUIDE_SUB } from '@/lib/mcp-guide'

type SectionGroup = 'AI' | '集成'

const SECTION_GROUPS: Array<{ label: SectionGroup; subs: string[] }> = [
    { label: 'AI', subs: ['modules', 'ai', 'learning', 'usage'] },
    { label: '集成', subs: ['capture', 'mcp', 'webhooks'] },
]

/** 旧设置深链迁移表——Settings 页据此 replace 到本页（usage 仅能力页新生，不在此表） */
export const CAPABILITY_SUBS = ['modules', 'ai', 'learning', 'usage', 'capture', 'mcp', 'webhooks'] as const
export type CapabilitySub = (typeof CAPABILITY_SUBS)[number]

const SECTIONS: Array<{
    sub: CapabilitySub
    icon: ReactNode
    title: string
    desc: string
    content: () => ReactNode
    group: SectionGroup
}> = [
    {
        sub: 'modules',
        icon: <Sparkles className="size-4" />,
        title: '功能模块',
        desc: '导航站 / AI 接入 / 知识库导出的开关（收纳盒与整理随书签库内置）',
        content: () => <ModulesCard />,
        group: 'AI',
    },
    {
        sub: 'ai',
        icon: <Database className="size-4" />,
        title: 'AI 模型',
        desc: 'BYOK 供应商，驱动整理与摘要',
        content: () => <ProvidersCard />,
        group: 'AI',
    },
    {
        sub: 'learning',
        icon: <Sparkles className="size-4" />,
        title: 'AI 学习',
        desc: 'AI 会从你的分类操作中了解书签整理习惯',
        content: () => <LearningCard />,
        group: 'AI',
    },
    {
        sub: 'usage',
        icon: <ChartColumn className="size-4" />,
        title: '用量报表',
        desc: '调用次数、token 与按模型自动估价（D192）',
        content: () => <AiUsageCard />,
        group: 'AI',
    },
    {
        sub: 'capture',
        icon: <Share2 className="size-4" />,
        title: '捕获通道',
        desc: '不用扩展也能把网页链接送进收藏库',
        content: () => <CaptureCard />,
        group: '集成',
    },
    {
        sub: 'mcp',
        icon: <Bot className="size-4" />,
        title: 'MCP 接入',
        desc: 'AI 工具使用收藏夹：Claude / Cursor 查看目录、检索、收藏与阅读全文',
        content: () => <McpCard />,
        group: '集成',
    },
    {
        sub: 'webhooks',
        icon: <Webhook className="size-4" />,
        title: '集成与自动化',
        desc: '出站 Webhook：收藏动作触发外部工具',
        content: () => <WebhooksCard />,
        group: '集成',
    },
]

export function Capabilities() {
    const { sub, go } = useRoute()
    const { deployment, currentUser } = useShell()
    const caps = deriveAuthCapabilities(currentUser)
    const isMcpGuide = sub === MCP_GUIDE_SUB
    const active = isMcpGuide ? 'mcp' : SECTIONS.some(s => s.sub === sub) ? (sub as CapabilitySub) : SECTIONS[0]!.sub
    const activeDef = SECTIONS.find(s => s.sub === active)!

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active, isMcpGuide])

    const byGroup = (label: SectionGroup) => SECTIONS.filter(s => s.group === label)
    const groups = SECTION_GROUPS.map(g => ({ ...g, items: byGroup(g.label) }))

    return (
        <PageScroll>
            <PageHeader
                icon={<Sparkles className="size-4" />}
                title="能力"
                sub={deployment ? `${DEPLOYMENT_PRESENTATION[deployment].label} · 模块开关、AI 模型与集成` : '模块开关、AI 模型与集成'}
            />

            <div className="settings-layout">
                <aside>
                    <nav aria-label="能力分类" className="space-y-3 md:sticky md:top-24">
                        {groups.map(g => (
                            <div key={g.label}>
                                <p className="mb-1 text-xs font-medium text-muted-foreground md:px-2.5">{g.label}</p>
                                <div className="settings-nav">
                                    {g.items.map(s => (
                                        <button
                                            key={s.sub}
                                            aria-current={active === s.sub ? 'page' : undefined}
                                            onClick={() => go('capabilities', undefined, s.sub)}
                                            className="settings-nav-item"
                                        >
                                            <span className="hidden shrink-0 md:inline-flex">{s.icon}</span>
                                            {s.title}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </nav>
                </aside>

                <section aria-labelledby="capabilities-subtitle" className="settings-panel min-w-0 text-sm">
                    <h3 id="capabilities-subtitle" className="settings-page-title">
                        {isMcpGuide ? 'MCP 介绍' : activeDef.title}
                    </h3>
                    {isMcpGuide ? (
                        <p className="settings-help mb-4">
                            <button
                                type="button"
                                className="text-primary hover:underline"
                                onClick={() => go('capabilities', undefined, 'mcp')}
                            >
                                返回 MCP 接入
                            </button>
                        </p>
                    ) : null}
                    {active === 'ai' && deployment && (
                        <p className="settings-help mb-4">
                            {deployment === 'cloud' && !caps.officialAi
                                ? '可以配置自备模型。'
                                : DEPLOYMENT_PRESENTATION[deployment].models}
                            {caps.viewSubscription && (
                                <> <a href="#account/services" className="text-primary hover:underline">查看云服务</a></>
                            )}
                        </p>
                    )}
                    {isMcpGuide ? <McpGuide /> : activeDef.content()}
                </section>
            </div>
        </PageScroll>
    )
}
