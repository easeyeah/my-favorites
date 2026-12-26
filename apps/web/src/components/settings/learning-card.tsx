import { Fragment, useCallback, useEffect, useState } from 'react'
import { History } from 'lucide-react'
import { useShell } from '@/components/layout'
import { NumberedPagination, Switch, toast } from '@/components/shared'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { apiCall } from '@/lib/api'
import { LearningHistory } from './learning-history'
import { SectionTitle } from './section-title'
import { SettingsRow } from './settings-row'

interface LearningStatus {
    enabled?: boolean
    activeModel: number | null
    sampleCount: number
    modelSampleCount: number
    metrics: { directPrecision?: number | null } | null
    lastTrainedAt: string | null
    lastError: string | null
}

interface FolderSuggestion {
    id: string
    label: string
    count: number
}

const SUGGESTIONS_PAGE_SIZE = 10

export function LearningCard() {
    const { cfg } = useShell()
    const [status, setStatus] = useState<LearningStatus | null>(null)
    const [suggestions, setSuggestions] = useState<FolderSuggestion[]>([])
    const [page, setPage] = useState(1)
    const [loadError, setLoadError] = useState(false)
    const [busy, setBusy] = useState(false)
    const [confirmReset, setConfirmReset] = useState(false)

    const reload = useCallback(async (signal?: AbortSignal) => {
        try {
            const [nextStatus, response] = await Promise.all([
                apiCall<LearningStatus>(cfg, '/learning/status', { signal }),
                apiCall<{ items: FolderSuggestion[] }>(cfg, '/learning/candidates', { signal }),
            ])
            if (signal?.aborted) return
            setStatus(nextStatus)
            setSuggestions(response.items)
            setPage(current => Math.min(current, Math.max(1, Math.ceil(response.items.length / SUGGESTIONS_PAGE_SIZE))))
            setLoadError(false)
        } catch {
            if (!signal?.aborted) setLoadError(true)
        }
    }, [cfg])

    useEffect(() => {
        const controller = new AbortController()
        void reload(controller.signal)
        return () => controller.abort()
    }, [reload])

    const runAction = async (action: () => Promise<void>, errorLabel: string) => {
        setBusy(true)
        try {
            await action()
        } catch (error) {
            toast.err(`${errorLabel}：${error instanceof Error ? error.message : String(error)}`)
        } finally {
            setBusy(false)
        }
    }

    const saveEnabled = (value: boolean) => runAction(async () => {
        await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ learningEnabled: value }) })
        setStatus(current => current && { ...current, enabled: value })
    }, '保存失败')

    const retrain = () => runAction(async () => {
        await apiCall(cfg, '/learning/retrain', { method: 'POST' })
        toast.ok('已安排重新学习')
    }, '无法重新学习')

    const rollback = () => runAction(async () => {
        await apiCall(cfg, '/learning/rollback', { method: 'POST' })
        toast.ok('已回退到上一版分类模型')
        await reload()
    }, '回退失败')

    const reset = () => runAction(async () => {
        await apiCall(cfg, '/learning/reset', { method: 'POST' })
        setConfirmReset(false)
        toast.ok('已清空学习数据')
        await reload()
    }, '清空失败')

    const resolveSuggestion = (id: string, action: 'accept' | 'dismiss') => runAction(async () => {
        await apiCall(cfg, `/learning/candidates/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' })
        toast.ok(action === 'accept' ? '已创建目录并移入书签' : '已忽略建议')
        await reload()
    }, '操作失败')

    return (
        <div className="flex flex-col gap-5">
            <SettingsRow label="自动学习" hint="你移动书签或确认分类时，AI 会记住你的分类习惯。">
                <Switch
                    checked={status !== null && status.enabled !== false}
                    onChange={value => void saveEnabled(value)}
                    label="自动学习"
                    disabled={!status || busy}
                />
            </SettingsRow>

            {status && <LearningOverview status={status} />}
            {loadError && (
                <div className="flex flex-wrap items-center gap-2">
                    <p role="status" className="settings-help">暂时无法加载学习概览。</p>
                    <Button size="xs" variant="outline" onClick={() => void reload()}>重试</Button>
                </div>
            )}
            {!status && !loadError && <p role="status" className="settings-help">正在加载学习概览…</p>}

            {suggestions.length > 0 && (
                <section aria-label="目录建议">
                    <SectionTitle>目录建议</SectionTitle>
                    <p className="settings-help mb-2">接受后会创建目录，并把对应的书签移进去。</p>
                    <ul>
                        {suggestions.slice((page - 1) * SUGGESTIONS_PAGE_SIZE, page * SUGGESTIONS_PAGE_SIZE).map((item, index) => (
                            <Fragment key={item.id}>
                                {index > 0 && <li aria-hidden="true" className="bg-border/60 h-px" />}
                                <li className="data-row list-row">
                                    <div className="min-w-0 flex-1">
                                        <p className="break-words">{item.label}</p>
                                        <p className="text-muted-foreground text-xs">{item.count} 条主题相近的书签</p>
                                    </div>
                                    <Button size="xs" variant="outline" disabled={busy} onClick={() => void resolveSuggestion(item.id, 'accept')}>
                                        接受
                                    </Button>
                                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => void resolveSuggestion(item.id, 'dismiss')}>
                                        忽略
                                    </Button>
                                </li>
                            </Fragment>
                        ))}
                    </ul>
                    <NumberedPagination
                        page={page}
                        total={suggestions.length}
                        pageSize={SUGGESTIONS_PAGE_SIZE}
                        disabled={busy}
                        label="目录建议分页"
                        onPageChange={setPage}
                    />
                </section>
            )}

            <div className="flex flex-col gap-3">
                <Dialog>
                    <DialogTrigger asChild>
                        <Button size="xs" variant="ghost" className="text-muted-foreground -ml-2 self-start">
                            <History aria-hidden="true" />
                            查看最近学习记录
                        </Button>
                    </DialogTrigger>
                    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl">
                        <DialogHeader className="pr-5 text-left">
                            <DialogTitle>最近学习记录</DialogTitle>
                            <DialogDescription>这些是 AI 用来了解你分类习惯的操作，例如你把书签从一个目录移到另一个目录。</DialogDescription>
                        </DialogHeader>
                        <LearningHistory onRemove={() => void reload()} />
                    </DialogContent>
                </Dialog>

                <section aria-label="高级管理">
                    <SectionTitle>高级管理</SectionTitle>
                    <div className="flex flex-col gap-3">
                        <p className="settings-help">关闭自动学习后，已有的整理规则仍可使用。</p>
                        {status && (
                            <div className="settings-help">
                                <p>{status.activeModel ? `当前分类模型 v${status.activeModel}` : '暂无启用的分类模型'}</p>
                                {status.metrics?.directPrecision != null && (
                                    <p>模型自动归类评估准确率 {Math.round(status.metrics.directPrecision * 100)}%</p>
                                )}
                                {status.lastTrainedAt && <p>最近训练 {new Date(status.lastTrainedAt).toLocaleString('zh-CN')}</p>}
                                {status.lastError && <p>最近训练提示：{status.lastError}</p>}
                            </div>
                        )}
                        <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="outline" disabled={!status || busy} onClick={() => void retrain()}>
                                重新学习
                            </Button>
                            <Button size="sm" variant="outline" disabled={!status || busy} onClick={() => void rollback()}>
                                回退上一版
                            </Button>
                            <Button size="sm" variant="outline" disabled={!status || busy} onClick={() => setConfirmReset(true)}>
                                清空学习数据
                            </Button>
                        </div>
                    </div>
                </section>
            </div>

            <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>清空学习数据？</DialogTitle>
                        <DialogDescription>这会删除分类操作的记录、分类模型和目录建议。收藏的书签和目录会保留。</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button variant="outline">取消</Button>
                        </DialogClose>
                        <Button variant="destructive" disabled={busy} onClick={() => void reset()}>
                            清空
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}

function LearningOverview({ status }: { status: LearningStatus }) {
    const max = Math.max(status.sampleCount, status.modelSampleCount)
    return (
        <figure className="settings-block flex flex-col gap-3" aria-label="学习概览">
            <figcaption>
                <p className="font-semibold">学习概览</p>
                <p className="settings-help mt-1">
                    {max === 0 ? '还没有可供学习的分类操作。' : 'AI 会从符合条件的分类操作中生成分类记忆。'}
                </p>
            </figcaption>
            {max > 0 && (
                <ul className="flex flex-col gap-3">
                    {[
                        { label: '已收集的分类操作', count: status.sampleCount },
                        { label: '当前分类记忆参考的操作', count: status.modelSampleCount },
                    ].map(({ label, count }) => (
                        <li key={label} className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1.5">
                            <span className="text-xs">{label}</span>
                            <span className="font-semibold tabular-nums">{count.toLocaleString('zh-CN')} 条</span>
                            <div aria-hidden="true" className="bg-background col-span-2 h-2 overflow-hidden rounded-full">
                                <div className="bg-primary h-full rounded-full" style={{ width: `${(count / max) * 100}%` }} />
                            </div>
                        </li>
                    ))}
                </ul>
            )}
        </figure>
    )
}
