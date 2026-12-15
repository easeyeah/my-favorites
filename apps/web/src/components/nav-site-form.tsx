/**
 * D169：导航站设置表单（纯展示、受控）——内容 / 外观 / 访问 三块常显，其余收进「高级设置」折叠区。
 * 首屏只留换风格最常动的三样（模板 / 主题色 / 明暗）；保存按钮的标签与可用态由父级决定。
 * D170：「公开范围」= 全部目录（默认，只挑不公开的）/ 指定目录 两种模式，目录经「选择目录」弹窗挑选——
 * 不再把全量目录平铺成胶囊（真实库上百个目录没人愿意用）。
 */
import { navTemplates, type NavTemplate } from '@mf/shared'
import { useState, type ReactNode } from 'react'
import {
    Check,
    ChevronDown,
    ChevronRight,
    ExternalLink,
    Loader2,
    Lock,
    Plus,
    SlidersHorizontal,
    TriangleAlert,
} from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SectionTitle } from '@/components/settings/section-title'
import { Btn, Switch, toast } from '@/components/shared'
import type { FolderTreeNode, NavScopePreview } from '@/lib/api'
import { countNonDefault, type NavConfigForm, type NavScopeForm } from '@/lib/nav-config'
import { NavFolderPicker } from './nav-folder-picker'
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

/** 公开范围两种模式（D170）：全部目录是默认——不再让用户在上百个目录里逐个挑 */
const SCOPE_MODES = [
    { id: 'all', name: '全部目录' },
    { id: 'custom', name: '指定目录' },
] as const

export interface NavSiteFormProps {
    /** 可选的目录（收纳盒以外，含空目录）；树是扁平的，带 parent_id */
    candidates: FolderTreeNode[]
    /** 公开范围（全部目录 / 指定目录）与两份集合 */
    scope: NavScopeForm
    onScope: (next: NavScopeForm) => void
    /** 全部目录模式下固定不公开的目录子树（收纳盒 + 私人收藏）——选择目录弹窗里锁定 */
    lockedIds: ReadonlySet<string>
    /** 「将公开 N 项」：'loading' 统计中 / 'error' 统计失败（如实说，不冒充 0）/ 对象 = 服务端现算结果 */
    preview: NavScopePreview | 'loading' | 'error'
    title: string
    onTitle: (v: string) => void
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
    /** D171：发布前预览——按当前表单值渲染公开页，新标签页打开（不发布、不记点击） */
    onPreview: () => void
    previewBusy: boolean
    /** 本次保存会走发布但范围里没有可公开的内容：按钮旁的一行提示（按模式给文案） */
    noScopeHint: string | null
}

