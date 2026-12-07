import { useCallback, useEffect, useState } from 'react'
import { Sparkles, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { EmptyHint, Switch, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall } from '@/lib/api'

// ---------- 整理偏好（原型 12：偏好记忆可见性——查看 / 删除已记忆规则） ----------

export function LearningCard() {
    const { cfg } = useShell()
    const [enabled, setEnabled] = useState(true)
    const [status, setStatus] = useState<{
        enabled?: boolean
        activeModel: number | null
        sampleCount: number
        modelSampleCount: number
        metrics: Record<string, unknown> | null
        lastTrainedAt: string | null
        lastError: string | null
    } | null>(null)
    const [signals, setSignals] = useState<
        Array<{
            id: string
            title: string
            from_name: string | null
            to_name: string | null
            kind: string
            created_at: string
        }>
    >([])
    const [candidates, setCandidates] = useState<Array<{ id: string; label: string; count: number; cohesion: number }>>(
        [],
    )
    const [confirmReset, setConfirmReset] = useState(false)

    const reload = useCallback(() => {
        void Promise.all([
            apiCall<typeof status>(cfg, '/learning/status'),
            apiCall<{ items: typeof signals }>(cfg, '/learning/signals'),
            apiCall<{ items: typeof candidates }>(cfg, '/learning/candidates'),
        ])
            .then(([s, r, c]) => {
                setStatus(s)
                setEnabled(s?.enabled !== false)
                setSignals(r.items)
                setCandidates(c.items)
            })
            .catch(() => undefined)
    }, [cfg])

    useEffect(() => {
        reload()
    }, [reload])

    const saveEnabled = async (value: boolean) => {
        setEnabled(value)
        try {
            await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ learningEnabled: value }) })
            await reload()
        } catch (e) {
            setEnabled(!value)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const retrain = async () => {
        try {
            await apiCall(cfg, '/learning/retrain', { method: 'POST' })
            toast.ok('私有分类模型已排队重训')
        } catch (e) {
            toast.err(`重训失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const rollback = async () => {
        try {
            await apiCall(cfg, '/learning/rollback', { method: 'POST' })
            toast.ok('已回退到上一模型版本')
            reload()
        } catch (e) {
            toast.err(`回退失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const reset = async () => {
        try {
            await apiCall(cfg, '/learning/reset', { method: 'POST' })
            setConfirmReset(false)
            toast.ok('已清空私有学习数据')
            reload()
        } catch (e) {
            toast.err(`清空失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const deleteSignal = async (id: string) => {
        try {
            await apiCall(cfg, `/learning/signals/${encodeURIComponent(id)}`, { method: 'DELETE' })
            reload()
        } catch (e) {
            toast.err(`删除失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const resolveCandidate = async (id: string, action: 'accept' | 'dismiss') => {
        try {
            await apiCall(cfg, `/learning/candidates/${encodeURIComponent(id)}/${action}`, {
                method: 'POST',
                body: '{}',
            })
            toast.ok(action === 'accept' ? '已接受新分类候选' : '已忽略候选')
            reload()
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    return (
        <div className="text-sm">
            <div className="mb-4 flex items-center justify-between gap-4 rounded-lg bg-muted/40 px-3 py-2.5">
                <div>
                    <p className="font-medium">自动学习</p>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                        只记录真实移动与纠正；关闭不影响现有规则与 LLM。
                    </p>
                </div>
                <Switch checked={enabled} onChange={v => void saveEnabled(v)} label="自动学习" />
            </div>

            <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {[
                    ['模型版本', status?.activeModel ? `v${status.activeModel}` : '影子'],
                    ['学习记录', String(status?.sampleCount ?? 0)],
                    ['训练样本', String(status?.modelSampleCount ?? 0)],
                    [
                        '直出指标',
                        status?.metrics?.directPrecision == null
                            ? '待校准'
                            : `${Math.round(Number(status.metrics.directPrecision) * 100)}%`,
                    ],
                ].map(([label, value]) => (
                    <div key={label} className="rounded-lg bg-muted/30 px-3 py-2">
                        <p className="text-muted-foreground text-xs">{label}</p>
                        <p className="mt-0.5 font-semibold">{value}</p>
                    </div>
                ))}
            </div>
            {status?.lastError && <p className="text-xs text-amber-600">{status.lastError}</p>}

            <div className="mb-4 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => void retrain()}>
                    <Sparkles className="mr-1.5 size-3.5" />
                    重新学习
                </Button>
                <Button size="sm" variant="outline" onClick={() => void rollback()}>
                    回退上一版
                </Button>
                <Button size="sm" variant="outline" onClick={() => setConfirmReset(true)}>
                    <Trash2 className="mr-1.5 size-3.5" />
                    清空学习数据
                </Button>
            </div>

            {candidates.length > 0 && (
                <div className="mb-4">
                    <p className="mb-2 text-xs font-semibold">新分类候选</p>
                    <ul className="divide-border/60 divide-y">
                        {candidates.map(c => (
                            <li key={c.id} className="flex items-center gap-3 py-2">
                                <div className="min-w-0 flex-1">
                                    <p className="font-medium">{c.label}</p>
                                    <p className="text-muted-foreground text-xs">
                                        {c.count} 条 · 凝聚度 {c.cohesion.toFixed(2)}
                                    </p>
                                </div>
                                <Button size="xs" onClick={() => void resolveCandidate(c.id, 'accept')}>
                                    接受
                                </Button>
                                <Button
                                    size="xs"
                                    variant="ghost"
                                    onClick={() => void resolveCandidate(c.id, 'dismiss')}
                                >
                                    忽略
                                </Button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            <p className="mb-1 text-xs font-semibold">最近学习记录</p>
            {signals.length === 0 ? (
                <EmptyHint>尚未记录真实分类纠正。</EmptyHint>
            ) : (
                <ul className="divide-border/60 divide-y">
                    {signals.slice(0, 20).map(s => (
                        <li key={s.id} className="flex items-center gap-3 py-2">
                            <div className="min-w-0 flex-1">
                                <p className="truncate text-sm">{s.title}</p>
                                <p className="text-muted-foreground text-xs">
                                    {s.from_name ?? '未分类'} → {s.to_name ?? '未归类'} · {s.kind}
                                </p>
                            </div>
                            <Button size="xs" variant="ghost" onClick={() => void deleteSignal(s.id)}>
                                <Trash2 className="size-3.5" />
                                <span className="sr-only">删除记忆</span>
                            </Button>
                        </li>
                    ))}
                </ul>
            )}

            <Dialog open={confirmReset} onOpenChange={setConfirmReset}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>清空私有学习数据？</DialogTitle>
                        <DialogDescription>将删除学习信号、模型版本与候选。现有目录和书签不受影响。</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Button variant="outline">取消</Button>
                        </DialogClose>
                        <Button variant="destructive" onClick={() => void reset()}>
                            清空
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}
