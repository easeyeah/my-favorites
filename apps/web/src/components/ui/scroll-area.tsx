import * as React from 'react'
import * as ScrollAreaPrimitive from '@radix-ui/react-scroll-area'

import { cn } from '@/lib/utils'

function ScrollArea({
    className,
    children,
    viewportRef,
    viewportProps,
    horizontal = false,
    ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.Root> & {
    viewportRef?: React.Ref<HTMLDivElement>
    viewportProps?: React.ComponentProps<typeof ScrollAreaPrimitive.Viewport>
    horizontal?: boolean
}) {
    const { className: viewportClassName, ...restViewportProps } = viewportProps ?? {}
    return (
        <ScrollAreaPrimitive.Root
            data-slot="scroll-area"
            className={cn(
                // Radix Root 自带 inline position:relative，sticky 必须放在外层容器，不能写在 ScrollArea 上
                'overflow-hidden',
                className,
            )}
            {...props}
        >
            <ScrollAreaPrimitive.Viewport
                ref={viewportRef}
                data-slot="scroll-area-viewport"
                className={cn(
                    // max-h 场景下 Root 往往只有上限没有定高；viewport 继承上限后才能真正出现内部滚动
                    'h-full max-h-[inherit] w-full rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1',
                    // 竖向列表默认改掉 Radix 内容层的 display:table，避免 truncate / 满宽行被撑开
                    !horizontal && '[&>[role=presentation]]:!block',
                    viewportClassName,
                )}
                {...restViewportProps}
            >
                {children}
            </ScrollAreaPrimitive.Viewport>
            <ScrollBar />
            {horizontal && <ScrollBar orientation="horizontal" />}
            <ScrollAreaPrimitive.Corner />
        </ScrollAreaPrimitive.Root>
    )
}

function ScrollBar({
    className,
    orientation = 'vertical',
    ...props
}: React.ComponentProps<typeof ScrollAreaPrimitive.ScrollAreaScrollbar>) {
    return (
        <ScrollAreaPrimitive.ScrollAreaScrollbar
            data-slot="scroll-area-scrollbar"
            orientation={orientation}
            className={cn(
                'flex touch-none p-px transition-colors select-none',
                orientation === 'vertical' && 'h-full w-2.5 border-l border-l-transparent',
                orientation === 'horizontal' && 'h-2.5 flex-col border-t border-t-transparent',
                className,
            )}
            {...props}
        >
            <ScrollAreaPrimitive.ScrollAreaThumb
                data-slot="scroll-area-thumb"
                className="relative flex-1 rounded-full bg-border"
            />
        </ScrollAreaPrimitive.ScrollAreaScrollbar>
    )
}

export { ScrollArea, ScrollBar }
