import { useEffect, useRef } from 'react'
import { Cloud, KeyRound, Monitor, Receipt, ShieldCheck, ShieldUser, UserRound, UserRoundCog } from 'lucide-react'
import { useRoute, useShell } from '@/components/layout'
import { PageHeader, PageScroll } from '@/components/shared'
import { AccountCard, AccountCloudServices, AccountPassword, CloudAnalyticsConsent } from '@/components/settings/account-card'
import { AccountPayments } from '@/components/settings/account-payments'
import { AccountSessions } from '@/components/settings/account-security'
import { AuditCard } from '@/components/settings/audit-card'
import { deriveAuthCapabilities } from '@/lib/capabilities'

const ACCOUNT_INFO = { sub: '', title: '账号信息', Icon: UserRound, Component: AccountCard }

const ACCOUNT_PAGES = [
    ACCOUNT_INFO,
    { sub: 'password', title: '修改密码', Icon: KeyRound, Component: AccountPassword },
    { sub: 'sessions', title: '登录会话', Icon: Monitor, Component: AccountSessions },
    { sub: 'activity', title: '个人安全记录', Icon: ShieldCheck, Component: AuditCard },
]

export function UserCenter() {
    const { sub } = useRoute()
    const { cfg, currentUser, deployment } = useShell()
    const headingRef = useRef<HTMLHeadingElement>(null)
    const pages = [
        ...ACCOUNT_PAGES,
        ...(deriveAuthCapabilities(currentUser).viewSubscription
            ? [
                { sub: 'services', title: '云服务', Icon: Cloud, Component: AccountCloudServices },
                { sub: 'payments', title: '支付记录', Icon: Receipt, Component: AccountPayments },
            ]
            : []),
        ...(deployment === 'cloud'
            ? [{ sub: 'privacy', title: '云端使用数据', Icon: ShieldUser, Component: CloudAnalyticsConsent }]
            : []),
    ]
    const active = pages.find(item => item.sub === sub) ?? ACCOUNT_INFO
    const Content = active.Component

    useEffect(() => {
        window.scrollTo(0, 0)
        headingRef.current?.focus({ preventScroll: true })
    }, [active.sub])

    return (
        <PageScroll>
            <PageHeader
                title="用户中心"
                icon={<UserRoundCog aria-hidden="true" className="size-4" />}
            />
            <div className="settings-layout">
                <aside>
                    <nav aria-label="账号管理" className="settings-nav md:top-32">
                        {pages.map(({ sub, title, Icon }) => (
                            <a
                                key={sub}
                                href={sub ? `#account/${sub}` : '#account'}
                                aria-current={active.sub === sub ? 'page' : undefined}
                                className="settings-nav-item"
                            >
                                <Icon aria-hidden="true" className="hidden size-4 shrink-0 md:block" />
                                {title}
                            </a>
                        ))}
                    </nav>
                </aside>
                <section aria-labelledby="account-section-title" className="settings-panel min-w-0 text-sm">
                    <h3 id="account-section-title" ref={headingRef} tabIndex={-1} className="settings-page-title outline-none">
                        {active.title}
                    </h3>
                    <Content cfg={cfg} />
                </section>
            </div>
        </PageScroll>
    )
}
