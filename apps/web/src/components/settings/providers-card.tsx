import { useCallback, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { ExternalLink, Loader2, Plug, Plus } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Btn, EmptyHint, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { PROVIDERS } from '@mf/ai'
import { SectionTitle } from '@/components/settings/section-title'
import { ApiError, apiCall, fetchers, type ProviderConfigRow } from '@/lib/api'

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
        hint: '必须用专门的 embedding 模型，不能复用对话模型',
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

export function ProvidersCard() {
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
                                    <ExternalLink aria-hidden size={13} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 前往获取 API Key（{preset.name}）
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

