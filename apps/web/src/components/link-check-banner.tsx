import { useEffect, useState } from 'react'
import { Loader2, Square } from 'lucide-react'
import { fetchers, type AdminConfig, type LinkCheckTaskView } from '@/lib/api'
import {
    isLinkCheckActive,
    LINK_CHECK_CHANGED_EVENT,
    linkCheckPercent,
    linkCheckRemainLabel,
} from '@/lib/link-check-progress'
import { useRoute } from '@/components/layout'
import { LinkCheckHoverTip, LinkCheckMeter } from '@/components/link-check-meter'

export function LinkCheckBanner({ cfg, connected }: { cfg: AdminConfig; connected: boolean }) {
    const { go } = useRoute()
    const [task, setTask] = useState<LinkCheckTaskView | null>(null)

    useEffect(() => {
        if (!connected) {
            setTask(null)
            return
        }
        let cancelled = false
        const load = async () => {
            try {
                const status = await fetchers.linkStatus(cfg)
                if (!cancelled) setTask(status.task ? { ...status.task } : null)
            } catch {
                // 进度暂不可得时保留上次快照，检测本身仍在服务端继续
            }
        }
        void load()
        const timer = window.setInterval(() => void load(), 1000)
        const onChanged = () => void load()
        window.addEventListener(LINK_CHECK_CHANGED_EVENT, onChanged)
        return () => {
            cancelled = true
            window.clearInterval(timer)
            window.removeEventListener(LINK_CHECK_CHANGED_EVENT, onChanged)
        }
    }, [cfg, connected])

    if (!isLinkCheckActive(task) || !task) return null

    const remain = linkCheckRemainLabel(task)
    const percent = linkCheckPercent(task)
    const stopping = task.status === 'stopping'
    const summary = [
        stopping ? '正在停止失效检测' : '正在检测失效链接',
        `已检查 ${task.checked}/${task.total || '…'}`,
        `正常 ${task.normal}`,
        `失效 ${task.dead}`,
        remain,
        `范围 ${task.scope_label}`,
        '点击查看进度',
    ]
        .filter(Boolean)
        .join('\n')

    return (
        <LinkCheckHoverTip text={summary} align="end">
            <button
                type="button"
                onClick={() => go('bookmarks', { status: 'dead' })}
                aria-label={summary.replaceAll('\n', '，')}
                className="text-muted-foreground hover:bg-accent/60 hover:text-foreground flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] transition-colors"
            >
                {stopping ? (
                    <Square className="size-3.5 shrink-0" />
                ) : (
                    <Loader2 className="text-primary size-3.5 shrink-0 animate-spin" />
                )}
                <span className="hidden w-14 sm:block">
                    <LinkCheckMeter task={task} />
                </span>
                <span className="text-foreground font-medium tabular">{percent}%</span>
            </button>
        </LinkCheckHoverTip>
    )
}
