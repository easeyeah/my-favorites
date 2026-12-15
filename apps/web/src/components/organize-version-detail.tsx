/**
 * D173：整理版本详情面板——首页自动动态与版本历史共用。
 * 摘要已在列表批量下发；完整分页按需加载。切换版本 / 关窗 / 私密显隐丢弃过时响应。
 * 返工：关闭私密显示时立即清空敏感详情；撤销按钮跟服务端 canRevert，不单看 reverted。
 */
import { versionFolderLabel } from '@/lib/organize-version-copy'
import { usePrivateVisible } from '@/lib/use-private-visible'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Loader2, RotateCcw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { NumberedPagination, tidyNotify, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import {
    ApiError,
    apiCall,
    fetchers,
    loadPrivateVisible,
    privateHeaders,
    type VersionDetail,
    type VersionRow,
} from '@/lib/api'
import {
    VERSION_UNDO_HINT,
    formatActionPath,
    formatReason,
    versionHeadline,
} from '@/lib/organize-version-copy'
import { cn } from '@/lib/utils'

const PAGE_SIZE = 10

export function OrganizeVersionDetailDialog({
    version,
    open,
    onOpenChange,
    onUndone,
}: {
    version: VersionRow | null
    open: boolean
    onOpenChange: (open: boolean) => void
    onUndone?: () => void
}) {
    const { cfg, refreshBadges } = useShell()
    const [detail, setDetail] = useState<VersionDetail | null>(null)
    const [page, setPage] = useState(1)
    const [loading, setLoading] = useState(false)
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)
    const request = useRef<AbortController | null>(null)
    const rollingBack = useRef(false)
    const versionId = version?.id ?? null
    const privateVisible = usePrivateVisible()
    // 列表行上的 canRevert 可能过期；详情返回后优先用服务端最新值
    const canRevert = detail?.canRevert === true
    const blockedHint =
        detail?.revertBlockedReason === 'private_scope_required' ||
        version?.revertBlockedReason === 'private_scope_required'
            ? '含私密或已删除条目，请先开启「显示私密」核对完整范围'
            : null

    const load = useCallback(() => {
        if (!versionId || !open) return
        request.current?.abort()
        const controller = new AbortController()
        request.current = controller
        const requestedId = versionId
        const requestedPrivate = loadPrivateVisible()
        setLoading(true)
        setError('')
        void fetchers
            .versionDetail(cfg, requestedId, {
                limit: PAGE_SIZE,
                offset: (page - 1) * PAGE_SIZE,
                signal: controller.signal,
            })
            .then(r => {
                if (controller.signal.aborted) return
                // 竞态：版本已切换 / 私密状态已变 → 丢弃
                if (requestedId !== versionId) return
                if (requestedPrivate !== loadPrivateVisible()) return
                setDetail(r)
                const last = Math.max(1, Math.ceil(r.visibleTotal / PAGE_SIZE))
                if (page > last) setPage(last)
            })
            .catch(e => {
                if (controller.signal.aborted) return
                setError(e instanceof Error ? e.message : String(e))
                setDetail(null)
            })
            .finally(() => {
                if (request.current === controller) setLoading(false)
            })
    }, [cfg, versionId, page, open, privateVisible])

    useEffect(() => {
        if (!open) {
            request.current?.abort()
            setDetail(null)
            setPage(1)
            setError('')
            return
        }
        load()
        return () => request.current?.abort()
    }, [load, open])

    useLayoutEffect(() => {
        request.current?.abort()
        setError('')
        setPage(1)
        setDetail(null)
    }, [cfg, versionId, privateVisible])

    async function rollback() {
        if (!version || rollingBack.current || !canRevert) return
        rollingBack.current = true
        setBusy(true)
        try {
            const r = await apiCall<{ reversed: number; pending?: boolean }>(
                cfg,
                `/organize/rollback/${version.id}`,
                { method: 'POST', headers: privateHeaders() },
            )
            if (r.pending) toast.info('已请求停止这次整理并撤销，稍后会在这里更新')
            else if (r.reversed > 0) tidyNotify.ok(`已撤销 ${r.reversed} 项（生成新版本，历史未删除）`)
            else toast.info('条目已有其他改动，本次没有覆盖')
            onUndone?.()
            refreshBadges()
            window.dispatchEvent(new Event('mf:versions-changed'))
            onOpenChange(false)
        } catch (e) {
            toast.err(`撤销失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            rollingBack.current = false
            setBusy(false)
        }
    }

    const title = version ? versionHeadline(version) : '整理详情'
    const actions = detail?.actions ?? []

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="flex max-h-[min(90vh,720px)] max-w-lg flex-col gap-0 overflow-hidden p-0 sm:max-w-lg">
                <DialogHeader className="shrink-0 border-b px-5 py-4 text-left">
                    <DialogTitle className="text-base">{detail?.headline ?? title}</DialogTitle>
                    <DialogDescription className="text-muted-foreground text-[13px]">
                        {detail?.undoHint ?? VERSION_UNDO_HINT}
                        {detail ? ` · 共 ${detail.visibleTotal} 项可见变更` : ''}
                    </DialogDescription>
                </DialogHeader>

                <div className="scroll-slim min-h-0 flex-1 overflow-y-auto px-5 py-3" aria-busy={loading}>
                    {error && (
                        <p className="text-muted-foreground mb-3 text-xs" role="status">
                            详情暂时无法加载：{error}
                            <button className="text-foreground ml-2 underline" onClick={() => load()}>
                                重试
                            </button>
                        </p>
                    )}
                    {loading && !detail ? (
                        <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
                            <Loader2 className="size-4 animate-spin" /> 正在读取变更…
                        </div>
                    ) : actions.length === 0 ? (
                        <p className="text-muted-foreground py-8 text-center text-sm">
                            {error
                                ? '请稍后重试。'
                                : blockedHint
                                  ? blockedHint
                                  : '没有可显示的变更（可能均已隐藏为私密）。'}
                        </p>
                    ) : (
                        <ul>
                            {actions.map((a, i) => (
                                <li key={`${a.index}-${a.bookmarkId ?? a.type}`}>
                                    <div className="data-row rounded-lg px-2 py-2.5">
                                        <div className="flex items-start justify-between gap-2">
                                            <p className="min-w-0 flex-1 text-[13px] font-medium">
                                                {a.unavailable ? '原条目已不可用' : (a.title ?? a.op)}
                                            </p>
                                            <span className="text-muted-foreground shrink-0 text-[11px]">{a.op}</span>
                                        </div>
                                        <p className="text-muted-foreground mt-0.5 text-xs">{formatActionPath(a)}</p>
                                        {(a.reason || a.reasonMissing || a.unavailable) && (
                                            <p className="text-muted-foreground/80 mt-1 text-xs">
                                                归类依据：{formatReason(a)}
                                                {a.pathSource === 'current' && !a.unavailable ? (
                                                    <span className="ml-1 opacity-70">（目录名取自当前）</span>
                                                ) : null}
                                            </p>
                                        )}
                                    </div>
                                    {i < actions.length - 1 && (
                                        <div aria-hidden="true" className="border-border/40 mx-1 border-t" />
                                    )}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>

                <div className="shrink-0 border-t px-3 py-2">
                    <NumberedPagination
                        page={page}
                        total={detail?.visibleTotal ?? 0}
                        pageSize={PAGE_SIZE}
                        onPageChange={setPage}
                        disabled={loading || busy}
                        label="版本变更分页"
                    />
                </div>

                <DialogFooter className="shrink-0 gap-2 border-t px-5 py-3 sm:justify-between">
                    <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                        关闭
                    </Button>
                    {version && canRevert ? (
                        <Button
                            size="sm"
                            variant="outline"
                            disabled={busy || loading}
                            title={VERSION_UNDO_HINT}
                            onClick={() => void rollback()}
                        >
                            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
                            <span className="ml-1.5">撤销这次处理</span>
                        </Button>
                    ) : version && version.reverted === 0 && blockedHint ? (
                        <p className="text-muted-foreground max-w-[240px] text-right text-[11px] leading-snug">
                            {blockedHint}
                        </p>
                    ) : null}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

/** 首页动态行内的代表变更预览 */
export function VersionFeedPreview({
    version,
    onOpen,
}: {
    version: VersionRow
    onOpen: () => void
}) {
    const sample = version.sample
    const count = version.visibleActionCount ?? version.actionCount
    return (
        <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">{versionHeadline(version)}</p>
            {sample && (sample.title || sample.fromLabel || sample.toLabel) ? (
                <div className="text-muted-foreground mt-1 space-y-0.5 text-xs">
                    <p className="truncate font-medium text-foreground/80">
                        {sample.title ?? '原条目已不可用'}
                    </p>
                    {(sample.fromLabel || sample.toLabel) && (
                        <p className="truncate">
                            {sample.fromLabel && sample.toLabel
                                ? `${versionFolderLabel(sample.fromLabel)} → ${versionFolderLabel(sample.toLabel)}`
                                : versionFolderLabel(sample.toLabel ?? sample.fromLabel ?? '')}
                        </p>
                    )}
                    {(sample.reason || sample.reasonMissing) && (
                        <p className="truncate">
                            归类依据：{sample.reason ?? '当时未记录原因'}
                        </p>
                    )}
                </div>
            ) : null}
            {count > 1 && (
                <button
                    type="button"
                    className={cn('text-primary mt-1.5 text-xs hover:underline')}
                    onClick={onOpen}
                >
                    查看全部变更
                </button>
            )}
            {count === 1 && sample && (
                <button
                    type="button"
                    className="text-muted-foreground mt-1.5 text-xs hover:underline"
                    onClick={onOpen}
                >
                    查看详情
                </button>
            )}
        </div>
    )
}