export function NavSiteForm(props: NavSiteFormProps) {
    const {
        candidates,
        scope,
        onScope,
        lockedIds,
        preview,
        title,
        onTitle,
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
        onPreview,
        previewBusy,
        noScopeHint,
    } = props
    const [advancedOpen, setAdvancedOpen] = useState(false)
    const [cardDraft, setCardDraft] = useState({ title: '', url: '' })
    // 「选择目录」弹窗：exclude = 挑不公开的目录（全部目录模式）；include = 挑公开的目录（指定目录模式）
    const [picker, setPicker] = useState<'exclude' | 'include' | null>(null)
    const tuned = countNonDefault(config)
    const patch = <K extends keyof NavConfigForm>(key: K, value: NavConfigForm[K]) =>
        onConfig({ ...config, [key]: value })
    const nameOf = (id: string) => candidates.find(f => f.id === id)?.name ?? '已删除的目录'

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
                <Field label="公开范围" hint="私密 / 归档 / 已转资料 / 收纳盒永不公开">
                    <div className="space-y-4">
                        <Segmented
                            label="公开范围"
                            value={scope.mode}
                            options={SCOPE_MODES}
                            onChange={mode => onScope({ ...scope, mode })}
                        />
                        {scope.mode === 'all' ? (
                            <ScopeRow
                                label="不公开的目录"
                                hint="其余全部公开，含子目录与之后新建的目录"
                                lockedNote
                                ids={scope.excludeFolderIds}
                                nameOf={nameOf}
                                onRemove={id =>
                                    onScope({
                                        ...scope,
                                        excludeFolderIds: new Set([...scope.excludeFolderIds].filter(x => x !== id)),
                                    })
                                }
                                onPick={() => setPicker('exclude')}
                            />
                        ) : (
                            <ScopeRow
                                label="公开的目录"
                                hint="只公开选中的目录（含子目录）"
                                ids={scope.folderIds}
                                nameOf={nameOf}
                                onRemove={id =>
                                    onScope({
                                        ...scope,
                                        folderIds: new Set([...scope.folderIds].filter(x => x !== id)),
                                    })
                                }
                                onPick={() => setPicker('include')}
                            />
                        )}
                        <ScopeSummary preview={preview} />
                    </div>
                </Field>
                <NavFolderPicker
                    open={picker !== null}
                    onOpenChange={open => {
                        if (!open) setPicker(null)
                    }}
                    title={picker === 'include' ? '选择公开的目录' : '选择不公开的目录'}
                    description={
                        picker === 'include'
                            ? '勾选的目录连同子目录一起公开。'
                            : '勾选的目录连同子目录一起不公开，其余目录全部公开。'
                    }
                    candidates={candidates}
                    selected={picker === 'include' ? scope.folderIds : scope.excludeFolderIds}
                    lockedIds={picker === 'include' ? undefined : lockedIds}
                    onConfirm={next =>
                        onScope(
                            picker === 'include'
                                ? { ...scope, folderIds: next }
                                : { ...scope, excludeFolderIds: next },
                        )
                    }
                />
            </section>

            <section className="bg-muted/40 space-y-4 rounded-xl p-4">
                <SectionTitle>外观</SectionTitle>
                <div>
                    <p className="text-muted-foreground mb-1.5 text-xs">模板<span className="ml-2">{navTemplates.find(t => t.id === template)?.note}</span></p>
                    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                        {navTemplates.map(t => (
                            <button
                                key={t.id}
                                onClick={() => onTemplate(t.id)}
                                title={t.note}
                                aria-pressed={template === t.id}
                                className={cn(
                                    'overflow-hidden rounded-xl text-left transition-colors',
                                    template === t.id ? 'bg-primary/5 text-primary ring-2 ring-primary' : 'bg-background hover:bg-accent/50',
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
                    <Segmented
                        label="明暗"
                        value={config.themeMode}
                        options={THEME_MODES}
                        onChange={v => patch('themeMode', v)}
                    />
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
                                <Row label="书签摘要" hint="清单、个人主页与星轨桌面不显示摘要">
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
                {noScopeHint && <span className="text-muted-foreground text-xs">{noScopeHint}</span>}
                <Btn
                    onClick={onPreview}
                    disabled={previewBusy}
                    title="在新标签页查看当前配置的公开页效果（不会发布，访客看不到）"
                >
                    {previewBusy ? <Loader2 className="animate-spin" /> : <ExternalLink />} 预览
                </Btn>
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

/** 分段切换：明暗三态 / 公开范围两态共用同一形态（选中态品牌主色） */
function Segmented<T extends string>({
    label,
    value,
    options,
    onChange,
}: {
    label: string
    value: T
    options: ReadonlyArray<{ id: T; name: string }>
    onChange: (next: T) => void
}) {
    return (
        <div role="group" aria-label={label} className="bg-muted/60 flex w-fit gap-0.5 rounded-lg p-0.5">
            {options.map(m => (
                <button
                    key={m.id}
                    type="button"
                    onClick={() => onChange(m.id)}
                    aria-pressed={value === m.id}
                    className={cn(
                        'rounded-md px-2.5 py-1 text-xs transition-colors',
                        value === m.id
                            ? 'bg-primary font-medium text-primary-foreground'
                            : 'text-muted-foreground hover:text-foreground',
                    )}
                >
                    {m.name}
                </button>
            ))}
        </div>
    )
}

/** 公开范围下的目录清单：已选目录（可移除）+「选择目录」入口；全部目录模式多一行固定不公开说明 */
function ScopeRow({
    label,
    hint,
    lockedNote,
    ids,
    nameOf,
    onRemove,
    onPick,
}: {
    label: string
    hint: string
    lockedNote?: boolean
    ids: ReadonlySet<string>
    nameOf: (id: string) => string
    onRemove: (id: string) => void
    onPick: () => void
}) {
    return (
        <div>
            <p className="text-[13px]">
                {label}
                <span className="text-muted-foreground ml-2 text-xs">{hint}</span>
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {lockedNote && (
                    <span className="text-muted-foreground bg-muted inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs">
                        <Lock className="size-3" />
                        收纳盒、「私人收藏」及其子目录固定不公开
                    </span>
                )}
                {[...ids].map(id => (
                    <span
                        key={id}
                        className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs"
                    >
                        {nameOf(id)}
                        <button
                            type="button"
                            aria-label={`移除 ${nameOf(id)}`}
                            onClick={() => onRemove(id)}
                            className="text-muted-foreground hover:text-foreground -mr-1 rounded-full p-0.5"
                        >
                            ×
                        </button>
                    </span>
                ))}
                <Btn size="xs" onClick={onPick}>
                    <Plus /> 选择目录
                </Btn>
            </div>
        </div>
    )
}

/**
 * 「将公开 N 项书签」：服务端按真实发布口径现算，与发布结果同一份实现。
 * 统计中 / 统计失败如实说，不冒充 0；命中敏感词表的条数只提示不拦（D170）。
 */
function ScopeSummary({ preview }: { preview: NavScopePreview | 'loading' | 'error' }) {
    return (
        <div>
            <div className="border-border/40 border-t" />
            <p className="text-muted-foreground mt-2.5 text-xs" aria-live="polite">
                {preview === 'loading' && '正在统计将公开的书签…'}
                {preview === 'error' && '暂时统计不出将公开的书签（不影响保存，发布时服务端仍会校验）'}
                {typeof preview === 'object' && (
                    <>
                        将公开 <span className="text-foreground font-medium">{preview.itemCount.toLocaleString('zh-CN')}</span> 项书签
                        {' · '}
                        {preview.groupCount} 个分组 · 保留公开目录层级
                    </>
                )}
            </p>
            {typeof preview === 'object' && preview.sensitiveCount > 0 && (
                <p className="text-amber-700 mt-1 flex items-start gap-1.5 text-xs">
                    <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
                    <span>
                        其中 {preview.sensitiveCount.toLocaleString('zh-CN')} 条命中敏感词表但未标私密，公开前建议先去「设置 →
                        敏感内容」体检
                    </span>
                </p>
            )}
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

/** 缩略图按版式示意搜索、目录和站点在桌面上的相对位置。 */
function TemplateThumb({ id }: { id: NavTemplate }) {
    const rail = id === 'grid'
    const side = id === 'orbit' ? 50 : rail ? 26 : 0
    const x = side ? side + 6 : 0
    const cols = { grid: 4, home: 4, list: 1, cards: 5, coast: 4, journal: 2, board: 3, orbit: 5 }[id]
    const rows = id === 'board' ? 1 : id === 'cards' ? 4 : id === 'list' || id === 'orbit' ? 3 : 2
    const top = { grid: 30, home: 40, list: 16, cards: 15, coast: 34, journal: 30, board: 15, orbit: 0 }[id]
    const w = (160 - x + 4) / cols
    const h = (64 - top + 4) / rows
    return (
        <svg viewBox="0 0 160 64" aria-hidden="true" fill="currentColor" className="mt-2 h-16 w-full px-2 opacity-75">
            {id === 'list' && <rect x="132" width="28" height="64" rx="3" opacity=".22" />}
            {id === 'home' && (
                <g>
                    <text x="80" y="14" textAnchor="middle" fontSize="15" fontWeight="bold" opacity=".8">10:08</text>
                    <rect x="37" y="18" width="86" height="5" rx="2.5" opacity=".4" />
                    {Array.from({ length: 8 }, (_, i) => <circle key={i} cx={24 + 16 * i} cy="31" r="4" opacity=".32" />)}
                </g>
            )}
            {side > 0 && <rect width={side} height="64" rx="4" opacity=".22" />}
            {id === 'home' ? null : id === 'orbit' ? (
                <g><circle cx="25" cy="22" r="12" opacity=".7" /><rect x="5" y="41" width="40" height="6" rx="3" /></g>
            ) : (
                <g>
                    <rect x={x} width={id === 'list' ? 126 : 160 - x} height={top - 6} rx="3" opacity=".24" />
                    <rect x={id === 'journal' ? 6 : x + (160 - x) / 4} y={(top - 11) / 2} width={(160 - x) / 2} height="5" rx="2.5" opacity=".7" />
                    {id === 'journal' && <circle cx="134" cy="12" r="10" opacity=".55" />}
                </g>
            )}
            {id === 'grid' && <rect x="42" y="20" width="108" height="7" rx="3" opacity=".36" />}
            {Array.from({ length: cols * rows }, (_, i) => {
                return (
                    <g key={i} transform={`translate(${x + (i % cols) * w} ${top + Math.floor(i / cols) * h})`}>
                        {id === 'cards' ? (
                            <g opacity={i % cols === 0 ? '.75' : '.45'}>
                                <circle cx="4" cy="4" r="3" />
                                <rect x="10" y="2" width={w - 16} height="4" rx="2" />
                            </g>
                        ) : <rect width={id === 'list' ? 126 : w - 4} height={h - 4} rx="3" opacity=".16" />}
                        {id === 'board' && [6, 16, 26, 36].map(y => <rect key={y} x="5" y={y} width={w - 15} height="4" rx="2" opacity=".4" />)}
                    </g>
                )
            })}
        </svg>
    )
}
