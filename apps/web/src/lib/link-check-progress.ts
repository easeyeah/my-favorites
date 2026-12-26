import type { LinkCheckTaskView } from '@/lib/api'

export const LINK_CHECK_CHANGED_EVENT = 'mf:link-check-changed'

export function notifyLinkCheckChanged(): void {
    window.dispatchEvent(new Event(LINK_CHECK_CHANGED_EVENT))
}

export function isLinkCheckActive(task: LinkCheckTaskView | null | undefined): boolean {
    return task?.status === 'running' || task?.status === 'stopping'
}

export function linkCheckPercent(task: LinkCheckTaskView): number {
    if (task.total <= 0) return 0
    return Math.min(100, Math.round((task.checked / task.total) * 100))
}

export function linkCheckRemainMs(task: LinkCheckTaskView): number | null {
    if (task.total <= task.checked) return null
    if (task.checked < 3) return null
    const started = Date.parse(task.started_at)
    if (!Number.isFinite(started)) return null
    const elapsed = Date.now() - started
    if (elapsed <= 0) return null
    return (elapsed / task.checked) * (task.total - task.checked)
}

export function linkCheckRemainLabel(task: LinkCheckTaskView): string | null {
    if (task.total <= task.checked) return null
    if (task.checked < 3) return '正在估算剩余时间…'
    const remainMs = linkCheckRemainMs(task)
    if (remainMs == null) return null
    if (remainMs < 60_000) return `大约还要 ${Math.max(1, Math.round(remainMs / 1000))} 秒`
    return `大约还要 ${Math.max(1, Math.round(remainMs / 60_000))} 分钟`
}

export function linkCheckRemainShort(task: LinkCheckTaskView): string | null {
    if (task.total <= task.checked) return null
    if (task.checked < 3) return '…'
    const remainMs = linkCheckRemainMs(task)
    if (remainMs == null) return null
    if (remainMs < 60_000) return `${Math.max(1, Math.round(remainMs / 1000))}s`
    return `${Math.max(1, Math.round(remainMs / 60_000))}m`
}
