import { Fragment, useEffect, useState } from 'react'
import { Check, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { NumberedPagination } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import { apiCall, ApiError } from '@/lib/api'
import { isMock } from '@/lib/mock'

type Preferences = {
    preferExistingDirs: boolean
    organizeRules: string[]
    organizeTaxonomy: { categories: { name: string }[] } | null
    planningModelConfigured: boolean
}
type Action = { kind: 'edit'; index: number } | { kind: 'delete'; index: number } | { kind: 'reset' }
const examples = ['编程教程优先归入「开发学习」', '把机票和酒店预订网站归为「旅行」', '将设计工具和设计教程分开归类']
const pageSize = 10

export function OrganizeRulesCard() {
    const { cfg, modules } = useShell()
    const { go } = useRoute()
    const [prefs, setPrefs] = useState<Preferences>()
    const [reload, setReload] = useState(0)
    const [error, setError] = useState('')
    const [saving, setSaving] = useState(false)
    const [message, setMessage] = useState('')
    const [action, setAction] = useState<Action | null>(null)
    const [draft, setDraft] = useState('')
    const [page, setPage] = useState(1)

    useEffect(() => {
        let active = true
        setError('')
        setMessage('')
        setPrefs(undefined)
        apiCall<Preferences>(cfg, '/settings/prefs?planning=1')
            .then(result => {
                if (active) setPrefs(result)
            })
            .catch(() => {
                if (active) setError('未能读取整理偏好，请检查连接后重试。')
            })
        return () => {
            active = false
        }
    }, [cfg, reload])

    if (!prefs)
        return error ? (
            <div role="alert" className="text-sm">
                {error}
                <Button variant="outline" size="sm" onClick={() => setReload(n => n + 1)}>
                    重新加载
                </Button>
            </div>
        ) : (
            <p role="status" className="text-muted-foreground text-sm">
                正在读取整理偏好…
            </p>
        )

    const { preferExistingDirs: existing, organizeRules: rules, planningModelConfigured } = prefs
    const categories = prefs.organizeTaxonomy?.categories ?? []
    const ai = modules.ai && planningModelConfigured
    const current = Math.min(page, Math.max(1, Math.ceil(rules.length / pageSize)))
    const start = (current - 1) * pageSize
    const value = draft.trim()
    const editing = action?.kind === 'edit' && action.index < rules.length
    const duplicate =
        action?.kind === 'edit' && value && rules.some((rule, i) => i !== action.index && rule.trim() === value)
    const open = (next: Action | null) => {
        setDraft(next?.kind === 'edit' ? (rules[next.index] ?? '') : '')
        setAction(next)
    }
    const save = async (change: Partial<Preferences> & { clearOrganizeCache?: boolean }, result: string, nextPage = current) => {
        if (saving) return
        setSaving(true)
        setError('')
        setMessage('')
        try {
            const saved = await apiCall<Preferences>(cfg, '/settings/prefs', {
                method: 'PATCH',
                body: JSON.stringify(change),
            })
            setPrefs({ ...prefs, ...saved })
            setMessage(result)
            setPage(nextPage)
            open(null)
        } catch (e) {
            setError(
                e instanceof ApiError && e.status === 401
                    ? '登录已过期，请重新登录后再保存。'
                    : '未能确认保存结果，请检查连接后重试。',
            )
        } finally {
            setSaving(false)
        }
    }
    const submit = () => {
        if (!action) return
        if (action.kind === 'reset') return save({ organizeTaxonomy: null }, '下次整库整理会重新规划大类')
        if (action.kind === 'delete')
            return save({ organizeRules: rules.filter((_, i) => i !== action.index) }, '已删除规则')
        if (!value || duplicate || rules[action.index] === value) return
        const next = [...rules]
        next[action.index] = value
        return save(
            { organizeRules: next },
            editing ? '已更新规则' : '已添加规则',
            Math.floor(action.index / pageSize) + 1,
        )
    }
    const failure = error && (
        <p role="alert" className="text-destructive text-xs">
            {error}
        </p>
    )
    return (
        <div className="settings-stack text-sm">
            <section>
                <fieldset disabled={saving}>
                    <legend className="settings-section-title mb-2">整理时，怎么选目录？</legend>
                    <div className="grid gap-2 sm:grid-cols-2">
                        {[false, true].map(mode => (
                            <label
                                key={String(mode)}
                                className={`data-row flex cursor-pointer items-start gap-2.5 rounded-xl border bg-background p-3.5 ${
                                    existing === mode ? 'border-primary' : 'border-border'
                                }`}
                            >
                                <input
                                    type="radio"
                                    name="directory-mode"
                                    checked={existing === mode}
                                    className="accent-primary mt-1 size-4 shrink-0"
                                    onChange={() => void save({ preferExistingDirs: mode }, '已保存整理方式')}
                                />
                                <span>
                                    <span className="list-title" data-current={existing === mode}>{mode ? '优先用已有目录' : '按内容规划目录'}</span>
                                    <span className="settings-help mt-1 block">
                                        {mode
                                            ? '目录已经分好，想把散落的书签放回去。'
                                            : '目录太杂，想把同类书签集中起来。仍会复用匹配的已有目录。'}
                                    </span>
                                </span>
                            </label>
                        ))}
                    </div>
                </fieldset>
                <div className="bg-muted/60 mt-2 min-h-[4.75rem] space-y-1 rounded-lg px-3 py-2.5 text-[13px] leading-5" aria-live="polite">
                    <p>
                        {existing
                            ? '例如，「摄影入门」会优先找已有的「兴趣 / 摄影」，找不到合适的目录时仍可能新建。'
                            : '例如，「摄影入门」和「相机选购」可能一起归到「摄影」，即使它们原来分散在不同目录。'}
                    </p>
                    {existing ? (
                        <p className="text-muted-foreground">整库整理会沿用现有目录结构，不会重新规划大类。</p>
                    ) : categories.length ? (
                        <>
                            <p className="text-muted-foreground break-all">
                                整库整理会优先沿用上次的 {categories.length} 个大类 ·{' '}
                                {categories.map(c => c.name).join('、')}
                            </p>
                            <Button
                                variant="link"
                                size="xs"
                                className="px-0"
                                disabled={saving}
                                onClick={() => open({ kind: 'reset' })}
                            >
                                重新规划大类
                            </Button>
                        </>
                    ) : (
                        <p className="text-muted-foreground">整库整理时会建议大类，完成后可沿用。</p>
                    )}
                </div>
            </section>

            <section>
                <div className="flex items-center justify-between gap-2">
                    <h4 className="settings-section-title">
                        我的分类规则 <span className="text-muted-foreground font-normal">· 选填</span>
                    </h4>
                    <Button
                        variant="outline"
                        size="sm"
                        disabled={saving}
                        onClick={() => open({ kind: 'edit', index: rules.length })}
                    >
                        <Plus />
                        添加规则
                    </Button>
                </div>
                <p className="settings-help mt-1">
                    AI 分类时会参考这些规则。写清哪类书签放到哪里，目录名可能与预期不同。
                </p>
                {!rules.length && (
                    <p className="bg-muted/50 mt-2 rounded-lg p-3 text-xs">还没有规则。试试写一句「{examples[0]}」。</p>
                )}
                {rules.slice(start, start + pageSize).map((rule, offset) => {
                    const index = start + offset
                    return (
                        <Fragment key={index}>
                            {offset > 0 && <div className="bg-border/60 h-px" />}
                            <div className="data-row list-row gap-1">
                                <span className="min-w-0 flex-1 break-all">{rule}</span>
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={saving}
                                    onClick={() => open({ kind: 'edit', index })}
                                >
                                    编辑
                                </Button>
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={saving}
                                    onClick={() => open({ kind: 'delete', index })}
                                >
                                    删除
                                </Button>
                            </div>
                        </Fragment>
                    )
                })}
                {rules.length > pageSize && (
                    <NumberedPagination
                        page={current}
                        total={rules.length}
                        pageSize={pageSize}
                        onPageChange={setPage}
                        disabled={saving}
                        label="分类规则分页"
                    />
                )}
            </section>

            <section className="bg-muted/60 space-y-2 rounded-xl p-4">
                <p role="status" className="flex items-center gap-1.5 font-medium">
                    {!saving && !error && <Check className="text-primary size-4" />}
                    {saving ? '正在保存…' : error ? '保存待确认' : message || '已保存'} ·{' '}
                    {existing ? '已有目录优先' : '按内容规划'} · {rules.length} 条规则
                </p>
                {!action && error && (
                    <>
                        {failure}
                        <Button variant="outline" size="sm" onClick={() => setReload(n => n + 1)}>
                            重新读取设置
                        </Button>
                    </>
                )}
                <p className="settings-help">
                    {!modules.ai
                        ? 'AI 模块已关闭，开启后才能使用整理偏好。'
                        : !planningModelConfigured
                          ? '未配置整理模型。当前按系统规则整理，无法使用这些 AI 偏好。'
                          : isMock()
                            ? '保存不会移动书签。演示整理使用示例数据，不调用模型。'
                            : '保存不会移动书签。下次整理会参考这些设置。'}
                </p>
                <div className="flex flex-wrap gap-2">
                    <Button
                        size="sm"
                        disabled={saving || !!error}
                        onClick={() =>
                            ai
                                ? go('bookmarks')
                                : go('capabilities', undefined, modules.ai ? 'ai' : 'modules')
                        }
                    >
                        {ai ? '去书签库' : modules.ai ? '配置 AI 模型' : '管理功能模块'}
                    </Button>
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={saving || !!error}
                        onClick={() => void save({ clearOrganizeCache: true }, '已清除整理缓存')}
                    >
                        清除整理缓存
                    </Button>
                </div>
                <p className="settings-help">目录树改过之后，旧的主题判断不会再直接拿来用。</p>
            </section>
            <Dialog
                open={!!action}
                onOpenChange={v => {
                    if (!v && !saving) open(null)
                }}
            >
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>
                            {action?.kind === 'reset'
                                ? '重新规划大类？'
                                : action?.kind === 'delete'
                                  ? '删除这条规则？'
                                  : editing
                                    ? '编辑分类规则'
                                    : '添加分类规则'}
                        </DialogTitle>
                        <DialogDescription className="break-all">
                            {action?.kind === 'reset'
                                ? '清除上次保存的大类方案。下次整库整理会重新规划，现有目录和书签保持不变。'
                                : action?.kind === 'delete'
                                  ? rules[action.index]
                                  : '一条只写一个要求。可以选一句示例，再换成自己的目录名。'}
                        </DialogDescription>
                    </DialogHeader>
                    {action?.kind === 'edit' && (
                        <>
                            <Input
                                autoFocus
                                aria-label="分类规则"
                                value={draft}
                                disabled={saving}
                                placeholder="哪类书签，优先放到哪里？"
                                onChange={e => setDraft(e.target.value)}
                                onKeyDown={e => {
                                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit()
                                }}
                            />
                            {duplicate && (
                                <p role="alert" className="text-destructive text-xs">
                                    已有相同规则，请换一个要求。
                                </p>
                            )}
                            <div className="flex flex-wrap gap-2">
                                {examples.map(example => (
                                    <Button
                                        key={example}
                                        size="xs"
                                        variant="secondary"
                                        disabled={saving}
                                        onClick={() => setDraft(example)}
                                    >
                                        {example}
                                    </Button>
                                ))}
                            </div>
                        </>
                    )}
                    {action && failure}
                    <DialogFooter>
                        <Button variant="outline" disabled={saving} onClick={() => open(null)}>
                            取消
                        </Button>
                        <Button
                            variant={action?.kind === 'edit' ? 'default' : 'destructive'}
                            disabled={
                                saving ||
                                (action?.kind === 'edit' && (!value || !!duplicate || value === rules[action.index]))
                            }
                            onClick={() => void submit()}
                        >
                            {saving
                                ? '保存中…'
                                : action?.kind === 'delete'
                                  ? '确认删除'
                                  : action?.kind === 'reset'
                                    ? '清除大类方案'
                                    : '保存规则'}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}
