/**
 * 设置：一级入口列表 + 二级页面（#settings/<sub>）。
 * D67：连接类配置收敛到插件 options「服务」分区——管理台是服务端托管的页面，
 * 天然"已在服务端"，只保留账号安全（改密码/令牌/退出）与运行时偏好。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import {
    Bell,
    Bot,
    Check,
    ChevronRight,
    Copy,
    Database,
    Download,
    FileUp,
    KeyRound,
    Library,
    Loader2,
    Plug,
    Plus,
    ScrollText,
    Settings as SettingsIcon,
    ShieldAlert,
    ShieldCheck,
    Sparkles,
    Trash2,
    Upload,
    UsersRound,
    Webhook,
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
    Btn,
    EmptyHint,
    NumberedPagination,
    PageScroll,
    Switch,
    downloadBlob,
    setNotifyStyle,
    timeAgo,
    toast,
} from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { PROVIDERS } from '@mf/ai'
import { MODULES } from '@/lib/modules'
import { isMock } from '@/lib/mock'
import { SystemAdminCard } from '@/pages/system-admin'
import { SectionTitle } from '@/components/settings/section-title'
import { StorageCard } from '@/components/settings/storage-card'
import {
    ApiError,
    apiCall,
    apiDownloadBlob,
    apiPostHtml,
    auth,
    fetchers,
    storeToken,
    type ProviderConfigRow,
    type SensitiveAuditResult,
    type SensitiveAuditTier,
    type SensitiveWordRow,
    type TokenRow,
} from '@/lib/api'

const SECTIONS: Array<{
    sub: string
    icon: ReactNode
    title: string
    desc: string
    content: () => ReactNode
    adminOnly?: boolean
}> = [
    {
        sub: 'system',
        icon: <UsersRound className="size-4" />,
        title: '系统管理',
        desc: '开放注册 / 用户与权限 / 按用户导出',
        content: () => <SystemAdminCard />,
        adminOnly: true,
    },
    {
        sub: 'modules',
        icon: <Sparkles className="size-4" />,
        title: '功能模块',
        desc: '导航站 / AI 接入的开关（收纳盒与整理随书签库内置）',
        content: () => <ModulesCard />,
    },
    {
        sub: 'notify',
        icon: <Bell className="size-4" />,
        title: '通知偏好',
        desc: '统一设置管理台整理提示与扩展归位角标',
        content: () => <NotifyCard />,
    },
    {
        sub: 'organize-rules',
        icon: <Sparkles className="size-4" />,
        title: '整理偏好',
        desc: 'AI 记住的整理规则，可查看 / 删除（原型 12）',
        content: () => <OrganizeRulesCard />,
    },
    {
        sub: 'learning',
        icon: <Sparkles className="size-4" />,
        title: 'AI 学习',
        desc: '私有分类记忆、模型版本与新分类候选（D129）',
        content: () => <LearningCard />,
    },
    {
        sub: 'account',
        icon: <KeyRound className="size-4" />,
        title: '账号与安全',
        desc: '修改密码 / 令牌管理 / 退出登录（D67）',
        content: () => <AccountCard />,
    },
    {
        sub: 'ai',
        icon: <Database className="size-4" />,
        title: 'AI 模型',
        desc: 'BYOK 供应商，驱动整理与摘要',
        content: () => <ProvidersCard />,
    },
    {
        sub: 'mcp',
        icon: <Bot className="size-4" />,
        title: 'MCP 接入',
        desc: '资料库对 AI 工具开放：Claude / Cursor 检索与阅读全文（D64）',
        content: () => <McpCard />,
    },
    {
        sub: 'materials',
        icon: <Library className="size-4" />,
        title: '资料库',
        desc: '转资料后书签处理：默认移出书签库，可改为保留（D101）',
        content: () => <MaterialPolicyCard />,
    },
    {
        sub: 'privacy',
        icon: <ShieldCheck className="size-4" />,
        title: '隐私保护',
        desc: '域名清单：不抓取、不送 AI、不出站',
        content: () => <PrivacyCard />,
    },
    {
        sub: 'sensitive',
        icon: <ShieldAlert className="size-4" />,
        title: '敏感内容',
        desc: '词表 + 漏判体检：命中即不进 AI（D123）',
        content: () => <SensitiveCard />,
    },
    {
        sub: 'data',
        icon: <Download className="size-4" />,
        title: '数据',
        desc: 'JSON / HTML 导入导出，随时带走',
        content: () => <DataCard />,
    },
    {
        sub: 'webhooks',
        icon: <Webhook className="size-4" />,
        title: '集成与自动化',
        desc: '出站 Webhook：收藏动作触发外部工具',
        content: () => <WebhooksCard />,
    },
    {
        sub: 'audit',
        icon: <ScrollText className="size-4" />,
        title: '操作日志',
        desc: '账号安全、配置、发布与系统管理记录',
        content: () => <AuditCard />,
    },
]

export function Settings() {
    const { sub, go } = useRoute()
    const { cfg, serverInfo, currentUser } = useShell()
    const sections = SECTIONS.filter(s => !s.adminOnly || currentUser?.isAdmin)
    const active = sections.some(s => s.sub === sub) ? (sub as string) : sections[0]!.sub
    const activeDef = sections.find(s => s.sub === active)!

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active])

    return (
        <PageScroll>
            <header className="mb-5">
                <h2 className="flex items-center gap-2 text-lg font-bold tracking-tight">
                    <SettingsIcon className="size-4" /> 设置
                </h2>
                <p className="text-muted-foreground mt-1 text-[13px]">
                    {serverInfo ? `${cfg.serverUrl} · ${serverInfo.form} · v${serverInfo.version}` : cfg.serverUrl}
                </p>
            </header>

            <div className="grid grid-cols-1 gap-5 md:grid-cols-[200px_1fr]">
                {/* 左：分区子导航 */}
                <aside className="hidden md:block">
                    <div className="md:sticky md:top-24 space-y-0.5">
                        {sections.map(s => (
                            <button
                                key={s.sub}
                                onClick={() => go('settings', undefined, s.sub)}
                                className={cn(
                                    'flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13px] transition-colors',
                                    active === s.sub
                                        ? 'bg-accent font-medium text-foreground'
                                        : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                                )}
                            >
                                <span className="shrink-0">{s.icon}</span>
                                <span className="min-w-0 flex-1 truncate text-left">{s.title}</span>
                            </button>
                        ))}
                    </div>
                </aside>

                {/* 移动端分区 chips */}
                <div className="flex flex-wrap items-center gap-1.5 md:hidden">
                    {sections.map(s => (
                        <button
                            key={s.sub}
                            onClick={() => go('settings', undefined, s.sub)}
                            className={cn(
                                'rounded-full px-2.5 py-1 text-xs transition-colors',
                                active === s.sub
                                    ? 'bg-primary font-medium text-primary-foreground'
                                    : 'bg-muted/70 text-muted-foreground',
                            )}
                        >
                            {s.title}
                        </button>
                    ))}
                </div>

                {/* 右：当前分区内容 */}
                <div className="min-w-0">
                    <h2 className="mb-4 text-sm font-semibold">{activeDef.title}</h2>
                    {activeDef.content()}
                </div>
            </div>
        </PageScroll>
    )
}

/** 设置面板内区块标题（全站统一）：text-xs font-semibold，右侧可挂动作按钮 */
function ModulesCard() {
    const { modules, setModules } = useShell()
    return (
        <div className="text-sm">
            <ul className="divide-border/60 divide-y">
                {MODULES.map(m => (
                    <li key={m.id} className="flex items-center gap-4 py-3.5">
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium">{m.title}</p>
                            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{m.desc}</p>
                        </div>
                        <Switch
                            checked={modules[m.id]}
                            onChange={v => setModules({ ...modules, [m.id]: v })}
                            label={m.title}
                        />
                    </li>
                ))}
            </ul>
            <p className="text-muted-foreground mt-2 text-[11px]">
                关闭只隐藏入口、停用任务；书签库是核心，不可关闭；数据永不删除。
            </p>
        </div>
    )
}

// ---------- 整理偏好（原型 12：偏好记忆可见性——查看 / 删除已记忆规则） ----------

