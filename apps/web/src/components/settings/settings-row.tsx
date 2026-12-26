import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 设置行：左侧标题与说明，右侧控件。说明放在标题下面。 */
export function SettingsRow({
    label,
    hint,
    htmlFor,
    children,
    className,
}: {
    label: ReactNode
    hint?: ReactNode
    htmlFor?: string
    children?: ReactNode
    className?: string
}) {
    const Title = htmlFor ? 'label' : 'div'
    return (
        <div className={cn('settings-row', className)}>
            <div className="min-w-0 flex-1">
                <Title htmlFor={htmlFor} className="text-sm leading-5">
                    {label}
                </Title>
                {hint ? <div className="settings-help mt-0.5">{hint}</div> : null}
            </div>
            {children ? (
                <div className="flex max-w-full flex-wrap items-center justify-end gap-2">{children}</div>
            ) : null}
        </div>
    )
}

/** 一组设置行，行间用独立分割线。 */
export function SettingsGroup({ children, className }: { children: ReactNode; className?: string }) {
    return <div className={cn('divide-border/60 divide-y', className)}>{children}</div>
}
