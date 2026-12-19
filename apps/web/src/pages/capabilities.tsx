import { DEPLOYMENT_PRESENTATION } from '@mf/shared'
import { deriveAuthCapabilities } from '@/lib/capabilities'
/**
 * 能力：顶栏右侧独立入口（D191），与「设置」并列。
 * 承接原设置「高级」组——功能模块 / AI / MCP / Webhook 是产品能力接线，不是账号偏好。
 * hash：#capabilities/<sub>；左栏两组常显（AI / 集成），无折叠。
 */
import { useEffect, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { PanelsTopLeft, Bot, ChartColumn, Database, Sparkles, Webhook } from 'lucide-react'
import { PageScroll } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { NewtabCard } from '@/components/settings/newtab-card'
import { ModulesCard } from '@/components/settings/modules-card'
import { LearningCard } from '@/components/settings/learning-card'
import { ProvidersCard } from '@/components/settings/providers-card'
import { WebhooksCard } from '@/components/settings/webhooks-card'
import { McpCard } from '@/components/settings/mcp-card'
import { AiUsageCard } from '@/components/settings/ai-usage-card'

type SectionGroup = 'AI' | '集成'

const SECTION_GROUPS: Array<{ label: SectionGroup; subs: string[] }> = [
    { label: 'AI', subs: ['modules', 'ai', 'learning', 'usage'] },
    { label: '集成', subs: ['newtab', 'mcp', 'webhooks'] },
]

/** 旧设置深链迁移表——Settings 页据此 replace 到本页（usage 仅能力页新生，不在此表） */
export const CAPABILITY_SUBS = ['modules', 'ai', 'learning', 'mcp', 'webhooks', 'usage', 'newtab'] as const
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
        desc: '私有分类记忆、模型版本与新分类候选（D129）',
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
        sub: 'newtab',
        icon: <PanelsTopLeft className="size-4" />,
        title: '新标签页',
        desc: '预览起始页或下载独立扩展',
        content: () => <NewtabCard />,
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
    const active = SECTIONS.some(s => s.sub === sub) ? (sub as CapabilitySub) : SECTIONS[0]!.sub
    const activeDef = SECTIONS.find(s => s.sub === active)!

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active])

    const byGroup = (label: SectionGroup) => SECTIONS.filter(s => s.group === label)
    const groups = SECTION_GROUPS.map(g => ({ ...g, items: byGroup(g.label) }))

    const renderSectionButton = (s: (typeof SECTIONS)[number]) => (
        <button
            key={s.sub}
            aria-current={active === s.sub ? 'page' : undefined}
            onClick={() => go('capabilities', undefined, s.sub)}
            className={cn(
                'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] leading-6 transition-colors',
                active === s.sub
                    ? 'font-semibold text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
            )}
        >
            <span className="shrink-0">{s.icon}</span>
            <span className="min-w-0 flex-1 truncate text-left">{s.title}</span>
        </button>
    )

    return (
        <PageScroll>
            <header className="mb-5">
                <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight">
                    <Sparkles className="size-4" /> 能力
                </h2>
                <p className="text-muted-foreground mt-1 text-[13px]">
                    {deployment ? `${DEPLOYMENT_PRESENTATION[deployment].label} · 模块开关、AI 模型与集成` : '模块开关、AI 模型与集成'}
                </p>
            </header>

            <div className="settings-layout">
                <aside className="hidden md:block">
                    <div className="md:sticky md:top-24 space-y-0.5">
                        {groups.map((g, gi) => (
                            <div key={g.label} className={cn(gi > 0 && 'mt-3')}>
                                <p className="text-muted-foreground/70 px-2.5 py-1.5 text-[11px] font-medium tracking-wide">
                                    {g.label}
                                </p>
                                {g.items.map(renderSectionButton)}
                            </div>
                        ))}
                    </div>
                </aside>

                <div className="flex flex-wrap items-center gap-1.5 md:hidden">
                    {groups.map(g => (
                        <div key={g.label} className="contents">
                            <p className="text-muted-foreground/70 mt-1 w-full text-[11px] font-medium tracking-wide">
                                {g.label}
                            </p>
                            {g.items.map(s => (
                                <button
                                    key={s.sub}
                                    aria-current={active === s.sub ? 'page' : undefined}
                                    onClick={() => go('capabilities', undefined, s.sub)}
                                    className={cn(
                                        'rounded-full px-2.5 py-1 text-[13px] leading-6 transition-colors',
                                        active === s.sub
                                            ? 'font-semibold text-foreground'
                                            : 'text-muted-foreground hover:text-foreground',
                                    )}
                                >
                                    {s.title}
                                </button>
                            ))}
                        </div>
                    ))}
                </div>

                <div className="min-w-0">
                    <h3 className="settings-page-title">{activeDef.title}</h3>
                    {active === 'ai' && deployment && (
                        <p className="mb-4 text-xs text-muted-foreground">
                            {deployment === 'cloud' && !caps.officialAi
                                ? '可以配置自备模型。'
                                : DEPLOYMENT_PRESENTATION[deployment].models}
                            {caps.viewSubscription && (
                                <> <a href="#settings/account" className="text-primary hover:underline">查看 AI 点数</a></>
                            )}
                        </p>
                    )}
                    {activeDef.content()}
                </div>
            </div>
        </PageScroll>
    )
}