function LearningCard() {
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

function OrganizeRulesCard() {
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

// ---------- 通知偏好（统一服务端用户偏好；管理台提示与扩展归位角标共用） ----------

type NotifyStyle = 'toast' | 'silent'

const NOTIFY_OPTIONS: Array<{ key: NotifyStyle; title: string; desc: string }> = [
    { key: 'toast', title: '轻提示', desc: '整理完成后短暂提示；扩展显示工具栏归位角标（默认）' },
    { key: 'silent', title: '静默', desc: '不打扰——变更只记入版本历史，随时可去版本历史撤销' },
]

function NotifyCard() {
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

// ---------- 连接与令牌 ----------

/**
 * D67 账号与安全：修改密码 / 令牌管理（补 §10⑥ UI）/ 退出登录。
 * 连接类配置（服务形态/地址/账号登录）已收敛到插件 options「服务」分区——
 * 管理台是服务端托管页面，只管"当前会话的身份与凭据"。
 */
function AccountCard() {
    const { cfg, setCfg, serverInfo, refreshBadges, connected, currentUser } = useShell()
    const me = currentUser
    const [oldPw, setOldPw] = useState('')
    const [newPw, setNewPw] = useState('')
    const [confirmPw, setConfirmPw] = useState('')
    const [pwErr, setPwErr] = useState('')
    const [pwBusy, setPwBusy] = useState(false)
    const [pwOk, setPwOk] = useState(false)
    const [tokens, setTokens] = useState<TokenRow[] | null>(null)
    const [revoking, setRevoking] = useState<string | null>(null)
    const [tokenPage, setTokenPage] = useState(1)
    const tokenPages = Math.max(1, Math.ceil((tokens?.length ?? 0) / 10))
    const visibleTokenPage = Math.min(tokenPage, tokenPages)

    useEffect(() => {
        if (isMock()) {
            setTokens([
                {
                    token_id: 'tok-demo',
                    current: true,
                    label: '本机浏览器（演示）',
                    created_at: new Date().toISOString(),
                    expires_at: null,
                    revoked_at: null,
                    last_used_at: new Date().toISOString(),
                },
                {
                    token_id: 'tok-ext',
                    label: '扩展 · Chrome（演示）',
                    created_at: new Date(Date.now() - 86400_000 * 3).toISOString(),
                    expires_at: null,
                    revoked_at: null,
                    last_used_at: new Date(Date.now() - 3600_000).toISOString(),
                },
            ])
            return
        }
        void refreshTokens()
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    const refreshTokens = async () => {
        try {
            const r = await fetchers.tokens(cfg)
            setTokens(
                r.tokens
                    .filter(t => !t.revoked_at && (!t.expires_at || new Date(t.expires_at).getTime() > Date.now()))
                    .sort(
                        (a, b) =>
                            Number(!!b.current) - Number(!!a.current) ||
                            (b.last_used_at ?? b.created_at).localeCompare(a.last_used_at ?? a.created_at),
                    ),
            )
        } catch {
            setTokens(null)
        }
    }

    /** 错误码 → 一行可行动文案 */
    const pwErrText = (msg: string): string => {
        if (msg === 'invalid_password') return '当前密码不对，再想想？'
        if (msg === 'password_too_short_min_8') return '新密码至少 8 位'
        if (msg === 'rate_limited') return '尝试过于频繁，已被限速，稍后再试'
        if (msg === 'env_password_managed_externally')
            return '密码由部署环境变量 ADMIN_PASSWORD 管理，请在部署配置中修改'
        if (msg === 'unauthorized') return '登录态已过期，请重新登录'
        return `修改失败：${msg}`
    }

    const changePassword = async () => {
        setPwErr('')
        setPwOk(false)
        if (!oldPw || !newPw) {
            setPwErr('请填写当前密码与新密码')
            return
        }
        if (newPw.length < 8) {
            setPwErr('新密码至少 8 位')
            return
        }
        if (newPw !== confirmPw) {
            setPwErr('两次输入的新密码不一致')
            return
        }
        setPwBusy(true)
        try {
            await auth.changePassword(cfg, oldPw, newPw)
            setPwOk(true)
            setOldPw('')
            setNewPw('')
            setConfirmPw('')
            toast.ok('密码已更新，其他设备无需重新登录（令牌仍有效）')
        } catch (e) {
            setPwErr(pwErrText(e instanceof ApiError ? e.message : String(e)))
        } finally {
            setPwBusy(false)
        }
    }

    const revoke = async (tokenId: string, label: string | null) => {
        setRevoking(tokenId)
        try {
            await fetchers.revokeToken(cfg, tokenId)
            toast.ok(`已撤销「${label ?? tokenId.slice(0, 8)}」，该设备下次请求需重新登录`)
            await refreshTokens()
        } catch (e) {
            toast.err(e instanceof ApiError ? e.message : String(e))
        } finally {
            setRevoking(null)
        }
    }

    const logout = async () => {
        try {
            await apiCall(cfg, '/auth/logout', { method: 'POST' })
        } catch {
            /* 离线也照常清除本地 */
        }
        // D68 修复「退出不干净」：退出=本设备忘记全部已记忆凭据。mf-tokens 里可能存在
        // 历史变体键（localhost/带斜杠等——指向同一物理服务器的不同 URL 字符串），精确清
        // cfg.serverUrl 命中不了它们，之后切地址/reload 会经 loadConfig 的 tokenFor 兜底链
        // 免登录复活会话。语义取舍：全量清除 > 切换免重登的便利（信任优先）。
        localStorage.removeItem('mf-tokens')
        storeToken('', true)
        sessionStorage.clear()
        toast.ok('已退出登录')
        setTimeout(() => {
            window.location.replace('/')
        }, 400)
    }

    return (
        <div className="space-y-6 text-sm">
            {/* 当前身份条 */}
            <div className="bg-muted/40 flex flex-wrap items-center gap-2 rounded-xl p-4">
                <span className={cn('size-1.5 rounded-full', connected ? 'bg-emerald-500' : 'bg-red-400')} />
                <span className="font-medium">{me?.username ?? '本机管理员'}</span>
                <Badge variant="secondary">{me ? (me.isAdmin ? '系统管理员' : '普通用户') : '当前会话'}</Badge>
                <span className="text-muted-foreground text-xs">{cfg.serverUrl}</span>
                {serverInfo && <span className="text-muted-foreground text-xs">v{serverInfo.version}</span>}
                <button className="text-destructive ml-auto text-xs hover:underline" onClick={() => void logout()}>
                    退出登录
                </button>
            </div>

            {/* 修改密码 */}
            <div>
                <SectionTitle>修改密码</SectionTitle>
                <p className="text-muted-foreground mb-2 text-[11px]">
                    当前账号密码；修改后重新登录用新密码，其他已登录设备不受影响
                </p>
                <div className="grid gap-2 sm:grid-cols-3">
                    <Input
                        type="password"
                        placeholder="当前密码"
                        aria-invalid={!!pwErr}
                        value={oldPw}
                        onChange={e => {
                            setOldPw(e.target.value)
                            if (pwErr) setPwErr('')
                        }}
                    />
                    <Input
                        type="password"
                        placeholder="新密码（≥8 位）"
                        aria-invalid={!!pwErr}
                        value={newPw}
                        onChange={e => {
                            setNewPw(e.target.value)
                            if (pwErr) setPwErr('')
                        }}
                    />
                    <Input
                        type="password"
                        placeholder="确认新密码"
                        value={confirmPw}
                        onChange={e => setConfirmPw(e.target.value)}
                    />
                </div>
                {pwErr && <p className="text-destructive mt-2 text-[11px]">{pwErr}</p>}
                <div className="mt-3">
                    <Btn primary onClick={() => void changePassword()} disabled={pwBusy || pwOk}>
                        {pwBusy ? <Loader2 className="animate-spin" /> : <KeyRound />} {pwOk ? '已更新' : '更新密码'}
                    </Btn>
                </div>
            </div>

            {/* 令牌管理（补 §10⑥：签发端点早已齐备，此前无 UI） */}
            <div>
                <SectionTitle
                    right={
                        <Btn
                            disabled={!tokens || !tokens.some(t => t.current) || tokens.length < 2 || revoking !== null}
                            onClick={async () => {
                                if (
                                    !window.confirm(
                                        '撤销其他所有登录会话？其他浏览器、扩展及使用这些令牌的工具需要重新登录，当前会话保留。',
                                    )
                                )
                                    return
                                setRevoking('others')
                                try {
                                    if (isMock()) {
                                        setTokens(items => items?.filter(t => t.current) ?? null)
                                        setTokenPage(1)
                                        toast.ok('已撤销其他会话（演示）')
                                        return
                                    }
                                    const r = await apiCall<{ revoked: number }>(cfg, '/auth/tokens/revoke-others', {
                                        method: 'POST',
                                    })
                                    toast.ok(`已撤销 ${r.revoked} 个其他会话`)
                                    setTokenPage(1)
                                    await refreshTokens()
                                } catch {
                                    toast.err('撤销失败，请重试')
                                } finally {
                                    setRevoking(null)
                                }
                            }}
                        >
                            撤销其他会话
                        </Btn>
                    }
                >
                    登录会话 / 访问令牌
                </SectionTitle>
                <p className="text-muted-foreground mb-2 text-[11px]">
                    仅显示有效会话；每次登录独立签发，有效期通常为 30 天，多条记录不代表多台设备。
                </p>
                {tokens === null ? (
                    <EmptyHint>令牌列表不可用（未登录或离线）</EmptyHint>
                ) : tokens.length === 0 ? (
                    <EmptyHint>暂无活跃令牌</EmptyHint>
                ) : (
                    <div>
                        {tokens.slice((visibleTokenPage - 1) * 10, visibleTokenPage * 10).map((t, index) => (
                            <div key={t.token_id}>
                                {index > 0 && <div className="bg-border/60 h-px" aria-hidden="true" />}
                                <div className="data-row flex items-center gap-3 px-2 py-2.5">
                                    <div className="min-w-0 flex-1">
                                        <p className="flex items-center gap-2 text-[13px] font-medium">
                                            <span className="truncate">
                                                {t.label === 'device'
                                                    ? '未命名客户端'
                                                    : t.label === 'extension'
                                                      ? '浏览器扩展'
                                                      : t.label === 'web-admin'
                                                        ? '管理台浏览器'
                                                        : (t.label ?? '未命名客户端')}
                                            </span>
                                            {t.current && <Badge variant="secondary">当前会话</Badge>}
                                        </p>
                                        <p className="text-muted-foreground text-[11px]">
                                            签发 {timeAgo(t.created_at)}
                                            {t.last_used_at ? ` · 最近使用 ${timeAgo(t.last_used_at)}` : ' · 尚未使用'}
                                            {t.expires_at
                                                ? ` · ${new Date(t.expires_at) > new Date() ? `${new Date(t.expires_at).toLocaleDateString()} 到期` : '已过期'}`
                                                : ' · 长期有效'}
                                        </p>
                                    </div>
                                    {t.token_id === 'tok-demo' && isMock() ? null : (
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            disabled={revoking === t.token_id}
                                            onClick={() => void revoke(t.token_id, t.label)}
                                        >
                                            {revoking === t.token_id ? '撤销中…' : '撤销'}
                                        </Button>
                                    )}
                                </div>
                            </div>
                        ))}
                        <NumberedPagination
                            label="登录会话分页"
                            page={visibleTokenPage}
                            total={tokens.length}
                            pageSize={10}
                            onPageChange={setTokenPage}
                        />
                    </div>
                )}
            </div>
        </div>
    )
}

// ---------- AI 供应商（BYOK · D31） ----------

const PURPOSES: Array<{
    key: 'organize' | 'summarize' | 'embedding'
    label: string
    short: string
    desc: string
    hint?: string
}> = [
    { key: 'organize', label: '整理用途（分类 / 改名 / 合并建议）', short: '整理', desc: '自动归类、整理内容时调用' },
    { key: 'summarize', label: '摘要 / 标签（L1）', short: '摘要 / 标签', desc: '生成内容摘要、自动打标签' },
    {
        key: 'embedding',
        label: 'Embedding（聚类 / 语义检索前置）',
        short: 'Embedding',
        desc: '语义检索所需的向量编码',
        hint: '⚠️ 必须用专门的 embedding 模型，不能复用对话模型',
    },
]

/** 供应商标识色：已知品牌给固定色相，其余按 id 哈希 */
const PROVIDER_HUES: Record<string, number> = {
    deepseek: 215,
    zhipu: 262,
    zai: 285,
    aliyun: 205,
    kimi: 320,
    minimax: 345,
    volcano: 15,
    tencent: 240,
    xiaomi: 355,
    openai: 168,
    anthropic: 25,
    ollama: 95,
}

function providerHue(id: string): number {
    if (PROVIDER_HUES[id] !== undefined) return PROVIDER_HUES[id]
    let h = 0
    for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) % 360
    return h
}

// 已抓取官方 logo 的供应商（assets/web public/providers/，Dashscope 质量不达标 + 自定义走字母块兜底）
const PROVIDER_LOGO: Record<string, string> = {
    deepseek: '/providers/deepseek.png',
    bigmodel: '/providers/bigmodel.png',
    zai: '/providers/zai.svg',
    'moonshot-cn': '/providers/moonshot.png',
    'moonshot-intl': '/providers/moonshot.png',
    minimax: '/providers/minimax.png',
    'volcengine-ark': '/providers/volcengine.svg',
    'tencent-tokenhub': '/providers/tencent.png',
    'xiaomi-mimo': '/providers/mimo.png',
    openai: '/providers/openai.png',
    anthropic: '/providers/anthropic.png',
    ollama: '/providers/ollama.png',
}

function ProviderTile({ id, name, size = 'sm' }: { id: string; name?: string; size?: 'sm' | 'md' }) {
    const logo = PROVIDER_LOGO[id]
    const letter = (name ?? id).trim()[0]?.toUpperCase() ?? '?'
    const hue = providerHue(id)
    const cls = size === 'md' ? 'size-8 rounded-lg text-xs' : 'size-5 rounded text-[9px]'
    // 有官方 logo：白底圆角块 + 原始比例居中（各厂商 logo 风格差异大，统一容器统一留白）
    if (logo) {
        return (
            <span
                className={cn(
                    'border-border/60 bg-background inline-flex shrink-0 items-center justify-center overflow-hidden',
                    cls,
                    size === 'md' ? 'p-1' : 'p-0.5',
                )}
                aria-hidden
            >
                <img src={logo} alt="" className="size-full object-contain" draggable={false} loading="lazy" />
            </span>
        )
    }
    // 无 logo（自定义/未收录）：字母色块兜底
    return (
        <span
            className={cn('inline-flex shrink-0 items-center justify-center font-bold text-white', cls)}
            style={{ background: `hsl(${hue} 42% 46%)` }}
            aria-hidden
        >
            {letter}
        </span>
    )
}

function ProvidersCard() {
    const { cfg } = useShell()
    const [rows, setRows] = useState<ProviderConfigRow[]>([])
    const [formOpen, setFormOpen] = useState(false)
    const [editing, setEditing] = useState<ProviderConfigRow | null>(null)
    const [presetId, setPresetId] = useState<string>('deepseek')
    const [baseUrl, setBaseUrl] = useState(PROVIDERS.find(p => p.id === 'deepseek')?.baseUrl ?? '')
    const [apiKey, setApiKey] = useState('')
    const [models, setModels] = useState<Record<string, string>>({})
    const [busy, setBusy] = useState(false)

    const preset = PROVIDERS.find(p => p.id === presetId)

    const load = useCallback(() => {
        fetchers
            .providers(cfg)
            .then(setRows)
            .catch(() => setRows([]))
    }, [cfg])
    useEffect(load, [load])

    const pickPreset = (id: string) => {
        setPresetId(id)
        const p = PROVIDERS.find(x => x.id === id)
        if (p?.baseUrl) setBaseUrl(p.baseUrl)
    }

    const startEdit = (r: ProviderConfigRow) => {
        setEditing(r)
        setFormOpen(true)
        setPresetId(r.provider_id)
        setBaseUrl(r.base_url)
        setApiKey('') // 不回显明文（A4-2）；留空=保持原 Key
        setModels(r.purpose_models ?? {})
    }

    const newItem = () => {
        setEditing(null)
        setFormOpen(false)
        setPresetId('deepseek')
        setBaseUrl(PROVIDERS.find(p => p.id === 'deepseek')?.baseUrl ?? '')
        setApiKey('')
        setModels({})
    }

    const test = async () => {
        if (!baseUrl) return
        try {
            const r = await apiCall<{ ok: boolean; sample?: string; error?: string }>(cfg, '/settings/providers/test', {
                method: 'POST',
                body: JSON.stringify({
                    baseUrl,
                    apiKey: apiKey || undefined,
                    model: models.organize ?? preset?.models[0],
                }),
            })
            if (r.ok) toast.ok(`连接通过${r.sample ? ` · 回复样例：${r.sample.slice(0, 40)}` : ''}`)
            else toast.err(`连接失败：${r.error ?? '未知错误'}`)
        } catch (e) {
            toast.err(`测试失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const save = async () => {
        if (!baseUrl) return
        setBusy(true)
        try {
            await apiCall(cfg, '/settings/providers', {
                method: 'POST',
                body: JSON.stringify({
                    id: editing?.id,
                    providerId: presetId,
                    baseUrl,
                    apiKey: apiKey || null, // null=服务端 COALESCE 保持原 Key
                    purposeModels: models,
                    enabled: true,
                }),
            })
            toast.ok(editing ? '供应商已更新' : '供应商已添加（Key 加密保存，仅服务端使用）')
            newItem()
            load()
        } catch (e) {
            const m = e instanceof ApiError ? e.message : String(e)
            toast.err(
                m.includes('MF_SECRET_KEY')
                    ? '保存失败：需要先在部署环境设置 MF_SECRET_KEY（≥16 字符）才能加密保存 Provider Key'
                    : `保存失败：${m}`,
            )
        } finally {
            setBusy(false)
        }
    }

    const providerName = (id: string) => PROVIDERS.find(p => p.id === id)?.name ?? id

    // 在线模型列表：按供应商行自动拉取（GET /settings/providers/:id/models，Key 在服务端解密使用）
    const [liveModels, setLiveModels] = useState<Record<string, { models?: string[]; error?: string }>>({})
    const loadLiveModels = useCallback(
        (rowId: string) => {
            apiCall<{ models: string[] }>(cfg, `/settings/providers/${rowId}/models`)
                .then(r => setLiveModels(prev => ({ ...prev, [rowId]: { models: r.models } })))
                .catch(e =>
                    setLiveModels(prev => ({
                        ...prev,
                        [rowId]: { error: e instanceof ApiError ? e.message : String(e) },
                    })),
                )
        },
        [cfg],
    )
    useEffect(() => {
        for (const r of rows) {
            if (r.enabled && liveModels[r.id] === undefined) loadLiveModels(r.id)
        }
    }, [rows, liveModels, loadLiveModels])

    /** 用途 → 当前承担的「供应商 · 模型」 */
    const ownerOf = (
        key: 'organize' | 'summarize' | 'embedding',
    ): { rowId: string; providerId: string; model: string; label: string } | null => {
        for (const r of rows) {
            const model = r.purpose_models?.[key]
            if (r.enabled && model)
                return {
                    rowId: r.id,
                    providerId: r.provider_id,
                    model,
                    label: `${providerName(r.provider_id)} · ${model}`,
                }
        }
        return null
    }

    /** 用途分配的写入目标：已有归属用归属行；尚未分配时落到第一个启用的供应商行（首次分配入口，按 created_at 序） */
    const purposeTarget = (key: 'organize' | 'summarize' | 'embedding') => {
        const owner = ownerOf(key)
        if (owner) return owner
        const first = rows.find(r => r.enabled)
        return first ? { rowId: first.id, providerId: first.provider_id, model: '' } : null
    }

    /** 切换用途归属：改写对应供应商的 purpose_models 并整包保存（即时生效） */
    const assignPurpose = async (key: 'organize' | 'summarize' | 'embedding', model: string) => {
        const target = purposeTarget(key)
        const row = target ? rows.find(r => r.id === target.rowId) : undefined
        if (!target || !row) return
        const purposeModels = { ...(row.purpose_models ?? {}), [key]: model }
        try {
            await apiCall(cfg, '/settings/providers', {
                method: 'POST',
                body: JSON.stringify({
                    id: row.id,
                    providerId: row.provider_id,
                    baseUrl: row.base_url,
                    apiKey: null,
                    purposeModels,
                    enabled: true,
                }),
            })
            toast.ok('用途分配已更新，即时生效')
            load()
        } catch (e) {
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    // 用途分配的输入草稿（onChange 更新、失焦/回车提交；未编辑时显示已保存值）
    const [purposeDraft, setPurposeDraft] = useState<Record<string, string>>({})
    const purposeOptionsFor = (ownerRowId: string, providerId: string) =>
        [
            ...new Set([
                ...(PROVIDERS.find(p => p.id === providerId)?.models ?? []),
                ...(liveModels[ownerRowId]?.models ?? []),
            ]),
        ].sort()

    return (
        <div className="text-sm">
            {/* 供应商 */}
            <section>
                <SectionTitle
                    right={
                        !formOpen && (
                            <Btn
                                onClick={() => {
                                    newItem()
                                    setFormOpen(true)
                                }}
                            >
                                <Plus /> 添加供应商
                            </Btn>
                        )
                    }
                >
                    供应商
                </SectionTitle>
                {rows.length === 0 && !formOpen ? (
                    <EmptyHint>还没有供应商——点「添加供应商」，从下拉里挑一家即可</EmptyHint>
                ) : (
                    <ul className="divide-border/60 divide-y">
                        {rows.map(r => (
                            <li
                                key={r.id}
                                className={cn(
                                    'flex items-center gap-3 rounded-lg py-3.5 transition-colors',
                                    r.enabled ? 'bg-accent/40 px-3 -mx-3' : 'px-1',
                                )}
                            >
                                <ProviderTile id={r.provider_id} name={providerName(r.provider_id)} size="md" />
                                <div className="min-w-0 flex-1">
                                    <p className="flex items-center gap-2 truncate text-[13px] font-semibold">
                                        {providerName(r.provider_id)}
                                        <Badge variant={r.enabled ? 'success' : 'outline'} className="shrink-0">
                                            {r.enabled ? '启用' : '停用'}
                                        </Badge>
                                        {r.has_key && (
                                            <span className="text-muted-foreground text-xs font-normal">
                                                · Key 已存
                                            </span>
                                        )}
                                    </p>
                                    <p className="text-muted-foreground truncate font-mono text-[11px]">{r.base_url}</p>
                                    {Object.keys(r.purpose_models ?? {}).length > 0 && (
                                        <p className="text-muted-foreground truncate text-[11px]">
                                            {Object.entries(r.purpose_models)
                                                .map(([k, v]) => `${k}: ${v}`)
                                                .join(' · ')}
                                        </p>
                                    )}
                                </div>
                                <Btn size="xs" onClick={() => startEdit(r)}>
                                    编辑
                                </Btn>
                            </li>
                        ))}
                    </ul>
                )}
                <p className="text-muted-foreground mt-3 text-[11px] leading-relaxed">
                    AI 请求只发往你填写的地址；隐私域名永不送 AI。Key 加密保存，仅服务端使用。
                </p>
            </section>

            <div aria-hidden className="border-border/50 my-7 border-t" />

            {/* 用途分配：默认显示的核心设置 */}
            <section>
                <SectionTitle>用途分配</SectionTitle>
                <p className="text-muted-foreground text-[13px]">同一供应商可承担多个用途；切换即时生效。</p>
                <ul className="divide-border/60 mt-2 divide-y">
                    {PURPOSES.map(pu => {
                        const owner = ownerOf(pu.key)
                        const target = purposeTarget(pu.key)
                        const model = purposeDraft[pu.key] !== undefined ? purposeDraft[pu.key] : (owner?.model ?? '')
                        const options = target ? purposeOptionsFor(target.rowId, target.providerId) : []
                        const commit = () => {
                            const v = (purposeDraft[pu.key] ?? '').trim()
                            setPurposeDraft(prev => {
                                const next = { ...prev }
                                delete next[pu.key]
                                return next
                            })
                            if (target && v && v !== target.model) void assignPurpose(pu.key, v)
                        }
                        return (
                            <li key={pu.key} className="flex items-center justify-between gap-6 py-3.5">
                                <div className="min-w-0">
                                    <p className="text-sm font-medium">{pu.short}</p>
                                    <p className="text-muted-foreground mt-0.5 text-xs">{pu.desc}</p>
                                    {pu.hint && (
                                        <p className="mt-1 text-[11px] text-amber-600 dark:text-amber-400">{pu.hint}</p>
                                    )}
                                </div>
                                <div className="w-64 shrink-0">
                                    <Input
                                        list={`purpose-models-${pu.key}`}
                                        className="h-8 font-mono text-xs"
                                        placeholder={target ? '选择或输入模型 id' : '先在上方启用供应商'}
                                        disabled={!target}
                                        value={model}
                                        onChange={e => setPurposeDraft(prev => ({ ...prev, [pu.key]: e.target.value }))}
                                        onBlur={commit}
                                        onKeyDown={e => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
                                    />
                                    <datalist id={`purpose-models-${pu.key}`}>
                                        {options.map(o => (
                                            <option key={o} value={o} />
                                        ))}
                                    </datalist>
                                    <p className="text-muted-foreground mt-0.5 text-[11px]">
                                        {owner
                                            ? `供应商：${providerName(owner.providerId)}`
                                            : target
                                              ? `将分配到 ${providerName(target.providerId)}`
                                              : '未分配'}
                                    </p>
                                </div>
                            </li>
                        )
                    })}
                </ul>
            </section>

            {/* 添加 / 编辑凭据弹窗 */}
            <Dialog open={formOpen} onOpenChange={setFormOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>{editing ? '编辑供应商' : '添加供应商'}</DialogTitle>
                        <DialogDescription>
                            选择内置预设后 BaseURL 自动带出；保存后在「用途分配」里指定各用途使用的模型。
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-3.5">
                        <div className="space-y-1">
                            <label className="text-muted-foreground block text-xs">供应商</label>
                            <Select value={presetId} onValueChange={pickPreset}>
                                <SelectTrigger className="w-full">
                                    <SelectValue placeholder="选择内置供应商" />
                                </SelectTrigger>
                                <SelectContent>
                                    {PROVIDERS.filter(p => !p.template).map(p => (
                                        <SelectItem key={p.id} value={p.id}>
                                            <span className="flex items-center gap-2">
                                                <ProviderTile id={p.id} name={p.name} size="sm" />
                                                {p.name}
                                            </span>
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1">
                            <label className="text-muted-foreground block text-xs">BaseURL</label>
                            <Input
                                className="font-mono text-xs"
                                value={baseUrl}
                                onChange={e => setBaseUrl(e.target.value)}
                                placeholder={preset?.baseUrlNote ?? 'https://api.example.com/v1'}
                            />
                            {preset?.keyUrl && (
                                <a
                                    className="text-muted-foreground inline-block text-[11px] hover:underline"
                                    href={preset.keyUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    ↗ 前往获取 API Key（{preset.name}）
                                </a>
                            )}
                        </div>
                        <div className="space-y-1">
                            <label className="text-muted-foreground block text-xs">
                                API Key{editing?.has_key ? '（已保存 · 留空保持不变）' : ''}
                            </label>
                            <Input
                                className="w-72 font-mono text-xs"
                                type="password"
                                value={apiKey}
                                onChange={e => setApiKey(e.target.value)}
                                placeholder="sk-…"
                            />
                        </div>
                        <Btn onClick={() => void test()} disabled={!baseUrl}>
                            <Plug /> 测试连接
                        </Btn>
                    </div>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn onClick={newItem}>取消</Btn>
                        </DialogClose>
                        <Btn primary onClick={() => void save()} disabled={busy || !baseUrl}>
                            {busy && <Loader2 className="animate-spin" />}
                            {editing ? '更新' : '保存'}
                        </Btn>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}

// ---------- 隐私域名清单 ----------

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

function WebhooksCard() {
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

// ---------- 存储用量面板 ----------

// ---------- 隐私域名清单 ----------

function PrivacyCard() {
    const { cfg, refreshBadges } = useShell()
    const [patterns, setPatterns] = useState<string[]>([])
    const [input, setInput] = useState('')
    const [removeTarget, setRemoveTarget] = useState<string | null>(null)

    const load = useCallback(() => {
        fetchers
            .privacyRules(cfg)
            .then(r => setPatterns(r.patterns))
            .catch(() => setPatterns([]))
    }, [cfg])
    useEffect(load, [load])

    const update = async (
        body: { add?: string[]; remove?: string[] },
        okText: (purged: { bookmarks: number; snapshots: number } | null) => string,
    ) => {
        try {
            const r = await apiCall<{ patterns: string[]; purged: { bookmarks: number; snapshots: number } | null }>(
                cfg,
                '/privacy/rules',
                { method: 'POST', body: JSON.stringify(body) },
            )
            setPatterns(r.patterns)
            toast.ok(okText(r.purged))
            refreshBadges()
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const add = () => {
        if (!input.trim()) return
        void update({ add: [input.trim()] }, () => `已添加 ${input.trim()}`)
        setInput('')
    }

    return (
        <div className="text-sm">
            <SectionTitle>域名清单</SectionTitle>
            <div className="mb-3 flex gap-1.5">
                <Input
                    className="h-8 flex-1 text-xs"
                    value={input}
                    placeholder="*.example.com 或 example.com，回车添加"
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && add()}
                />
                <Btn onClick={add}>
                    <Plus /> 添加
                </Btn>
            </div>
            {patterns.length === 0 ? (
                <EmptyHint>清单为空（默认内置清单未加载？）</EmptyHint>
            ) : (
                <div className="divide-border/60 max-h-96 divide-y overflow-y-auto">
                    {patterns.map(p => (
                        <div key={p} className="flex items-center gap-2 px-1 py-2.5 text-[13px]">
                            <code className="flex-1 truncate font-mono text-xs">{p}</code>
                            <button
                                className="text-destructive shrink-0 rounded p-1 hover:underline"
                                title="从清单移除（若为内置规则，服务端会保留）"
                                onClick={() => setRemoveTarget(p)}
                            >
                                <Trash2 className="size-3.5" />
                            </button>
                        </div>
                    ))}
                </div>
            )}
            <p className="text-muted-foreground mt-2 text-[11px] leading-relaxed">
                清单内的站点：只存 URL · 不抓正文 · 不送 AI · 不生成快照 · 不出现在公开导航站。
            </p>

            {/* 移除确认：规则变化默认清理存量内容（A1-5），必须让用户知情 */}
            <Dialog open={removeTarget !== null} onOpenChange={open => !open && setRemoveTarget(null)}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>移除隐私规则「{removeTarget}」？</DialogTitle>
                        <DialogDescription>
                            移除后，匹配该规则的站点将<b>不再受隐私保护</b>（可被抓取 / 送 AI / 生成快照 /
                            出现在公开导航站）。
                            同时默认会清理这些站点的存量正文、摘要与快照（已发送给第三方的数据无法追回）。
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn>取消</Btn>
                        </DialogClose>
                        <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => {
                                const t = removeTarget
                                setRemoveTarget(null)
                                if (t)
                                    void update({ remove: [t] }, purged =>
                                        purged
                                            ? `已移除并清理存量：书签内容 ${purged.bookmarks} 条 · 快照 ${purged.snapshots} 个`
                                            : '已移除该规则',
                                    )
                            }}
                        >
                            <Trash2 /> 移除并清理存量
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}

// ---------- D123 敏感内容治理（词表 + 漏判体检） ----------

const TIER_META: Record<SensitiveAuditTier, { label: string; cls: string }> = {
    hit: { label: '已命中', cls: 'border-destructive/40 text-destructive' },
    high: { label: '高', cls: 'border-amber-500/40 text-amber-600' },
    medium: { label: '中', cls: 'border-border text-muted-foreground' },
    low: { label: '低', cls: 'border-border text-muted-foreground/70' },
}

const hostOfUrl = (url: string): string => {
    try {
        return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    } catch {
        return url
    }
}

function SensitiveCard() {
    const { cfg } = useShell()
    const [words, setWords] = useState<SensitiveWordRow[]>([])
    const [builtinCount, setBuiltinCount] = useState(0)
    const [input, setInput] = useState('')
    const [audit, setAudit] = useState<SensitiveAuditResult | null>(null)
    const [scanning, setScanning] = useState(false)
    const [busy, setBusy] = useState(false)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [page, setPage] = useState(1)
    /** D124 语义第二道闸开关：默认随扫描一起启用（不可用时服务端如实返回原因，不影响结果） */
    const [semantic, setSemantic] = useState(true)

    const loadWords = useCallback(() => {
        fetchers
            .sensitiveWords(cfg)
            .then(r => {
                setWords(r.words)
                setBuiltinCount(r.builtinCount)
            })
            .catch(() => undefined)
    }, [cfg])
    useEffect(loadWords, [loadWords])

    /** 体检 = 纯本地判定（零网络 / 零 LLM）；默认勾选「已命中 + 高」，中/低留给人确认 */
    const scan = async (silent = false) => {
        setScanning(true)
        try {
            const r = await fetchers.sensitiveAudit(cfg, { semantic })
            setAudit(r)
            setSelected(new Set(r.candidates.filter(c => c.tier === 'hit' || c.tier === 'high').map(c => c.bookmarkId)))
            setPage(1)
            if (!silent) {
                const sem =
                    r.semantic?.layer.available && r.semantic.flagged > 0 ? `，语义闸补出 ${r.semantic.flagged} 条` : ''
                toast.ok(
                    r.candidates.length === 0
                        ? `扫描 ${r.scanned} 条：没有发现可疑条目`
                        : `扫描 ${r.scanned} 条：发现 ${r.candidates.length} 条可疑（已勾选高置信${sem}）`,
                )
            }
        } catch (e) {
            if (!silent) toast.err(`扫描失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setScanning(false)
        }
    }

    const mark = async (ids: string[]) => {
        if (ids.length === 0 || busy) return
        setBusy(true)
        try {
            const r = await fetchers.markSensitivePrivate(cfg, ids)
            toast.ok(`已标私密 ${r.marked} 条并移入「${r.folderName}」，可在版本历史整批撤销`)
            await scan(true)
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const ignore = async (ids: string[]) => {
        if (ids.length === 0 || busy) return
        setBusy(true)
        try {
            await fetchers.ignoreSensitive(cfg, ids)
            toast.ok(`已忽略 ${ids.length} 条，下次体检不再列出`)
            await scan(true)
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const addWord = async (pattern: string) => {
        const raw = pattern.trim()
        if (!raw || busy) return
        setBusy(true)
        try {
            const r = await fetchers.addSensitiveWord(cfg, raw)
            setInput('')
            toast.ok(r.created ? `已加入词表：${r.pattern}` : `词表已有：${r.pattern}`)
            loadWords()
            if (audit) await scan(true)
        } catch (e) {
            toast.err(`加入失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const removeWord = async (id: string, pattern: string) => {
        setBusy(true)
        try {
            await fetchers.deleteSensitiveWord(cfg, id)
            toast.ok(`已从词表移除：${pattern}`)
            loadWords()
        } catch (e) {
            toast.err(`移除失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const toggle = (id: string) => {
        setSelected(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            return next
        })
    }

    const pageSize = 10
    const candidates = audit?.candidates ?? []
    const pageRows = candidates.slice((page - 1) * pageSize, page * pageSize)
    const allChecked = pageRows.length > 0 && pageRows.every(c => selected.has(c.bookmarkId))

    return (
        <div className="text-sm">
            <p className="text-muted-foreground mb-3 text-[13px] leading-relaxed">
                命中词表的条目<b>不会进入 AI</b>（整理时保持原位）；漏判靠这里发现——扫描只读本地库，不抓取、不送模型。
            </p>

            <SectionTitle
                right={
                    <span className="flex items-center gap-2">
                        <label className="text-muted-foreground flex cursor-pointer items-center gap-1 text-[11px]">
                            <input
                                type="checkbox"
                                data-semantic-toggle
                                className="size-3.5 accent-[var(--primary)]"
                                checked={semantic}
                                onChange={e => setSemantic(e.target.checked)}
                            />
                            语义闸
                        </label>
                        {selected.size > 0 && (
                            <Btn primary size="xs" disabled={busy} onClick={() => void mark([...selected])}>
                                <ShieldCheck className="size-3.5" /> 全部标私密（{selected.size}）
                            </Btn>
                        )}
                        <Btn size="xs" disabled={scanning} onClick={() => void scan()}>
                            {scanning ? (
                                <Loader2 className="size-3.5 animate-spin" />
                            ) : (
                                <Sparkles className="size-3.5" />
                            )}
                            扫描书签库
                        </Btn>
                    </span>
                }
            >
                漏判体检
            </SectionTitle>

            {!audit ? (
                <EmptyHint>
                    {scanning ? '正在扫描…' : '还没有扫描结果——点右上「扫描书签库」检查词表接不住的条目'}
                </EmptyHint>
            ) : (
                <>
                    <div
                        data-audit-counts
                        className="text-muted-foreground mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
                    >
                        <span>扫描 {audit.scanned} 条</span>
                        <span>已命中 {audit.counts.hit}</span>
                        <span>高置信 {audit.counts.high}</span>
                        <span>中 {audit.counts.medium}</span>
                        <span>低 {audit.counts.low}</span>
                    </div>
                    {audit.semantic && (
                        <div
                            data-semantic-state={audit.semantic.layer.available ? 'ready' : audit.semantic.layer.reason}
                            data-semantic-coverage={`${audit.semantic.layer.embedded}/${audit.semantic.layer.eligible}`}
                            className="bg-muted/40 text-muted-foreground mb-3 rounded-md px-2.5 py-1.5 text-[11px] leading-relaxed"
                        >
                            {audit.semantic.layer.available ? (
                                <>
                                    语义闸已生效：敏感原型 {audit.semantic.layer.sensitiveCount} 条 · 普通原型{' '}
                                    {audit.semantic.layer.normalCount} 条，向量覆盖 {audit.semantic.layer.embedded}/
                                    {audit.semantic.layer.eligible}；本轮判定 {audit.semantic.judged} 条，补出{' '}
                                    {audit.semantic.flagged} 条（余量阈值 {audit.semantic.layer.threshold}）
                                </>
                            ) : audit.semantic.layer.reason === 'no_vectors' ? (
                                <>
                                    语义闸待激活：当前没有书签向量（0/{audit.semantic.layer.eligible}
                                    ）。在部署环境配置本地 embedding 服务（EMBED_BASE_URL，如 Ollama +
                                    bge-m3）后，后台涓流会自动补齐向量
                                </>
                            ) : (
                                <>
                                    语义闸待激活：已知敏感样本不足（敏感原型 {audit.semantic.layer.sensitiveCount} 条 /
                                    需要 5 条以上），先让词表命中更多条目或等向量补齐
                                </>
                            )}
                        </div>
                    )}
                    {candidates.length === 0 ? (
                        <EmptyHint>没有发现可疑条目（词表 + 双信号都未命中）</EmptyHint>
                    ) : (
                        <>
                            <div className="text-muted-foreground grid grid-cols-[24px_1fr_150px_96px] items-center gap-2 border-b pb-1.5 text-[11px]">
                                <span>
                                    <input
                                        type="checkbox"
                                        aria-label="全选本页"
                                        className="size-3.5 accent-[var(--primary)]"
                                        checked={allChecked}
                                        onChange={() => {
                                            setSelected(prev => {
                                                const next = new Set(prev)
                                                for (const c of pageRows) {
                                                    if (allChecked) next.delete(c.bookmarkId)
                                                    else next.add(c.bookmarkId)
                                                }
                                                return next
                                            })
                                        }}
                                    />
                                </span>
                                <span>标题 / 信号</span>
                                <span className="truncate">域名</span>
                                <span className="text-right">操作</span>
                            </div>
                            <div>
                                {pageRows.map(c => (
                                    <div
                                        key={c.bookmarkId}
                                        data-audit-row={c.bookmarkId}
                                        data-audit-tier={c.tier}
                                        className="data-row grid grid-cols-[24px_1fr_150px_96px] items-center gap-2 py-2"
                                    >
                                        <input
                                            type="checkbox"
                                            aria-label={`选择 ${c.title}`}
                                            className="size-3.5 accent-[var(--primary)]"
                                            checked={selected.has(c.bookmarkId)}
                                            onChange={() => toggle(c.bookmarkId)}
                                        />
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                <Badge
                                                    variant="outline"
                                                    className={cn(
                                                        'shrink-0 px-1.5 py-0 text-[10px] font-normal',
                                                        TIER_META[c.tier].cls,
                                                    )}
                                                >
                                                    {TIER_META[c.tier].label}
                                                </Badge>
                                                <span className="truncate text-[13px]" title={c.title}>
                                                    {c.title || '（无标题）'}
                                                </span>
                                            </div>
                                            <p
                                                className="text-muted-foreground mt-0.5 truncate text-[11px]"
                                                title={c.signals.join(' · ')}
                                            >
                                                {c.signals.join(' · ')}
                                                {c.folderName ? ` · 在「${c.folderName}」` : ''}
                                            </p>
                                        </div>
                                        <span className="text-muted-foreground truncate text-[11px]" title={c.url}>
                                            {hostOfUrl(c.url)}
                                        </span>
                                        <span className="flex items-center justify-end gap-1">
                                            <Button
                                                variant="ghost"
                                                size="xs"
                                                title="标私密并移入私人收藏"
                                                disabled={busy}
                                                onClick={() => void mark([c.bookmarkId])}
                                            >
                                                <ShieldCheck className="size-3.5" />
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                size="xs"
                                                title="把该域名加入词表（以后直接拦）"
                                                disabled={busy}
                                                onClick={() => void addWord(hostOfUrl(c.url))}
                                            >
                                                <Plus className="size-3.5" />
                                            </Button>
                                            <Button
                                                variant="ghost"
                                                size="xs"
                                                title="不是敏感内容（不再列出）"
                                                disabled={busy}
                                                onClick={() => void ignore([c.bookmarkId])}
                                            >
                                                <Check className="size-3.5" />
                                            </Button>
                                        </span>
                                    </div>
                                ))}
                            </div>
                            <NumberedPagination
                                page={page}
                                total={candidates.length}
                                pageSize={pageSize}
                                onPageChange={setPage}
                            />
                        </>
                    )}
                </>
            )}

            <div className="mt-6">
                <SectionTitle>词表</SectionTitle>
                <div className="mb-3 flex gap-1.5">
                    <Input
                        className="h-8 flex-1 text-xs"
                        value={input}
                        placeholder="域名片段或标题词，如 example.xyz / 探花"
                        onChange={e => setInput(e.target.value)}
                        onKeyDown={e => e.key === 'Enter' && void addWord(input)}
                    />
                    <Btn onClick={() => void addWord(input)} disabled={busy || !input.trim()}>
                        <Plus /> 添加
                    </Btn>
                </div>
                {words.length === 0 ? (
                    <EmptyHint>还没有自定义词素（内置词表 {builtinCount} 条已在生效）</EmptyHint>
                ) : (
                    <div className="flex flex-wrap gap-1.5">
                        {words.map(w => (
                            <span
                                key={w.id}
                                className="bg-muted/60 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs"
                            >
                                <code className="font-mono">{w.pattern}</code>
                                <button
                                    className="text-muted-foreground hover:text-destructive rounded p-0.5"
                                    title="从词表移除"
                                    onClick={() => void removeWord(w.id, w.pattern)}
                                >
                                    <Trash2 className="size-3" />
                                </button>
                            </span>
                        ))}
                    </div>
                )}
                <p className="text-muted-foreground mt-2 text-[11px] leading-relaxed">
                    内置词表 {builtinCount} 条（代码常量，不可删）+ 自定义 {words.length} 条。命中即不进 AI
                    批次，整理时保持原位。
                </p>
            </div>
        </div>
    )
}

// ---------- 数据（导入 / 导出） ----------

function DataCard() {
    const { cfg } = useShell()
    const [importOpen, setImportOpen] = useState(false)

    const exportJson = async () => {
        try {
            const blob = await apiDownloadBlob(cfg, '/export/user')
            downloadBlob(blob, `my-favorites-export-${new Date().toISOString().slice(0, 10)}.json`)
            toast.ok('当前账号数据 JSON 已下载（不含凭据与二进制附件）')
        } catch (e) {
            toast.err(`导出失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }
    const exportHtml = async () => {
        try {
            const blob = await apiDownloadBlob(cfg, '/export/html')
            downloadBlob(blob, 'bookmarks.html')
            toast.ok('Netscape HTML 已下载（浏览器可直接再导入）')
        } catch (e) {
            toast.err(`导出失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const importJson = async (file: File) => {
        try {
            const body = JSON.parse(await file.text()) as unknown
            const r = await apiCall<{ restored: number; skipped: number }>(cfg, '/import/json', {
                method: 'POST',
                body: JSON.stringify(body),
            })
            toast.ok(`导入完成：恢复 ${r.restored} 条 · 跳过 ${r.skipped} 条（已存在/不合法）`)
        } catch (e) {
            toast.err(`导入失败：${e instanceof Error ? e.message : String(e)}`)
        }
    }

    const importHtml = async (file: File) => {
        try {
            const r = (await apiPostHtml(cfg, '/bookmarks/ingest/html', await file.text())) as {
                imported?: number
                skipped_duplicate?: number
            }
            toast.ok(`导入完成：${r.imported ?? 0} 条 · 重复跳过 ${r.skipped_duplicate ?? 0} 条（按规范 URL 幂等去重）`)
        } catch (e) {
            toast.err(`导入失败：${e instanceof Error ? e.message : String(e)}`)
        }
    }

    return (
        <div className="text-sm">
            <StorageCard />
            <div aria-hidden className="border-border/50 my-7 border-t" />
            <div>
                <SectionTitle>导出</SectionTitle>
                <div className="flex flex-wrap gap-2">
                    <Btn onClick={() => void exportJson()}>
                        <Download /> 导出 JSON
                    </Btn>
                    <Btn onClick={() => void exportHtml()}>
                        <Download /> 导出 HTML
                    </Btn>
                </div>
                <p className="text-muted-foreground mt-2.5 text-xs leading-relaxed">
                    JSON 导出当前账号的结构化内容（含私密，不含凭据与快照/封面二进制附件）；Netscape HTML
                    可直接导入任何浏览器。
                </p>
            </div>
            <div aria-hidden className="border-border/50 my-7 border-t" />
            <div>
                <SectionTitle>导入</SectionTitle>
                <Btn onClick={() => setImportOpen(true)}>
                    <Upload /> 导入书签…
                </Btn>
                <p className="text-muted-foreground mt-2.5 text-xs leading-relaxed">
                    支持本工具的 JSON 备份或浏览器的 Netscape HTML；按 URL 去重，直接归入对应目录（不进收纳盒）。
                </p>
            </div>
            <ImportDialog open={importOpen} onOpenChange={setImportOpen} onJson={importJson} onHtml={importHtml} />
        </div>
    )
}

function ImportDialog({
    open,
    onOpenChange,
    onJson,
    onHtml,
}: {
    open: boolean
    onOpenChange: (v: boolean) => void
    onJson: (f: File) => void
    onHtml: (f: File) => void
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-md">
                <DialogHeader>
                    <DialogTitle>导入书签</DialogTitle>
                    <DialogDescription>
                        支持本工具导出的 JSON 全量备份，或浏览器导出的 Netscape HTML。 导入按 URL
                        去重、直接归入对应目录（不进收纳盒）。
                    </DialogDescription>
                </DialogHeader>
                <div className="grid grid-cols-1 gap-3">
                    <label className="hover:bg-accent/40 flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-dashed p-6 text-sm transition-colors">
                        <FileUp className="text-muted-foreground size-6" />
                        选择 JSON 备份文件
                        <input
                            type="file"
                            accept=".json,application/json"
                            className="hidden"
                            onChange={e => {
                                const f = e.target.files?.[0]
                                if (f) {
                                    onJson(f)
                                    onOpenChange(false)
                                }
                            }}
                        />
                    </label>
                    <label className="hover:bg-accent/40 flex cursor-pointer flex-col items-center gap-2 rounded-xl border border-dashed p-6 text-sm transition-colors">
                        <FileUp className="text-muted-foreground size-6" />
                        选择 Netscape HTML（浏览器书签导出）
                        <input
                            type="file"
                            accept=".html,.htm,text/html"
                            className="hidden"
                            onChange={e => {
                                const f = e.target.files?.[0]
                                if (f) {
                                    onHtml(f)
                                    onOpenChange(false)
                                }
                            }}
                        />
                    </label>
                </div>
                <DialogFooter>
                    <DialogClose asChild>
                        <Btn>关闭</Btn>
                    </DialogClose>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

// ---------- 操作日志（D58：审计只读视图，服务端保留最近 1000 条） ----------

interface AuditEvent {
    id: number
    eventId: string
    kind: string
    detail: string | null
    source: string | null
    created_at: string
}

/** kind → 徽章文案 + 语义色（失效=红 / 限速=琥珀 / 正常=绿，规范同状态点） */
const AUDIT_KINDS: Record<
    string,
    { label: string; badge: 'destructive' | 'warning' | 'success' | 'secondary' | 'outline' }
> = {
    'auth.login': { label: '登录', badge: 'success' },
    'auth.failed': { label: '登录失败', badge: 'destructive' },
    'auth.rate_limited': { label: '限速', badge: 'warning' },
    'setup.done': { label: '初始化', badge: 'secondary' },
    'token.revoked': { label: '令牌', badge: 'secondary' },
    'provider.saved': { label: 'AI 配置', badge: 'outline' },
    'settings.changed': { label: '偏好', badge: 'outline' },
    'webhook.saved': { label: 'Webhook', badge: 'outline' },
    'webhook.removed': { label: 'Webhook', badge: 'outline' },
    'nav.published': { label: '发布', badge: 'outline' },
    'nav.unpublished': { label: '下线', badge: 'outline' },
    'system.registration_changed': { label: '注册设置', badge: 'secondary' },
    'user.created': { label: '添加用户', badge: 'secondary' },
    'user.updated': { label: '更新用户', badge: 'secondary' },
    'user.registered': { label: '账号注册', badge: 'secondary' },
    'user.exported': { label: '导出用户', badge: 'secondary' },
    'data.exported': { label: '导出数据', badge: 'secondary' },
    'bookmarks.dead_archived': { label: '归档失效', badge: 'warning' },
    'bookmarks.purge_archived': { label: '清空归档', badge: 'destructive' },
    'password.changed': { label: '修改密码', badge: 'secondary' },
}

function AuditCard() {
    const { cfg } = useShell()
    const [result, setResult] = useState<{
        events: AuditEvent[]
        total: number
        page: number
        totalPages: number
    } | null>(null)
    const [page, setPage] = useState(1)
    const [revision, setRevision] = useState(0)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState(false)

    useEffect(() => {
        let cancelled = false
        setLoading(true)
        setError(false)
        apiCall<NonNullable<typeof result>>(cfg, `/audit?page=${page}&limit=25`)
            .then(r => {
                if (!cancelled) setResult(r)
            })
            .catch(() => {
                if (!cancelled) setError(true)
            })
            .finally(() => {
                if (!cancelled) setLoading(false)
            })
        return () => {
            cancelled = true
        }
    }, [cfg, page, revision])

    const refresh = () => {
        setPage(1)
        setRevision(r => r + 1)
    }

    return (
        <div className="text-sm">
            <SectionTitle
                right={
                    <Btn onClick={refresh} disabled={loading}>
                        {loading ? '加载中…' : '刷新'}
                    </Btn>
                }
            >
                最近动作 · 只读
            </SectionTitle>
            {error ? (
                <div role="alert" className="flex items-center justify-between gap-3 py-4">
                    <span className="text-muted-foreground">操作日志加载失败，请重试。</span>
                    <Btn onClick={() => setRevision(r => r + 1)}>重试</Btn>
                </div>
            ) : result === null ? (
                <EmptyHint>加载中…</EmptyHint>
            ) : result.events.length === 0 ? (
                <EmptyHint>暂无记录</EmptyHint>
            ) : (
                <ul aria-label="操作日志列表" aria-busy={loading}>
                    {result.events.map((e, index) => {
                        const k = AUDIT_KINDS[e.kind] ?? { label: '其他操作', badge: 'secondary' as const }
                        return (
                            <li key={e.eventId}>
                                {index > 0 && <div className="bg-border/60 h-px" aria-hidden="true" />}
                                <div className="data-row flex items-start gap-3 px-2 py-2.5">
                                    <Badge
                                        variant={k.badge}
                                        title={`动作标识：${e.kind}`}
                                        className="w-[72px] shrink-0 justify-center"
                                    >
                                        {k.label}
                                    </Badge>
                                    <span className="min-w-0 flex-1 break-words">{e.detail || k.label}</span>
                                    <span className="text-muted-foreground hidden shrink-0 text-xs sm:inline">
                                        {e.source ?? ''}
                                    </span>
                                    <time
                                        className="text-muted-foreground w-[76px] shrink-0 text-right text-xs"
                                        title={new Date(e.created_at).toLocaleString('zh-CN', { hour12: false })}
                                        dateTime={e.created_at}
                                    >
                                        {timeAgo(e.created_at)}
                                    </time>
                                </div>
                            </li>
                        )
                    })}
                </ul>
            )}
            {result && !error && (
                <NumberedPagination
                    label="操作日志分页"
                    page={result.page}
                    total={result.total}
                    pageSize={25}
                    disabled={loading}
                    onPageChange={setPage}
                />
            )}
            <p className="text-muted-foreground mt-2 text-[11px]">
                记录账号安全、配置、发布与系统管理操作；各日志库保留最近 1000 条，不记录密码或令牌内容。
            </p>
        </div>
    )
}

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

function MaterialPolicyCard() {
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

/** D64 MCP 接入介绍：资料库对 AI 工具开放（端点 + 三工具 + 鉴权说明 + 连接器配置步骤） */
function McpCard() {
    const { cfg } = useShell()
    const endpoint = `${cfg.serverUrl.replace(/\/$/, '')}/api/v1/mcp`
    // 已登录时示例直接带真实令牌（自建单管理员场景，免手工替换）；未登录用占位符并指路
    const token = cfg.token ?? ''
    const example = JSON.stringify(
        { url: endpoint, headers: token ? { Authorization: `Bearer ${token}` } : {} },
        null,
        2,
    )
    const copy = (text: string, label: string): void => {
        void navigator.clipboard
            .writeText(text)
            .then(() => toast.ok(token ? `${label}已复制（含令牌，请妥善保管）` : `${label}已复制`))
            .catch(() => toast.err('复制失败'))
    }
    const tools: Array<{ name: string; desc: string }> = [
        { name: 'materials_search', desc: '关键词 / AI 分类 / 类型 / 标签检索（返回摘要级元数据）' },
        { name: 'materials_get', desc: '按 id 读取详情，含已存全文——AI 可直接阅读原文' },
        { name: 'materials_recent', desc: '最近入库 + 类型计数（「最近收藏了什么」类询问）' },
    ]
    return (
        <div className="space-y-5">
            <p className="text-muted-foreground text-[13px] leading-relaxed">
                资料库对 AI 工具开放：Claude、Cursor 等通过 MCP（Model Context Protocol）直接检索收藏、阅读已存全文。AI
                是资料库的一等消费者。
            </p>

            <div>
                <SectionTitle>端点</SectionTitle>
                <div className="bg-muted/60 flex items-center gap-2 rounded-xl px-3 py-2.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-xs">{endpoint}</code>
                    <Button variant="ghost" size="sm" onClick={() => copy(endpoint, '端点地址')}>
                        <Copy className="size-3.5" /> 复制
                    </Button>
                </div>
            </div>

            <div>
                <SectionTitle>可用工具</SectionTitle>
                <ul className="divide-y divide-border/40">
                    {tools.map(t => (
                        <li key={t.name} className="py-2 text-[13px]">
                            <code className="font-mono font-medium">{t.name}</code>
                            <p className="text-muted-foreground mt-0.5 text-xs leading-relaxed">{t.desc}</p>
                        </li>
                    ))}
                </ul>
            </div>

            <div>
                <SectionTitle>鉴权</SectionTitle>
                <div className="bg-muted/60 rounded-xl px-3 py-2.5 text-[13px] leading-relaxed">
                    {token ? (
                        <p>
                            无需单独的 API Key——MCP 与管理台登录同源，使用
                            <code className="font-mono"> Authorization: Bearer &lt;令牌&gt;</code>
                            （下方配置示例已包含当前登录令牌，含敏感信息请妥善保管、不要外发）。
                        </p>
                    ) : (
                        <>
                            <p>
                                服务端设置了管理员密码（或已完成首启设置）时，MCP 需要 Bearer
                                令牌——与管理台登录同源，无需单独的 API Key。登录管理台后复制下方示例并替换
                                <code className="font-mono"> &lt;令牌&gt;</code>{' '}
                                占位符（扩展端可在插件设置页登录后获取）。
                            </p>
                            <p className="text-muted-foreground mt-1.5">
                                服务端未设置密码（纯内网本地使用）时无需鉴权，直接连接；公网暴露务必设置密码。
                            </p>
                        </>
                    )}
                </div>
            </div>

            <div>
                <SectionTitle>接入步骤（Claude / Cursor）</SectionTitle>
                <ol className="text-muted-foreground list-decimal space-y-1.5 pl-5 text-[13px] leading-relaxed">
                    <li>复制下方接入配置示例（或端点地址）。</li>
                    <li>在客户端的 MCP 连接器（自定义连接器 / mcpServers）里粘贴为 URL。</li>
                    <li>
                        {token
                            ? '示例已包含当前登录令牌，粘贴即用。'
                            : '添加请求头 Authorization: Bearer <令牌>（按「鉴权」指引签发/替换）。'}
                    </li>
                </ol>
                <Button variant="outline" size="sm" className="mt-3" onClick={() => copy(example, '接入配置')}>
                    复制接入配置示例
                </Button>
            </div>

            <p className="text-muted-foreground text-[11px]">
                隐私说明：隐私域名与私密书签在资料层不存在，MCP 侧天然零暴露。
            </p>
        </div>
    )
}
