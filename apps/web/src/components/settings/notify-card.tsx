import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Check } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { setNotifyStyle, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall } from '@/lib/api'

// ---------- 通知偏好（统一服务端用户偏好；管理台提示与扩展归位角标共用） ----------

type NotifyStyle = 'toast' | 'silent'

const NOTIFY_OPTIONS: Array<{ key: NotifyStyle; title: string; desc: string }> = [
    { key: 'toast', title: '轻提示', desc: '整理完成后短暂提示；扩展显示工具栏归位角标（默认）' },
    { key: 'silent', title: '静默', desc: '不打扰——变更只记入版本历史，随时可去版本历史撤销' },
]

export function NotifyCard() {
    const { cfg } = useShell()
    const [style, setStyle] = useState<NotifyStyle>('toast')
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        apiCall<{ notifyStyle?: NotifyStyle }>(cfg, '/settings/prefs')
            .then(r => setStyle(r.notifyStyle ?? 'toast'))
            .catch(() => undefined)
    }, [cfg])

    const pick = async (key: NotifyStyle) => {
        if (key === style || saving) return
        const prev = style
        setStyle(key) // 乐观更新，失败回退
        setSaving(true)
        try {
            await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ notifyStyle: key }) })
            setNotifyStyle(key) // 同步内存缓存，整理提示立即按新档位生效
        } catch (e) {
            setStyle(prev)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="text-sm">
            <ul className="divide-border/60 divide-y">
                {NOTIFY_OPTIONS.map(o => (
                    <li key={o.key}>
                        <button
                            onClick={() => void pick(o.key)}
                            className={cn(
                                'flex w-full items-center gap-4 py-3.5 text-left transition-colors',
                                style === o.key ? '' : 'hover:bg-accent/40 rounded-lg',
                            )}
                        >
                            <div className="min-w-0 flex-1">
                                <p className="flex items-center gap-2 text-sm font-medium">
                                    {o.title}
                                    {o.key === 'toast' && (
                                        <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                                            默认
                                        </Badge>
                                    )}
                                </p>
                                <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{o.desc}</p>
                            </div>
                            <span
                                className={cn(
                                    'flex size-5 shrink-0 items-center justify-center rounded-full border',
                                    style === o.key
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-input',
                                )}
                            >
                                {style === o.key && <Check className="size-3" />}
                            </span>
                        </button>
                    </li>
                ))}
            </ul>
            <p className="text-muted-foreground mt-2 text-[11px]">
                通知方式统一在管理台设置，应用于当前服务账号的管理台整理提示与扩展归位角标；整理记录仍可在版本历史撤销。
            </p>
        </div>
    )
}
