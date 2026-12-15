/**
 * 设置：一级入口列表 + 二级页面（#settings/<sub>）。
 * D67：连接类配置收敛到插件 options「服务」分区——管理台是服务端托管的页面，
 * 天然"已在服务端"，只保留账号安全（改密码/令牌/退出）与运行时偏好。
 * G（信息一致性）：分区按用途分四组（常用 / 内容与隐私 / 高级 / 管理）——15 个平铺入口
 * 顺序即找路的全部成本；「高级」组默认收起，hash 深链直达子项时自动展开。
 */
import { Fragment, useEffect, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import {
    Bell,
    Bot,
    ChevronDown,
    ChevronRight,
    Database,
    Download,
    KeyRound,
    Library,
    ScrollText,
    Settings as SettingsIcon,
    Share2,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    UsersRound,
    Webhook,
} from 'lucide-react'
import { PageScroll } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { SystemAdminCard } from '@/pages/system-admin'
import { ModulesCard } from '@/components/settings/modules-card'
import { LearningCard } from '@/components/settings/learning-card'
import { OrganizeRulesCard } from '@/components/settings/organize-rules-card'
import { NotifyCard } from '@/components/settings/notify-card'
import { AccountCard } from '@/components/settings/account-card'
import { ProvidersCard } from '@/components/settings/providers-card'
import { WebhooksCard } from '@/components/settings/webhooks-card'
import { PrivacyCard } from '@/components/settings/privacy-card'
import { SensitiveCard } from '@/components/settings/sensitive-card'
import { DataCard } from '@/components/settings/data-card'
import { AuditCard } from '@/components/settings/audit-card'
import { MaterialPolicyCard } from '@/components/settings/material-policy-card'
import { McpCard } from '@/components/settings/mcp-card'
import { CaptureCard } from '@/components/settings/capture-card'

type SectionGroup = '常用' | '内容与隐私' | '高级' | '管理'

/** 组顺序即导航顺序；组内条目按此清单排列，SECTIONS 里多余的 sub 不会被任何组引用（防串号） */
const SECTION_GROUPS: Array<{ label: SectionGroup; subs: string[]; collapsible?: boolean }> = [
    { label: '常用', subs: ['account', 'notify', 'organize-rules', 'data'] },
    { label: '内容与隐私', subs: ['materials', 'capture', 'privacy', 'sensitive'] },
    { label: '高级', subs: ['modules', 'ai', 'learning', 'mcp', 'webhooks'], collapsible: true },
    { label: '管理', subs: ['system', 'audit'] },
]

const SECTIONS: Array<{
    sub: string
    icon: ReactNode
    title: string
    desc: string
    content: () => ReactNode
    adminOnly?: boolean
    group: SectionGroup
}> = [
    {
        sub: 'system',
        icon: <UsersRound className="size-4" />,
        title: '系统管理',
        desc: '开放注册 / 用户与权限 / 按用户导出',
        content: () => <SystemAdminCard />,
        adminOnly: true,
        group: '管理',
    },
    {
        sub: 'account',
        icon: <KeyRound className="size-4" />,
        title: '账号与安全',
        desc: '修改密码 / 令牌管理 / 退出登录（D67）',
        content: () => <AccountCard />,
        group: '常用',
    },
    {
        sub: 'notify',
        icon: <Bell className="size-4" />,
        title: '通知偏好',
        desc: '统一设置管理台整理提示与扩展归位角标',
        content: () => <NotifyCard />,
        group: '常用',
    },
    {
        sub: 'organize-rules',
        icon: <Sparkles className="size-4" />,
        title: '整理偏好',
        desc: 'AI 记住的整理规则，可查看 / 删除（原型 12）',
        content: () => <OrganizeRulesCard />,
        group: '常用',
    },
    {
        sub: 'data',
        icon: <Download className="size-4" />,
        title: '数据',
        desc: 'JSON / HTML 导入导出，随时带走',
        content: () => <DataCard />,
        group: '常用',
    },
    {
        sub: 'materials',
        icon: <Library className="size-4" />,
        title: '资料库',
        desc: '转资料后书签处理：默认移出书签库，可改为保留（D101）',
        content: () => <MaterialPolicyCard />,
        group: '内容与隐私',
    },
    {
        sub: 'capture',
        icon: <Share2 className="size-4" />,
        title: '捕获通道',
        desc: '书签栏按钮 / 手机系统分享 / 安装为应用（D143，无需扩展）',
        content: () => <CaptureCard />,
        group: '内容与隐私',
    },
    {
        sub: 'privacy',
        icon: <ShieldCheck className="size-4" />,
        title: '隐私保护',
        desc: '域名清单：不抓取、不送 AI、不出站',
        content: () => <PrivacyCard />,
        group: '内容与隐私',
    },
    {
        sub: 'sensitive',
        icon: <ShieldAlert className="size-4" />,
        title: '敏感内容',
        desc: '词表 + 漏判体检：命中即不进 AI（D123）',
        content: () => <SensitiveCard />,
        group: '内容与隐私',
    },
    {
        sub: 'modules',
        icon: <Sparkles className="size-4" />,
        title: '功能模块',
        desc: '导航站 / AI 接入 / 知识库导出的开关（收纳盒与整理随书签库内置）',
        content: () => <ModulesCard />,
        group: '高级',
    },
    {
        sub: 'ai',
        icon: <Database className="size-4" />,
        title: 'AI 模型',
        desc: 'BYOK 供应商，驱动整理与摘要',
        content: () => <ProvidersCard />,
        group: '高级',
    },
    {
        sub: 'learning',
        icon: <Sparkles className="size-4" />,
        title: 'AI 学习',
        desc: '私有分类记忆、模型版本与新分类候选（D129）',
        content: () => <LearningCard />,
        group: '高级',
    },
    {
        sub: 'mcp',
        icon: <Bot className="size-4" />,
        title: 'MCP 接入',
        desc: 'AI 工具读写书签与资料：Claude / Cursor 检索、收藏与阅读全文（D64/D143）',
        content: () => <McpCard />,
        group: '高级',
    },
    {
        sub: 'webhooks',
        icon: <Webhook className="size-4" />,
        title: '集成与自动化',
        desc: '出站 Webhook：收藏动作触发外部工具',
        content: () => <WebhooksCard />,
        group: '高级',
    },
    {
        sub: 'audit',
        icon: <ScrollText className="size-4" />,
        title: '操作日志',
        desc: '账号安全、配置、发布与系统管理记录',
        content: () => <AuditCard />,
        group: '管理',
    },
]

export function Settings() {
    const { sub, go } = useRoute()
    const { cfg, serverInfo, currentUser } = useShell()
    const sections = SECTIONS.filter(s => (!s.adminOnly || currentUser?.isAdmin) && s.group !== undefined)
    const active = sections.some(s => s.sub === sub) ? (sub as string) : sections[0]!.sub
    const activeDef = sections.find(s => s.sub === active)!

    // 「高级」组默认收起；hash 深链 / 前进后退落到组内子项时自动展开（点击组头手动开合）
    const [advancedOpen, setAdvancedOpen] = useState(() => activeDef.group === '高级')
    useEffect(() => {
        if (activeDef.group === '高级') setAdvancedOpen(true)
    }, [activeDef])

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active])

    const byGroup = (label: SectionGroup) => sections.filter(s => s.group === label)
    const groups = SECTION_GROUPS.map(g => ({ ...g, items: byGroup(g.label) })).filter(g => g.items.length > 0)

    const renderSectionButton = (s: (typeof sections)[number]) => (
        <button
            key={s.sub}
            onClick={() => go('settings', undefined, s.sub)}
            className={cn(
                'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition-colors',
                active === s.sub
                    ? 'bg-accent font-medium text-foreground'
                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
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
                    <SettingsIcon className="size-4" /> 设置
                </h2>
                <p className="text-muted-foreground mt-1 text-[13px]">
                    {serverInfo ? `${cfg.serverUrl} · ${serverInfo.form} · v${serverInfo.version}` : cfg.serverUrl}
                </p>
            </header>

            <div className="grid grid-cols-1 gap-5 md:grid-cols-[200px_1fr]">
                {/* 左：分区子导航（按组分层；「高级」默认收起） */}
                <aside className="hidden md:block">
                    <div className="md:sticky md:top-24 space-y-0.5">
                        {groups.map((g, gi) => (
                            <div key={g.label} className={cn(gi > 0 && 'mt-3')}>
                                {g.collapsible ? (
                                    <>
                                        <button
                                            onClick={() => setAdvancedOpen(o => !o)}
                                            aria-expanded={advancedOpen}
                                            className="text-muted-foreground/70 hover:text-foreground flex w-full items-center gap-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium tracking-wide transition-colors"
                                        >
                                            {advancedOpen ? (
                                                <ChevronDown className="size-3" />
                                            ) : (
                                                <ChevronRight className="size-3" />
                                            )}
                                            {g.label}
                                        </button>
                                        {/* 收起必须真正隐藏（R3 复审）：深链/前进后退由上方 effect 自动展开，
                                            用户主动折叠后即使当前分区在本组内也保持隐藏 */}
                                        {advancedOpen && g.items.map(renderSectionButton)}
                                    </>
                                ) : (
                                    <>
                                        <p className="text-muted-foreground/70 px-2.5 py-1.5 text-[11px] font-medium tracking-wide">
                                            {g.label}
                                        </p>
                                        {g.items.map(renderSectionButton)}
                                    </>
                                )}
                            </div>
                        ))}
                    </div>
                </aside>

                {/* 移动端分区（R5 复审：与桌面同构按组分层，「高级」同样默认收起——窄屏不丢失入口也不平铺噪音） */}
                <div className="flex flex-wrap items-center gap-1.5 md:hidden">
                    {groups.map(g => (
                        <Fragment key={g.label}>
                            <p className="text-muted-foreground/70 mt-1 w-full text-[11px] font-medium tracking-wide">
                                {g.label}
                            </p>
                            {g.collapsible ? (
                                <>
                                    <button
                                        onClick={() => setAdvancedOpen(o => !o)}
                                        aria-expanded={advancedOpen}
                                        className={cn(
                                            'inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs transition-colors',
                                            advancedOpen
                                                ? 'bg-accent font-medium text-foreground'
                                                : 'bg-muted/70 text-muted-foreground',
                                        )}
                                    >
                                        {advancedOpen ? (
                                            <ChevronDown className="size-3" />
                                        ) : (
                                            <ChevronRight className="size-3" />
                                        )}
                                        展开「{g.label}」组（{g.items.length}）
                                    </button>
                                    {advancedOpen &&
                                        g.items.map(s => (
                                            <button
                                                key={s.sub}
                                                onClick={() => go('settings', undefined, s.sub)}
                                                className={cn(
                                                    'rounded-full px-2.5 py-1 text-xs transition-colors',
                                                    active === s.sub
                                                        ? 'bg-primary font-medium text-primary-foreground'
                                                        : 'bg-muted/70 text-muted-foreground',
                                                )}
                                            >
                                                {s.title}
                                            </button>
                                        ))}
                                </>
                            ) : (
                                g.items.map(s => (
                                    <button
                                        key={s.sub}
                                        onClick={() => go('settings', undefined, s.sub)}
                                        className={cn(
                                            'rounded-full px-2.5 py-1 text-xs transition-colors',
                                            active === s.sub
                                                ? 'bg-primary font-medium text-primary-foreground'
                                                : 'bg-muted/70 text-muted-foreground',
                                        )}
                                    >
                                        {s.title}
                                    </button>
                                ))
                            )}
                        </Fragment>
                    ))}
                </div>

                {/* 右：当前分区内容 */}
                <div className="min-w-0">
                    <h2 className="mb-4 text-sm font-semibold">{activeDef.title}</h2>
                    {activeDef.content()}
                </div>
            </div>
        </PageScroll>
    )
}
