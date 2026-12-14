/**
 * D169：导航站设置表单（纯展示、受控）——内容 / 外观 / 访问 三块常显，其余收进「高级设置」折叠区。
 * 首屏只留换风格最常动的三样（模板 / 主题色 / 明暗）；保存按钮的标签与可用态由父级决定。
 */
import { useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Loader2, SlidersHorizontal } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionTitle } from '@/components/settings/section-title'
import { Btn, Switch, toast } from '@/components/shared'
import type { FolderTreeNode } from '@/lib/api'
import { countNonDefault, type NavConfigForm } from '@/lib/nav-config'
import { cn } from '@/lib/utils'

/** 主题色板（与 views/nav.ts 主题色白名单 #RRGGBB 同口径） */
const THEME_COLORS = [
    '#4f46e5',
    '#0e9384',
    '#f79009',
    '#e5484d',
    '#1a1d29',
    '#7c3aed',
    '#2563eb',
    '#059669',
    '#db2777',
    '#52525b',
]

/** 明暗三态 / 排序 / 搜索引擎选项（与服务端 views/nav.ts 枚举同形） */
const THEME_MODES = [
    { id: 'system', name: '跟随系统' },
    { id: 'light', name: '浅色' },
    { id: 'dark', name: '深色' },
] as const
const GROUP_SORTS = [
    { id: 'natural', name: '目录自然序' },
    { id: 'alpha', name: '字母序' },
    { id: 'click', name: '点击热度' },
] as const
const ITEM_SORTS = [
    { id: 'alpha', name: '标题字母序' },
    { id: 'click', name: '点击热度' },
    { id: 'added', name: '最近添加' },
] as const
const SEARCH_ENGINES = [
    { id: 'bing', name: '必应' },
    { id: 'baidu', name: '百度' },
    { id: 'google', name: 'Google' },
    { id: 'duckduckgo', name: 'DuckDuckGo' },
] as const

const TEMPLATES: Array<{ id: string; name: string; note: string }> = [
    { id: 'grid', name: '经典宫格', note: '分组宫格卡片，最像浏览器主页' },
    { id: 'list', name: '极简清单', note: '单列清单，信息密度最高' },
    { id: 'cards', name: '卡片瀑布流', note: '大卡片，摘要更完整' },
    { id: 'home', name: '个人主页', note: '问候 + 时钟 + 常用磁贴' },
]

export interface NavSiteFormProps {
    folders: FolderTreeNode[]
    title: string
    onTitle: (v: string) => void
    selected: Set<string>
    onSelected: (next: Set<string>) => void
    hasPassword: boolean
    password: string
    onPassword: (v: string) => void
    template: string
    onTemplate: (v: string) => void
    config: NavConfigForm
    onConfig: (next: NavConfigForm) => void
    /** 保存按钮：标签（含「已保存」态）/ 是否置灰 / 进行中 */
    saveLabel: string
    saveDisabled: boolean
    busy: boolean
    onSave: () => void
    /** 本次保存会走发布但没选目录：按钮旁的一行提示 */
    noScopeHint: boolean
}

