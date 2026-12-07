import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Check } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall } from '@/lib/api'

/** D101 转资料后书签处理策略：remove（默认，软移出隐藏，浏览器节点同步移除）/ keep（保留在原目录，双份并存） */
type MaterialBookmarkPolicy = 'remove' | 'keep'

const MATERIAL_POLICY_OPTIONS: Array<{ key: MaterialBookmarkPolicy; title: string; desc: string }> = [
    {
        key: 'remove',
        title: '移出书签库（推荐）',
        desc: '转资料后书签从目录树与浏览器收藏夹移除（软移出，可在资料页「恢复书签」找回）；资料库成为该内容的唯一落点。',
    },
    {
        key: 'keep',
        title: '保留在原目录',
        desc: '书签原地不动，资料与书签双份并存；对同一网址重复收藏不会重复入库。',
    },
]

export function MaterialPolicyCard() {
    const { cfg } = useShell()
    const [policy, setPolicy] = useState<MaterialBookmarkPolicy>('remove')
    const [saving, setSaving] = useState(false)

    useEffect(() => {
        apiCall<{ materialBookmarkPolicy?: MaterialBookmarkPolicy }>(cfg, '/settings/prefs')
            .then(r => setPolicy(r.materialBookmarkPolicy ?? 'remove'))
            .catch(() => undefined)
    }, [cfg])

    const pick = async (key: MaterialBookmarkPolicy) => {
        if (key === policy || saving) return
        const prev = policy
        setPolicy(key) // 乐观更新，失败回退
        setSaving(true)
        try {
            await apiCall(cfg, '/settings/prefs', {
                method: 'PATCH',
                body: JSON.stringify({ materialBookmarkPolicy: key }),
            })
            toast.ok(key === 'remove' ? '已切换：转资料后移出书签库' : '已切换：转资料后书签保留在原目录')
        } catch (e) {
            setPolicy(prev)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setSaving(false)
        }
    }

    return (
        <div className="text-sm">
            <ul className="divide-border/60 divide-y">
                {MATERIAL_POLICY_OPTIONS.map(o => (
                    <li key={o.key}>
                        <button
                            onClick={() => void pick(o.key)}
                            className={cn(
                                'flex w-full items-center gap-4 py-3.5 text-left transition-colors',
                                policy === o.key ? '' : 'hover:bg-accent/40 rounded-lg',
                            )}
                        >
                            <div className="min-w-0 flex-1">
                                <p className="flex items-center gap-2 text-sm font-medium">
                                    {o.title}
                                    {o.key === 'remove' && (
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
                                    policy === o.key
                                        ? 'border-primary bg-primary text-primary-foreground'
                                        : 'border-input',
                                )}
                            >
                                {policy === o.key && <Check className="size-3" />}
                            </span>
                        </button>
                    </li>
                ))}
            </ul>
            <p className="text-muted-foreground mt-2 text-[11px]">
                策略对所有转资料入口生效（显式「转资料」/ 收纳盒自动转资料 / 目录提取扫描 /
                整理任务分流）。已入库资料不受切换影响，历史条目维持原状。
            </p>
        </div>
    )
}
