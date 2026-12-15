/**
 * 设置：一级入口列表 + 二级页面（#settings/<sub>）。
 * D67：连接类配置收敛到插件 options「服务」分区——管理台是服务端托管的页面，
 * 天然"已在服务端"，只保留账号安全（改密码/令牌/退出）与运行时偏好。
 * D191：原「高级」组（功能模块 / AI / MCP / Webhook）迁到顶栏「能力」独立入口；
 * 本组只留常用 / 内容与隐私 / 管理。旧高级深链在此 replace 到 #capabilities/<sub>。
 */
import { Fragment, useEffect, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import {
    Bell,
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
} from 'lucide-react'
import { PageScroll } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { SystemAdminCard } from '@/pages/system-admin'
import { OrganizeRulesCard } from '@/components/settings/organize-rules-card'
import { NotifyCard } from '@/components/settings/notify-card'
import { AccountCard } from '@/components/settings/account-card'
import { PrivacyCard } from '@/components/settings/privacy-card'
import { SensitiveCard } from '@/components/settings/sensitive-card'
import { DataCard } from '@/components/settings/data-card'
import { AuditCard } from '@/components/settings/audit-card'
import { MaterialPolicyCard } from '@/components/settings/material-policy-card'
import { CaptureCard } from '@/components/settings/capture-card'
import { CAPABILITY_SUBS } from '@/pages/capabilities'

type SectionGroup = '常用' | '内容与隐私' | '管理'

/** 组顺序即导航顺序；组内条目按此清单排列 */
const SECTION_GROUPS: Array<{ label: SectionGroup; subs: string[] }> = [
    { label: '常用', subs: ['account', 'notify', 'organize-rules', 'data'] },
    { label: '内容与隐私', subs: ['materials', 'capture', 'privacy', 'sensitive'] },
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

    // D191：旧「高级」深链迁到能力页（书签/文档/E2E 存量 URL 不失效）
    useEffect(() => {
        if (sub && (CAPABILITY_SUBS as readonly string[]).includes(sub)) {
            location.replace(`#capabilities/${sub}`)
        }
    }, [sub])

    const sections = SECTIONS.filter(s => (!s.adminOnly || currentUser?.isAdmin) && s.group !== undefined)
    const active = sections.some(s => s.sub === sub) ? (sub as string) : sections[0]!.sub
    const activeDef = sections.find(s => s.sub === active)!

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

    // 迁移中的旧深链：先别闪设置首分区，等 replace 完成
    if (sub && (CAPABILITY_SUBS as readonly string[]).includes(sub)) {
        return (
            <PageScroll>
                <p className="text-muted-foreground text-sm">正在前往能力…</p>
            </PageScroll>
        )
    }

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
                        <Fragment key={g.label}>
                            <p className="text-muted-foreground/70 mt-1 w-full text-[11px] font-medium tracking-wide">
                                {g.label}
                            </p>
                            {g.items.map(s => (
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
                        </Fragment>
                    ))}
                </div>

                <div className="min-w-0">
                    <h2 className="mb-4 text-sm font-semibold">{activeDef.title}</h2>
                    {activeDef.content()}
                </div>
            </div>
        </PageScroll>
    )
}
