import { deploymentLabel } from '@mf/shared'
import { BrowserCard } from '@/components/settings/browser-card'
/**
 * 设置：一级入口列表 + 二级页面（#settings/<sub>）。
 * D191：原「高级」组迁到顶栏「能力」。
 * D217/D218：撤出产品分析与系统管理/实例审计；仅常用 + 内容与隐私。
 */
import { useEffect, type ReactNode } from 'react'
import {
    Bell,
    Monitor,
    Download,
    Library,
    Settings as SettingsIcon,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
} from 'lucide-react'
import { PageHeader, PageScroll } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { OrganizeRulesCard } from '@/components/settings/organize-rules-card'
import { NotifyCard } from '@/components/settings/notify-card'
import { PrivacyCard } from '@/components/settings/privacy-card'
import { SensitiveCard } from '@/components/settings/sensitive-card'
import { DataCard } from '@/components/settings/data-card'
import { MaterialPolicyCard } from '@/components/settings/material-policy-card'
import { CAPABILITY_SUBS } from '@/pages/capabilities'
import { MCP_GUIDE_SUB } from '@/lib/mcp-guide'

type SectionGroup = '常用' | '内容与隐私'

const ACCOUNT_REDIRECTS = new Map([
    ['account', '#account'],
    ['account-sessions', '#account/sessions'],
    ['account-activity', '#account/activity'],
    ['analytics', '#account'],
    ['product-analytics', '#account'],
    ['system', '#account'],
    ['audit', '#account'],
])

const SECTIONS: Array<{
    sub: string
    icon: ReactNode
    title: string
    content: () => ReactNode
    group: SectionGroup
}> = [
    {
        sub: 'browser',
        icon: <Monitor className="size-4" />,
        title: '浏览器与同步',
        content: () => <BrowserCard />,
        group: '常用',
    },
    {
        sub: 'notify',
        icon: <Bell className="size-4" />,
        title: '通知偏好',
        content: () => <NotifyCard />,
        group: '常用',
    },
    {
        sub: 'organize-rules',
        icon: <Sparkles className="size-4" />,
        title: '整理偏好',
        content: () => <OrganizeRulesCard />,
        group: '常用',
    },
    {
        sub: 'data',
        icon: <Download className="size-4" />,
        title: '数据管理',
        content: () => <DataCard />,
        group: '常用',
    },
    {
        sub: 'materials',
        icon: <Library className="size-4" />,
        title: '资料库',
        content: () => <MaterialPolicyCard />,
        group: '内容与隐私',
    },
    {
        sub: 'privacy',
        icon: <ShieldCheck className="size-4" />,
        title: '隐私保护',
        content: () => <PrivacyCard />,
        group: '内容与隐私',
    },
    {
        sub: 'sensitive',
        icon: <ShieldAlert className="size-4" />,
        title: '敏感内容',
        content: () => <SensitiveCard />,
        group: '内容与隐私',
    },
]

export function Settings() {
    const { sub, go } = useRoute()
    const { cfg, serverInfo, deployment } = useShell()
    const accountRedirect = sub ? ACCOUNT_REDIRECTS.get(sub) : undefined

    // D191：旧「高级」深链迁到能力页
    useEffect(() => {
        if (sub && ((CAPABILITY_SUBS as readonly string[]).includes(sub) || sub === MCP_GUIDE_SUB)) {
            location.replace(`#capabilities/${sub}`)
        }
    }, [sub])

    useEffect(() => {
        if (accountRedirect) location.replace(accountRedirect)
    }, [accountRedirect])

    const activeDef = SECTIONS.find(section => section.sub === sub) ?? SECTIONS[0]!
    const active = activeDef.sub

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active])

    if (sub && (CAPABILITY_SUBS as readonly string[]).includes(sub)) {
        return (
            <PageScroll>
                <p className="text-muted-foreground text-sm">正在前往能力…</p>
            </PageScroll>
        )
    }
    if (accountRedirect) {
        return (
            <PageScroll>
                <p className="text-muted-foreground text-sm">正在前往用户中心…</p>
            </PageScroll>
        )
    }

    return (
        <PageScroll>
            <PageHeader
                icon={<SettingsIcon className="size-4" />}
                title="设置"
                sub={[deploymentLabel(deployment), cfg.serverUrl, serverInfo && `v${serverInfo.version}`].filter(Boolean).join(' · ')}
            />
            <div className="settings-layout">
                <aside>
                    <nav aria-label="设置分类" className="space-y-3 md:sticky md:top-24">
                        {(['常用', '内容与隐私'] as const).map(group => (
                            <div key={group}>
                                <p className="mb-1 text-xs font-medium text-muted-foreground md:px-2.5">{group}</p>
                                <div className="flex flex-wrap gap-1 md:flex-col">
                                    {SECTIONS.filter(section => section.group === group).map(section => (
                                        <button
                                            key={section.sub}
                                            aria-current={active === section.sub ? 'page' : undefined}
                                            onClick={() => go('settings', undefined, section.sub)}
                                            className="settings-nav-item"
                                        >
                                            <span className="hidden shrink-0 md:inline-flex">{section.icon}</span>
                                            {section.title}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        ))}
                    </nav>
                </aside>
                <section aria-labelledby="settings-subtitle" className="settings-panel min-w-0 text-sm">
                    <h3 id="settings-subtitle" className="settings-page-title">{activeDef.title}</h3>
                    {activeDef.content()}
                </section>
            </div>
        </PageScroll>
    )
}
