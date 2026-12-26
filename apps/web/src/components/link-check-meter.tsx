import type { ReactNode } from 'react'
import type { LinkCheckTaskView } from '@/lib/api'
import { cn } from '@/lib/utils'
import { linkCheckPercent } from '@/lib/link-check-progress'

export function LinkCheckHoverTip({
    text,
    children,
    className,
    align = 'center',
}: {
    text: string
    children: ReactNode
    className?: string
    align?: 'center' | 'end'
}) {
    return (
        <span className={cn('group/tip relative inline-flex', className)}>
            {children}
            <span
                role="tooltip"
                aria-hidden="true"
                className={cn(
                    'bg-foreground text-background pointer-events-none absolute top-full z-50 mt-1.5 w-max max-w-[18rem] rounded-md px-2 py-1 text-left text-[11px] leading-4 whitespace-pre-line opacity-0 shadow-sm transition-opacity group-hover/tip:opacity-100 group-focus-within/tip:opacity-100',
                    align === 'end' ? 'right-0' : 'left-1/2 -translate-x-1/2',
                )}
            >
                {text}
            </span>
        </span>
    )
}

export function LinkCheckMeter({
    task,
    className,
}: {
    task: LinkCheckTaskView
    className?: string
}) {
    const percent = linkCheckPercent(task)
    return (
        <div
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={task.total}
            aria-valuenow={task.checked}
            aria-label={`已检查 ${task.checked}/${task.total || 0}`}
            className={cn('bg-muted relative h-1.5 w-full overflow-hidden rounded-full', className)}
        >
            <span
                className="bg-primary absolute inset-y-0 left-0 rounded-full transition-[width] duration-300"
                style={{ width: `${percent}%` }}
            />
        </div>
    )
}

export function LinkCheckStat({
    tone,
    value,
    label,
}: {
    tone: 'normal' | 'dead' | 'skipped'
    value: number
    label: string
}) {
    const emphasizeDead = tone === 'dead' && value > 0
    return (
        <LinkCheckHoverTip text={`${label} ${value} 条`}>
            <span
                className={cn('inline-flex items-center gap-1 tabular', emphasizeDead ? 'text-destructive' : 'text-muted-foreground')}
            >
                <span>{label}</span>
                <span>{value}</span>
            </span>
        </LinkCheckHoverTip>
    )
}
