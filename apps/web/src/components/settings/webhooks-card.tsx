import { useCallback, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Loader2, Plus, Trash2, Webhook } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Btn, Switch, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { ApiError, apiCall } from '@/lib/api'

interface WebhookRow {
    id: string
    url: string
    events: string[]
    enabled: boolean
}

const WEBHOOK_EVENTS: Array<{ key: string; label: string }> = [
    { key: 'bookmark.added', label: '新增收藏' },
    { key: 'bookmark.organized', label: '自动收纳' },
    { key: 'checkup.done', label: '检测完成' },
]

export function WebhooksCard() {
    const { cfg } = useShell()
    const [rows, setRows] = useState<WebhookRow[] | null>(null)
    const [addOpen, setAddOpen] = useState(false)
    const [url, setUrl] = useState('')
    const [urlErr, setUrlErr] = useState('')
    const [events, setEvents] = useState<string[]>(['bookmark.added'])
    const [eventsErr, setEventsErr] = useState('')
    const [adding, setAdding] = useState(false)
    const [testing, setTesting] = useState<string | null>(null)

    const load = useCallback(() => {
        apiCall<{ webhooks: WebhookRow[] }>(cfg, '/settings/webhooks')
            .then(r => setRows(r.webhooks))
            .catch(() => setRows([]))
    }, [cfg])
    useEffect(load, [load])

    const resetForm = () => {
        setUrl('')
        setUrlErr('')
        setEvents(['bookmark.added'])
        setEventsErr('')
    }

    const add = async () => {
        const v = url.trim()
        if (!v) {
            setUrlErr('请填写接收地址')
            return
        }
        if (!/^https?:\/\/\S+/.test(v)) {
            setUrlErr('地址需以 http:// 或 https:// 开头')
            return
        }
        if (events.length === 0) {
            setEventsErr('至少订阅一种事件')
            return
        }
        setAdding(true)
        try {
            await apiCall(cfg, '/settings/webhooks', {
                method: 'POST',
                body: JSON.stringify({ url: v, events, label: new URL(v).hostname }),
            })
            toast.ok('Webhook 已添加，可点「测试」验证连通')
            setAddOpen(false)
            resetForm()
            load()
        } catch (e) {
            toast.err(`添加失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setAdding(false)
        }
    }

    const toggle = async (wh: WebhookRow) => {
        try {
            await apiCall(cfg, `/settings/webhooks/${wh.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ enabled: !wh.enabled }),
            })
            load()
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const testOne = async (wh: WebhookRow) => {
        setTesting(wh.id)
        try {
            const r = await apiCall<{ ok: boolean; error?: string }>(cfg, `/settings/webhooks/${wh.id}/test`, {
                method: 'POST',
            })
            if (r.ok) toast.ok('测试事件已发送')
            else toast.err(`发送失败：${r.error ?? '未知错误'}`)
        } catch (e) {
            toast.err(`发送失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setTesting(null)
        }
    }

    const remove = async (id: string) => {
        try {
            await apiCall(cfg, `/settings/webhooks/${id}`, { method: 'DELETE' })
            load()
        } catch (e) {
            toast.err(`删除失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    return (
        <div className="text-sm">
            <SectionTitle
                right={
                    <Btn
                        onClick={() => {
                            resetForm()
                            setAddOpen(true)
                        }}
                    >
                        <Plus /> 添加 Webhook
                    </Btn>
                }
            >
                事件通知
            </SectionTitle>
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                收藏动作发生时，向这些地址推送事件通知。隐私域名永不外发；内网地址默认拦截。
            </p>

            <ul className="mt-3 space-y-3">
                {(rows ?? []).map(wh => (
                    <li key={wh.id} className="bg-muted/40 rounded-xl p-3">
                        <div className="flex items-center gap-2">
                            <Switch checked={wh.enabled} onChange={() => void toggle(wh)} label={wh.url} />
                            <span className="min-w-0 flex-1 truncate font-mono text-xs">{wh.url}</span>
                            <Btn size="xs" onClick={() => void testOne(wh)} disabled={testing === wh.id}>
                                测试
                            </Btn>
                            <button
                                className="text-destructive hover:bg-destructive/10 rounded-lg p-1.5 transition-colors"
                                title="删除"
                                onClick={() => void remove(wh.id)}
                            >
                                <Trash2 className="size-3.5" />
                            </button>
                        </div>
                        <div className="mt-1.5 flex flex-wrap gap-1 pl-11">
                            {wh.events.map(ev => (
                                <Badge key={ev} variant="outline" className="font-normal">
                                    {ev}
                                </Badge>
                            ))}
                        </div>
                    </li>
                ))}
            </ul>

            {/* 添加 Webhook（弹窗新增，表单不常驻页面） */}
            <Dialog
                open={addOpen}
                onOpenChange={open => {
                    if (!open) {
                        setAddOpen(false)
                        resetForm()
                    }
                }}
            >
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>添加 Webhook</DialogTitle>
                        <DialogDescription>事件发生时向该地址推送一条 POST JSON；至少订阅一种事件。</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1.5">
                            <label className="text-muted-foreground block text-xs">接收地址</label>
                            <Input
                                className="font-mono text-xs"
                                aria-invalid={!!urlErr}
                                value={url}
                                onChange={e => {
                                    setUrl(e.target.value)
                                    if (urlErr) setUrlErr('')
                                }}
                                onKeyDown={e => e.key === 'Enter' && void add()}
                                placeholder="https://你的工具.example.com/hook"
                            />
                            {urlErr && <p className="text-destructive text-[11px]">{urlErr}</p>}
                        </div>
                        <div className="space-y-1.5">
                            <label className="text-muted-foreground block text-xs">订阅事件</label>
                            <div className="flex flex-wrap items-center gap-1.5">
                                {WEBHOOK_EVENTS.map(ev => (
                                    <button
                                        key={ev.key}
                                        onClick={() => {
                                            const next = events.includes(ev.key)
                                                ? events.filter(x => x !== ev.key)
                                                : [...events, ev.key]
                                            setEvents(next)
                                            if (eventsErr && next.length > 0) setEventsErr('')
                                        }}
                                        className={cn(
                                            'rounded-full px-2.5 py-1 text-xs transition-colors',
                                            events.includes(ev.key)
                                                ? 'bg-primary font-medium text-primary-foreground'
                                                : 'bg-muted/70 text-muted-foreground',
                                        )}
                                    >
                                        {ev.label}
                                    </button>
                                ))}
                            </div>
                            {eventsErr && <p className="text-destructive text-[11px]">{eventsErr}</p>}
                        </div>
                    </div>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn>取消</Btn>
                        </DialogClose>
                        <Btn primary onClick={() => void add()} disabled={adding}>
                            {adding && <Loader2 className="animate-spin" />} 添加
                        </Btn>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}
