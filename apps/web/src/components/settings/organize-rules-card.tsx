import { useEffect, useState } from 'react'
import { Input } from '@/components/ui/input'
import { Btn, Switch, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { ApiError, apiCall } from '@/lib/api'

export function OrganizeRulesCard() {
    const { cfg } = useShell()
    const [rules, setRules] = useState<string[]>([])
    const [draft, setDraft] = useState('')
    const [loaded, setLoaded] = useState(false)
    const [preferExisting, setPreferExisting] = useState(false)
    /** D125 已应用的大类骨架（整库预览按它复用；可清空重新设计） */
    const [taxonomy, setTaxonomy] = useState<Array<{ name: string }> | null>(null)
    const [confirmReset, setConfirmReset] = useState(false)

    useEffect(() => {
        apiCall<{
            organizeRules?: string[]
            preferExistingDirs?: boolean
            organizeTaxonomy?: { categories?: Array<{ name: string }> } | null
        }>(cfg, '/settings/prefs')
            .then(r => {
                setRules(r.organizeRules ?? [])
                setPreferExisting(r.preferExistingDirs === true)
                setTaxonomy(r.organizeTaxonomy?.categories ?? null)
            })
            .catch(() => undefined)
            .finally(() => setLoaded(true))
    }, [cfg])

    /** D125：清空大类骨架 → 下次整库预览重新设计（已建目录与书签不受影响） */
    const resetTaxonomy = async () => {
        try {
            await apiCall(cfg, '/settings/prefs', {
                method: 'PATCH',
                body: JSON.stringify({ organizeTaxonomy: null }),
            })
            setTaxonomy(null)
            setConfirmReset(false)
            toast.ok('已清空大类骨架，下次整库预览会重新设计')
        } catch (e) {
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const savePrefer = async (v: boolean) => {
        const prev = preferExisting
        setPreferExisting(v)
        try {
            await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ preferExistingDirs: v }) })
        } catch (e) {
            setPreferExisting(prev)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const save = async (next: string[]) => {
        const prev = rules
        setRules(next)
        try {
            await apiCall(cfg, '/settings/prefs', { method: 'PATCH', body: JSON.stringify({ organizeRules: next }) })
        } catch (e) {
            setRules(prev)
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    return (
        <div className="text-sm">
            <p className="text-muted-foreground mb-2 text-xs">
                这些规则会注入整理 AI（如「同一文档的多个版本共存时不合并」）——在此手动添加，长期生效。
            </p>
            <div className="mb-3 flex items-center justify-between gap-4 rounded-lg bg-muted/40 px-3 py-2.5">
                <div className="min-w-0">
                    <p className="text-[13px] font-medium">已有目录优先</p>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                        开启 = 整理时把书签归入你现有的目录结构；关闭（默认）=
                        按内容重新规划一套更精简的分类，不受旧目录牵制。
                    </p>
                </div>
                <Switch checked={preferExisting} onChange={v => void savePrefer(v)} label="已有目录优先" />
            </div>
            <div className="mb-3 flex items-center justify-between gap-4 rounded-lg bg-muted/40 px-3 py-2.5">
                <div className="min-w-0">
                    <p className="text-[13px] font-medium">顶层大类骨架</p>
                    <p className="text-muted-foreground mt-0.5 text-xs">
                        {taxonomy && taxonomy.length > 0
                            ? `已固定 ${taxonomy.length} 个大类：${taxonomy.map(c => c.name).join('、')}。下次整库预览沿用这套结构。`
                            : '还没有固定骨架——首次整库预览会按内容设计一套大类，应用后自动固定。'}
                    </p>
                </div>
                {taxonomy && taxonomy.length > 0 && (
                    <Btn
                        className="h-8 shrink-0 px-3 text-xs"
                        onClick={() => {
                            if (!confirmReset) {
                                setConfirmReset(true)
                                window.setTimeout(() => setConfirmReset(false), 4000)
                                return
                            }
                            void resetTaxonomy()
                        }}
                        title="只清空大类骨架；已建的目录与书签不受影响"
                    >
                        {confirmReset ? '确认重新设计？' : '重新设计大类'}
                    </Btn>
                )}
            </div>
            <ul className="divide-border/60 divide-y">
                {rules.map(r => (
                    <li key={r} className="flex items-center gap-3 py-2.5">
                        <span className="min-w-0 flex-1 text-[13px]">{r}</span>
                        <button
                            className="text-muted-foreground hover:text-destructive text-xs"
                            onClick={() => void save(rules.filter(x => x !== r))}
                        >
                            删除
                        </button>
                    </li>
                ))}
                {loaded && rules.length === 0 && (
                    <li className="text-muted-foreground py-2.5 text-xs">
                        还没有规则——例如添加「同一文档的不同版本永远共存，不要合并」。
                    </li>
                )}
            </ul>
            <div className="mt-2 flex gap-1.5">
                <Input
                    className="h-8 flex-1 text-xs"
                    placeholder="添加整理规则，例如：工作相关书签永远放「工作」目录"
                    value={draft}
                    onChange={e => setDraft(e.target.value)}
                    onKeyDown={e => {
                        if (e.key === 'Enter' && draft.trim()) {
                            void save([...rules, draft.trim()])
                            setDraft('')
                        }
                    }}
                />
                <Btn
                    className="h-8 px-3 text-xs"
                    onClick={() => {
                        if (!draft.trim()) return
                        void save([...rules, draft.trim()])
                        setDraft('')
                    }}
                >
                    添加
                </Btn>
            </div>
        </div>
    )
}
