import type { ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

/** 设置面板内区块标题，右侧可挂动作按钮 */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
    return (
        <div className="mb-2 flex items-center justify-between gap-2">
            <h4 className="settings-section-title">{children}</h4>
            {right}
        </div>
    )
}

/** 设置页折叠项：线性箭头，不用浏览器默认三角。 */
export function SettingsDisclosure({
    summary,
    children,
    open,
    className,
}: {
    summary: ReactNode
    children: ReactNode
    open?: boolean
    className?: string
}) {
    return (
        <details className={cn('settings-disclosure group', className)} open={open || undefined}>
            <summary>
                <ChevronDown
                    aria-hidden="true"
                    className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                />
                {summary}
            </summary>
            {children}
        </details>
    )
}