export function NavSiteForm(props: NavSiteFormProps) {
    const {
        folders,
        title,
        onTitle,
        selected,
        onSelected,
        hasPassword,
        password,
        onPassword,
        template,
        onTemplate,
        config,
        onConfig,
        saveLabel,
        saveDisabled,
        busy,
        onSave,
        noScopeHint,
    } = props
    const [advancedOpen, setAdvancedOpen] = useState(false)
    const [cardDraft, setCardDraft] = useState({ title: '', url: '' })
    const tuned = countNonDefault(config)
    const patch = <K extends keyof NavConfigForm>(key: K, value: NavConfigForm[K]) =>
        onConfig({ ...config, [key]: value })

    const addCard = () => {
        const name = cardDraft.title.trim()
        if (!name || !/^https?:\/\//.test(cardDraft.url)) {
            toast.info('自定义卡片需要名称和 http(s) 链接')
            return
        }
        patch('customCards', [...config.customCards, { title: name, url: cardDraft.url }])
        setCardDraft({ title: '', url: '' })
    }

    return (
        <div className="space-y-3">
            <section className="bg-muted/40 space-y-4 rounded-xl p-4">
                <SectionTitle>内容</SectionTitle>
                <Field label="站点标题">
                    <Input value={title} onChange={e => onTitle(e.target.value)} className="max-w-sm" />
                </Field>
                <Field label="公开目录" hint="私密 / 归档 / 收纳盒永不公开">
                    <div className="flex flex-wrap gap-1.5">
                        {folders.map(f => (
                            <button
                                key={f.id}
                                aria-pressed={selected.has(f.id)}
                                onClick={() => {
                                    const next = new Set(selected)
                                    if (next.has(f.id)) next.delete(f.id)
                                    else next.add(f.id)
                                    onSelected(next)
                                }}
                                className={cn(
                                    'rounded-full border px-2.5 py-1 text-xs transition-colors',
                                    selected.has(f.id)
                                        ? 'border-primary/40 bg-primary text-primary-foreground'
                                        : 'border-border hover:bg-accent',
                                )}
                            >
                                {f.name} · {f.totalCount}
                            </button>
                        ))}
                        {folders.length === 0 && (
                            <span className="text-muted-foreground text-xs">暂无目录，先去书签库整理</span>
                        )}
                    </div>
                    {selected.size > 0 && (
                        <p className="text-muted-foreground mt-1.5 text-xs">
                            公开这 {selected.size} 个目录（含子目录）下的书签
                        </p>
                    )}
                </Field>
            </section>

            <section className="bg-muted/40 space-y-4 rounded-xl p-4">
                <SectionTitle>外观</SectionTitle>
                <div>
                    <p className="text-muted-foreground mb-1.5 text-xs">模板</p>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                        {TEMPLATES.map(t => (
                            <button
                                key={t.id}
                                onClick={() => onTemplate(t.id)}
                                title={t.note}
                                aria-pressed={template === t.id}
                                className={cn(
                                    'overflow-hidden rounded-xl text-left transition-colors',
                                    template === t.id ? 'bg-muted' : 'hover:bg-accent/50',
                                )}
                            >
                                <TemplateThumb id={t.id} />
                                <div className="flex items-center gap-1 px-2.5 py-2 text-xs font-semibold">
                                    {t.name}
                                    {template === t.id && <Check className="ml-auto size-3.5" />}
                                </div>
                            </button>
                        ))}
                    </div>
                </div>
                <Row label="主题色">
                    {THEME_COLORS.map(c => (
                        <button
                            key={c}
                            onClick={() => patch('themeColor', c)}
                            aria-label={`主题色 ${c}`}
                            aria-pressed={config.themeColor === c}
                            className={cn(
                                'size-6 rounded-lg border-2 transition-colors',
                                config.themeColor === c ? 'border-primary' : 'border-transparent',
                            )}
                            style={{ background: c }}
                        />
                    ))}
                </Row>
                <Row label="明暗">
                    <div className="bg-muted/60 flex gap-0.5 rounded-lg p-0.5">
                        {THEME_MODES.map(m => (
                            <button
                                key={m.id}
                                onClick={() => patch('themeMode', m.id)}
                                aria-pressed={config.themeMode === m.id}
                                className={cn(
                                    'rounded-md px-2.5 py-1 text-xs transition-colors',
                                    config.themeMode === m.id
                                        ? 'bg-primary font-medium text-primary-foreground'
                                        : 'text-muted-foreground hover:text-foreground',
                                )}
                            >
                                {m.name}
                            </button>
                        ))}
                    </div>
                </Row>
            </section>

            <section className="bg-muted/40 rounded-xl p-4">
                <SectionTitle>访问</SectionTitle>
                <Field
                    label="访问密码"
                    hint={hasPassword ? '已设置 · 留空保持不变' : '留空＝公开访问'}
                >
                    <Input
                        type="password"
                        value={password}
                        onChange={e => onPassword(e.target.value)}
                        placeholder={hasPassword ? '输入新密码可更换' : '可选，给分享链接加一层口令'}
                        autoComplete="new-password"
                        className="max-w-sm"
                    />
                </Field>
            </section>

            <div className="bg-muted/40 rounded-xl">
                <button
                    type="button"
                    aria-expanded={advancedOpen}
                    onClick={() => setAdvancedOpen(v => !v)}
                    className="data-row flex w-full items-center gap-2 rounded-xl px-4 py-3 text-left"
                >
                    {advancedOpen ? (
                        <ChevronDown className="size-4 shrink-0" />
                    ) : (
                        <ChevronRight className="size-4 shrink-0" />
                    )}
                    <SlidersHorizontal className="size-4 shrink-0" />
                    <span className="text-sm font-semibold">高级设置</span>
                    <span className="text-muted-foreground hidden text-xs sm:inline">
                        排序 · 搜索 · 显示细节 · 自定义卡片
                    </span>
                    {tuned > 0 && (
                        <span className="text-muted-foreground ml-auto text-xs">已调整 {tuned} 项</span>
                    )}
                </button>
                {advancedOpen && (
                    <>
                        <div className="border-border/40 mx-4 border-t" />
                        <div className="space-y-5 px-4 py-4">
                            <Group title="排序">
                                <Row label="组排序" hint="目录之间怎么排">
                                    <Select
                                        value={config.groupSort}
                                        onValueChange={v => patch('groupSort', v as NavConfigForm['groupSort'])}
                                    >
                                        <SelectTrigger size="sm" aria-label="组排序">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {GROUP_SORTS.map(s => (
                                                <SelectItem key={s.id} value={s.id}>
                                                    {s.name}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </Row>
                                <Row label="组内排序" hint="目录里的书签怎么排">
                                    <Select
                                        value={config.itemSort}
                                        onValueChange={v => patch('itemSort', v as NavConfigForm['itemSort'])}
                                    >
                                        <SelectTrigger size="sm" aria-label="组内排序">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {ITEM_SORTS.map(s => (
                                                <SelectItem key={s.id} value={s.id}>
                                                    {s.name}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </Row>
                            </Group>
                            <Group title="搜索">
                                <Row label="外搜引擎" hint="站内搜不到时跳转">
                                    <Select
                                        value={config.searchEngine}
                                        onValueChange={v => patch('searchEngine', v as NavConfigForm['searchEngine'])}
                                    >
                                        <SelectTrigger size="sm" aria-label="外搜引擎">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {SEARCH_ENGINES.map(s => (
                                                <SelectItem key={s.id} value={s.id}>
                                                    {s.name}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </Row>
                                <Row label="语义搜索" hint="需已配置 Embedding 模型；访客的搜索词会发送到该模型">
                                    <Switch
                                        checked={config.semanticSearch}
                                        onChange={v => patch('semanticSearch', v)}
                                        label="语义搜索"
                                    />
                                </Row>
                            </Group>
                            <Group title="显示细节">
                                <Row label="顶部「常用」大卡行" hint="点击最多的 8 个置顶">
                                    <Switch
                                        checked={config.showTopCards}
                                        onChange={v => patch('showTopCards', v)}
                                        label="顶部常用大卡行"
                                    />
                                </Row>
                                <Row label="书签摘要" hint="卡片下显示一行摘要">
                                    <Switch
                                        checked={config.showSummary}
                                        onChange={v => patch('showSummary', v)}
                                        label="书签摘要"
                                    />
                                </Row>
                                <Row label="失效快照标识" hint="失效书签标注「有快照」">
                                    <Switch
                                        checked={config.snapshotBadge}
                                        onChange={v => patch('snapshotBadge', v)}
                                        label="失效快照标识"
                                    />
                                </Row>
                                <Row label="页脚水印" hint="「由 my-favorites 生成」">
                                    <Switch
                                        checked={config.watermark}
                                        onChange={v => patch('watermark', v)}
                                        label="页脚水印"
                                    />
                                </Row>
                                <Row label="主页日期时钟" hint="仅个人主页模板">
                                    <Switch
                                        checked={config.showClock}
                                        onChange={v => patch('showClock', v)}
                                        label="主页日期时钟"
                                    />
                                </Row>
                            </Group>
                            <Group title="自定义卡片" hint="置顶「常用」组，可放任意链接">
                                {config.customCards.length > 0 && (
                                    <ul className="mb-2 space-y-1">
                                        {config.customCards.map((c, i) => (
                                            <li
                                                key={`${c.url}-${i}`}
                                                className="bg-muted/40 flex items-center gap-2 rounded-lg px-2.5 py-1 text-xs"
                                            >
                                                <span className="min-w-0 flex-1 truncate">
                                                    {c.title} ·{' '}
                                                    <span className="text-muted-foreground">{c.url}</span>
                                                </span>
                                                <button
                                                    className="text-muted-foreground hover:text-destructive"
                                                    onClick={() =>
                                                        patch(
                                                            'customCards',
                                                            config.customCards.filter((_, j) => j !== i),
                                                        )
                                                    }
                                                >
                                                    移除
                                                </button>
                                            </li>
                                        ))}
                                    </ul>
                                )}
                                <div className="flex flex-wrap gap-1.5">
                                    <Input
                                        className="h-7 w-36 text-xs"
                                        placeholder="名称"
                                        aria-label="自定义卡片名称"
                                        value={cardDraft.title}
                                        onChange={e => setCardDraft(d => ({ ...d, title: e.target.value }))}
                                    />
                                    <Input
                                        className="h-7 min-w-40 flex-1 text-xs"
                                        placeholder="https://…（可深链）"
                                        aria-label="自定义卡片链接"
                                        value={cardDraft.url}
                                        onChange={e => setCardDraft(d => ({ ...d, url: e.target.value }))}
                                    />
                                    <Btn size="xs" className="h-7" onClick={addCard}>
                                        ＋ 添加
                                    </Btn>
                                </div>
                            </Group>
                        </div>
                    </>
                )}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-3">
                {noScopeHint && <span className="text-muted-foreground text-xs">至少选择一个目录</span>}
                <Btn primary onClick={onSave} disabled={saveDisabled} title={saveDisabled ? undefined : '保存全部改动'}>
                    {busy ? <Loader2 className="animate-spin" /> : <Check />} {saveLabel}
                </Btn>
            </div>
        </div>
    )
}

/** 字段：标签（+ 一行说明）在上、控件在下 */
function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <div>
            <p className="text-muted-foreground mb-1.5 text-xs">
                {label}
                {hint && <span className="ml-2">{hint}</span>}
            </p>
            {children}
        </div>
    )
}

/** 行：标签（+ 一行说明）在左、控件在右（窄屏自动换行） */
function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
    return (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-2 first:pt-0 last:pb-0">
            <span className="text-[13px]">
                {label}
                {hint && <span className="text-muted-foreground ml-2 text-xs">{hint}</span>}
            </span>
            <div className="flex flex-wrap items-center gap-2">{children}</div>
        </div>
    )
}

/** 高级区里的一组（组内行之间有分割线） */
function Group({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
    return (
        <div>
            <p className="mb-1 text-xs font-semibold">
                {title}
                {hint && <span className="text-muted-foreground ml-2 font-normal">{hint}</span>}
            </p>
            <div className="divide-border/60 divide-y">{children}</div>
        </div>
    )
}

/** 模板缩略图（纯 CSS 示意；统一高度——四个并排时名称行才对齐） */
function TemplateThumb({ id }: { id: string }) {
    const box = 'rounded bg-border/70'
    return (
        <div className="bg-accent/60 flex h-14 items-center px-2.5">
            {id === 'list' && (
                <div className="w-full space-y-1">
                    <div className={cn(box, 'h-2 w-full')} />
                    <div className={cn(box, 'h-2 w-5/6')} />
                    <div className={cn(box, 'h-2 w-full')} />
                </div>
            )}
            {id === 'cards' && (
                <div className="grid w-full grid-cols-2 gap-1.5">
                    <div className={cn(box, 'h-3.5')} />
                    <div className={cn(box, 'h-3.5')} />
                    <div className={cn(box, 'h-3.5')} />
                    <div className={cn(box, 'h-3.5')} />
                </div>
            )}
            {id === 'home' && (
                <div className="grid w-full grid-cols-[1fr_2fr] items-center gap-1.5">
                    <div className={cn(box, 'h-8')} />
                    <div className="space-y-1">
                        <div className={cn(box, 'h-2.5 w-full')} />
                        <div className={cn(box, 'h-2.5 w-4/5')} />
                        <div className={cn(box, 'h-2.5 w-3/5')} />
                    </div>
                </div>
            )}
            {id === 'grid' && (
                <div className="grid w-full grid-cols-4 gap-1.5">
                    {Array.from({ length: 8 }).map((_, i) => (
                        <div key={i} className={cn(box, 'h-2.5')} />
                    ))}
                </div>
            )}
        </div>
    )
}
