/**
 * 设置：一级入口列表 + 二级页面（#settings/<sub>）。
 * D67：连接类配置收敛到插件 options「服务」分区——管理台是服务端托管的页面，
 * 天然"已在服务端"，只保留账号安全（改密码/令牌/退出）与运行时偏好。
 */
import { useEffect, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Bell, Bot, Database, Download, KeyRound, Library, ScrollText, Settings as SettingsIcon, ShieldAlert, ShieldCheck, Sparkles, UsersRound, Webhook } from 'lucide-react'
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

const SECTIONS: Array<{
    sub: string
    icon: ReactNode
    title: string
    desc: string
    content: () => ReactNode
    adminOnly?: boolean
}> = [
    {
        sub: 'system',
        icon: <UsersRound className="size-4" />,
        title: '系统管理',
        desc: '开放注册 / 用户与权限 / 按用户导出',
        content: () => <SystemAdminCard />,
        adminOnly: true,
    },
    {
        sub: 'modules',
        icon: <Sparkles className="size-4" />,
        title: '功能模块',
        desc: '导航站 / AI 接入的开关（收纳盒与整理随书签库内置）',
        content: () => <ModulesCard />,
    },
    {
        sub: 'notify',
        icon: <Bell className="size-4" />,
        title: '通知偏好',
        desc: '统一设置管理台整理提示与扩展归位角标',
        content: () => <NotifyCard />,
    },
    {
        sub: 'organize-rules',
        icon: <Sparkles className="size-4" />,
        title: '整理偏好',
        desc: 'AI 记住的整理规则，可查看 / 删除（原型 12）',
        content: () => <OrganizeRulesCard />,
    },
    {
        sub: 'learning',
        icon: <Sparkles className="size-4" />,
        title: 'AI 学习',
        desc: '私有分类记忆、模型版本与新分类候选（D129）',
        content: () => <LearningCard />,
    },
    {
        sub: 'account',
        icon: <KeyRound className="size-4" />,
        title: '账号与安全',
        desc: '修改密码 / 令牌管理 / 退出登录（D67）',
        content: () => <AccountCard />,
    },
    {
        sub: 'ai',
        icon: <Database className="size-4" />,
        title: 'AI 模型',
        desc: 'BYOK 供应商，驱动整理与摘要',
        content: () => <ProvidersCard />,
    },
    {
        sub: 'mcp',
        icon: <Bot className="size-4" />,
        title: 'MCP 接入',
        desc: '资料库对 AI 工具开放：Claude / Cursor 检索与阅读全文（D64）',
        content: () => <McpCard />,
    },
    {
        sub: 'materials',
        icon: <Library className="size-4" />,
        title: '资料库',
        desc: '转资料后书签处理：默认移出书签库，可改为保留（D101）',
        content: () => <MaterialPolicyCard />,
    },
    {
        sub: 'privacy',
        icon: <ShieldCheck className="size-4" />,
        title: '隐私保护',
        desc: '域名清单：不抓取、不送 AI、不出站',
        content: () => <PrivacyCard />,
    },
    {
        sub: 'sensitive',
        icon: <ShieldAlert className="size-4" />,
        title: '敏感内容',
        desc: '词表 + 漏判体检：命中即不进 AI（D123）',
        content: () => <SensitiveCard />,
    },
    {
        sub: 'data',
        icon: <Download className="size-4" />,
        title: '数据',
        desc: 'JSON / HTML 导入导出，随时带走',
        content: () => <DataCard />,
    },
    {
        sub: 'webhooks',
        icon: <Webhook className="size-4" />,
        title: '集成与自动化',
        desc: '出站 Webhook：收藏动作触发外部工具',
        content: () => <WebhooksCard />,
    },
    {
        sub: 'audit',
        icon: <ScrollText className="size-4" />,
        title: '操作日志',
        desc: '账号安全、配置、发布与系统管理记录',
        content: () => <AuditCard />,
    },
]

export function Settings() {
    const { sub, go } = useRoute()
    const { cfg, serverInfo, currentUser } = useShell()
    const sections = SECTIONS.filter(s => !s.adminOnly || currentUser?.isAdmin)
    const active = sections.some(s => s.sub === sub) ? (sub as string) : sections[0]!.sub
    const activeDef = sections.find(s => s.sub === active)!

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active])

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
                {/* 左：分区子导航 */}
                <aside className="hidden md:block">
                    <div className="md:sticky md:top-24 space-y-0.5">
                        {sections.map(s => (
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
                        ))}
                    </div>
                </aside>

                {/* 移动端分区 chips */}
                <div className="flex flex-wrap items-center gap-1.5 md:hidden">
                    {sections.map(s => (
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
