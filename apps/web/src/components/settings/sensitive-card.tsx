import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { CheckCircle2, ClipboardCheck, Eye, ListFilter, Loader2, Plus, ScanSearch, Settings2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { NumberedPagination, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { fetchers, type SensitiveAuditResult, type SensitiveAuditTier } from '@/lib/api'
import { cn } from '@/lib/utils'

const PAGE_SIZE = 10
const TIER_LABEL: Record<SensitiveAuditTier, string> = {
    hit: '词表命中',
    high: '高风险',
    medium: '中风险',
    low: '低风险',
}
const CHECKBOX = 'size-4 shrink-0 accent-primary'

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error))
const lastPage = (total: number) => Math.max(1, Math.ceil(total / PAGE_SIZE))

function hostOf(url: string) {
    try {
        return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
    } catch {
        return ''
    }
}

function ScanOptions({
    semantic,
    onChange,
    disabled,
    result,
}: {
    semantic: boolean
    onChange: (enabled: boolean) => void
    disabled: boolean
    result: SensitiveAuditResult['semantic']
}) {
    const layer = result?.layer
    return (
        <div className="bg-muted/50 rounded-xl px-3 py-3" data-sensitive-advanced-settings>
            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                <div className="flex min-w-0 items-start gap-2">
                    <Settings2 className="text-muted-foreground mt-0.5 size-4 shrink-0" aria-hidden />
                    <div>
                        <p className="text-sm font-medium">高级扫描</p>
                        <p className="settings-help mt-0.5">可选。用已有向量补充词表和网址特征检查。</p>
                    </div>
                </div>
                <label className="flex shrink-0 cursor-pointer items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        data-semantic-toggle
                        className={CHECKBOX}
                        checked={semantic}
                        disabled={disabled}
                        onChange={e => onChange(e.target.checked)}
                    />
                    启用语义辅助检查
                </label>
            </div>
            <p className="mt-2 rounded-md bg-background px-2.5 py-2 text-xs text-muted-foreground">
                示例：开启后可能把“某类资源合集”列为中风险，供你确认。只读取已有数据，不访问网站，也不会自动标记私密。
            </p>
            {layer && result && (
                <p
                    data-semantic-state={layer.available ? 'ready' : layer.reason}
                    data-semantic-coverage={`${layer.embedded}/${layer.eligible}`}
                    className="text-muted-foreground mt-2 text-xs"
                >
                    {layer.available
                        ? `上次扫描额外发现 ${result.flagged} 条，向量覆盖 ${layer.embedded}/${layer.eligible}。`
                        : layer.reason === 'no_vectors'
                          ? '上次扫描没有可用的书签向量，已完成基础检查。'
                          : '上次扫描的敏感样本不足，已完成基础检查。'}
                </p>
            )}
        </div>
    )
}

export function SensitiveCard() {
    const { cfg } = useShell()
    const wordInputId = useId()
    const [wordList, setWordList] = useState<Awaited<ReturnType<typeof fetchers.sensitiveWords>> | null>(null)
    const [wordsLoading, setWordsLoading] = useState(true)
    const [wordError, setWordError] = useState('')
    const [wordRevision, setWordRevision] = useState(0)
    const [wordPage, setWordPage] = useState(1)
    const [builtinRulesOpen, setBuiltinRulesOpen] = useState(false)
    const [input, setInput] = useState('')
    const [audit, setAudit] = useState<SensitiveAuditResult | null>(null)
    const [scanError, setScanError] = useState('')
    const [scanning, setScanning] = useState(false)
    const [busy, setBusy] = useState(false)
    const [selected, setSelected] = useState<Set<string>>(new Set())
    const [page, setPage] = useState(1)
    const [semantic, setSemantic] = useState(true)
    const pageCheckbox = useRef<HTMLInputElement>(null)
    const locked = busy || scanning

    useEffect(() => {
        let current = true
        setWordsLoading(true)
        setWordError('')
        fetchers.sensitiveWords(cfg).then(
            result => {
                if (!current) return
                setWordList(result)
                setWordPage(p => Math.min(p, lastPage(result.words.length)))
                setWordsLoading(false)
            },
            error => {
                if (!current) return
                setWordError(errorMessage(error))
                setWordsLoading(false)
            },
        )
        return () => {
            current = false
        }
    }, [cfg, wordRevision])

    const scan = async (refresh = false) => {
        setScanning(true)
        setScanError('')
        try {
            const result = await fetchers.sensitiveAudit(cfg, { semantic: refresh ? !!audit?.semantic : semantic })
            setAudit(result)
            setSelected(
                prev =>
                    new Set(
                        result.candidates
                            .filter(c => (refresh ? prev.has(c.bookmarkId) : c.tier === 'hit' || c.tier === 'high'))
                            .map(c => c.bookmarkId),
                    ),
            )
            setPage(p => (refresh ? Math.min(p, lastPage(result.candidates.length)) : 1))
        } catch (e) {
            if (refresh) {
                setAudit(null)
                setSelected(new Set())
            }
            setScanError(`${refresh ? '操作已保存，结果刷新失败' : '扫描未完成'}。请重新扫描。 ${errorMessage(e)}`)
        } finally {
            setScanning(false)
        }
    }

    const runAction = async (failure: string, action: () => Promise<void>) => {
        if (locked) return
        setBusy(true)
        try {
            await action()
        } catch (e) {
            toast.err(`${failure}。${errorMessage(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const mark = (ids: string[]) =>
        runAction('标记失败', async () => {
            const r = await fetchers.markSensitivePrivate(cfg, ids)
            toast.ok(`已将 ${r.marked} 条移入「${r.folderName}」，可在书签库的版本历史撤销`)
            await scan(true)
        })

    const ignore = (id: string) =>
        runAction('忽略失败', async () => {
            await fetchers.ignoreSensitive(cfg, [id])
            toast.ok('已忽略，下次体检将跳过这条书签')
            await scan(true)
        })

    const reloadWords = () => {
        setWordsLoading(true)
        setWordRevision(r => r + 1)
    }

    const addWord = (pattern: string, fromInput = false) => {
        if (!pattern.trim()) return
        return runAction('添加失败', async () => {
            const r = await fetchers.addSensitiveWord(cfg, pattern.trim())
            if (fromInput) setInput('')
            toast.ok(r.created ? `已添加「${r.pattern}」` : `「${r.pattern}」已在词表中`)
            reloadWords()
            if (audit) await scan(true)
        })
    }

    const removeWord = (id: string) =>
        runAction('移除失败', async () => {
            await fetchers.deleteSensitiveWord(cfg, id)
            toast.ok('已从自定义词表移除')
            reloadWords()
            if (audit) await scan(true)
        })

    const candidates = audit?.candidates ?? []
    const pageRows = candidates.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
    const selectedOnPage = pageRows.filter(c => selected.has(c.bookmarkId)).length
    const allChecked = pageRows.length > 0 && selectedOnPage === pageRows.length
    useEffect(() => {
        if (pageCheckbox.current) pageCheckbox.current.indeterminate = selectedOnPage > 0 && !allChecked
    }, [selectedOnPage, allChecked, page])

    const select = (ids: string[], checked: boolean) => {
        setSelected(prev => {
            const next = new Set(prev)
            for (const id of ids) {
                if (checked) next.add(id)
                else next.delete(id)
            }
            return next
        })
    }

    const words = wordList?.words ?? []
    const visibleWords = words.slice((wordPage - 1) * PAGE_SIZE, wordPage * PAGE_SIZE)
    const found = audit ? Object.values(audit.counts).reduce((sum, n) => sum + n, 0) : 0
    const scanExamples = [
        { label: '词表命中', value: audit?.counts.hit ?? 0, tone: 'text-destructive' },
        { label: '高风险', value: audit?.counts.high ?? 0, tone: 'text-amber-700 dark:text-amber-400' },
        { label: '需要判断', value: (audit?.counts.medium ?? 0) + (audit?.counts.low ?? 0), tone: 'text-muted-foreground' },
    ]
    const builtinRules = wordList?.builtinRules
    const builtinRuleGroups = builtinRules
        ? [
              {
                  key: 'hostContains',
                  title: '域名中包含这些片段',
                  description: '网址的域名任意位置出现片段时命中。',
                  rules: builtinRules.hostContains,
              },
              {
                  key: 'labelPrefixes',
                  title: '域名标签以这些词开头',
                  description: '网址某一段以词开头时命中，例如 sex-example.com。',
                  rules: builtinRules.labelPrefixes,
              },
              {
                  key: 'sensitiveTlds',
                  title: '网址使用这些顶级域',
                  description: '网址以对应后缀结尾时命中，例如 example.xxx。',
                  rules: builtinRules.sensitiveTlds,
              },
          ]
        : []

    return (
        <div className="settings-stack text-sm">
            <section aria-labelledby="sensitive-scan-title" className="space-y-4">
                <div className="bg-muted/50 rounded-xl p-4">
                    <div className="min-w-0">
                        <h4 id="sensitive-scan-title" className="settings-section-title flex items-center gap-2">
                            <ScanSearch className="text-primary size-4" aria-hidden /> 书签体检
                        </h4>
                        <p className="settings-help mt-1">
                            先找出可能需要保护的书签，再由你决定怎么处理。扫描只读已有数据，不访问网站或调用 AI。
                        </p>
                    </div>
                    <div className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
                        <div className="rounded-lg bg-background px-3 py-2">
                            <p className="font-medium">1. 扫描</p>
                            <p className="settings-help mt-0.5">检查标题、网址和已有索引</p>
                        </div>
                        <div className="rounded-lg bg-background px-3 py-2">
                            <p className="font-medium">2. 核对</p>
                            <p className="settings-help mt-0.5">查看命中的原因，避免误判</p>
                        </div>
                        <div className="rounded-lg bg-background px-3 py-2">
                            <p className="font-medium">3. 保护</p>
                            <p className="settings-help mt-0.5">标为私密后不再送 AI 整理</p>
                        </div>
                    </div>
                    <Button className="mt-3" size="sm" variant={audit ? 'outline' : 'default'} disabled={locked} onClick={() => void scan()}>
                        {scanning ? <Loader2 className="animate-spin" /> : null}
                        {scanning ? '正在扫描…' : audit ? '重新扫描' : '开始扫描书签库'}
                    </Button>
                </div>

                {scanError && (
                    <p role="alert" className="text-destructive text-xs wrap-break-word">
                        {scanError}
                    </p>
                )}

                <ScanOptions semantic={semantic} onChange={setSemantic} disabled={locked} result={audit?.semantic} />

                {audit && (
                    <div aria-busy={scanning} className="space-y-3">
                        <div data-audit-counts role="status">
                            <p className="flex items-center gap-2 font-semibold">
                                <ClipboardCheck className="size-4" aria-hidden />
                                {found ? `${found} 条待检查` : '未发现需要检查的书签'}
                            </p>
                            <p className="settings-help mt-1">
                                已扫描 {audit.scanned} 条
                                {found > candidates.length && `，本次列出前 ${candidates.length} 条`}
                                {found > 0 &&
                                    (audit.counts.hit + audit.counts.high > 0
                                        ? '。扫描时默认勾选词表命中和高风险书签，请核对后处理。'
                                        : '。请核对后选择要处理的书签。')}
                            </p>
                            <div className="mt-2 flex flex-wrap gap-2" aria-label="扫描结果概览">
                                {scanExamples.map(item => (
                                    <span key={item.label} className="rounded-md bg-muted px-2 py-1 text-xs">
                                        <span className={cn('font-semibold', item.tone)}>{item.value}</span> {item.label}
                                    </span>
                                ))}
                            </div>
                        </div>
                        {candidates.length > 0 && (
                            <>
                                <div className="bg-muted/50 rounded-lg px-3 py-2.5">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                                            <label className="flex cursor-pointer items-center gap-2 text-xs">
                                                <input
                                                    ref={pageCheckbox}
                                                    type="checkbox"
                                                    className={CHECKBOX}
                                                    checked={allChecked}
                                                    disabled={locked}
                                                    onChange={e =>
                                                        select(
                                                            pageRows.map(c => c.bookmarkId),
                                                            e.target.checked,
                                                        )
                                                    }
                                                />
                                                全选本页
                                            </label>
                                            <span className="text-xs font-medium" aria-live="polite">
                                                已选 {selected.size} 条
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-1">
                                            <Button
                                                variant="ghost"
                                                size="xs"
                                                disabled={locked || !selected.size}
                                                onClick={() => setSelected(new Set())}
                                            >
                                                清空选择
                                            </Button>
                                            <Button
                                                size="xs"
                                                aria-label={`将已选 ${selected.size} 条标为私密`}
                                                disabled={locked || !selected.size}
                                                onClick={() => void mark([...selected])}
                                            >
                                                标为私密
                                            </Button>
                                        </div>
                                    </div>
                                    <p className="settings-help mt-1">
                                        标为私密后移入「私人收藏」，可在书签库的版本历史撤销。
                                    </p>
                                </div>
                                <ul aria-label="体检结果">
                                    {pageRows.map(c => {
                                        const title = c.title || '无标题'
                                        const host = hostOf(c.url)
                                        const location = [host, c.folderName && `位于「${c.folderName}」`]
                                            .filter(Boolean)
                                            .join(' · ')
                                        return (
                                            <li
                                                key={c.bookmarkId}
                                                data-audit-row={c.bookmarkId}
                                                data-audit-tier={c.tier}
                                                className="data-row grid min-h-11 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 rounded-md px-3 py-2.5 xl:grid-cols-[auto_minmax(0,1fr)_auto] xl:items-center"
                                            >
                                                <input
                                                    type="checkbox"
                                                    aria-label={`选择 ${title}`}
                                                    className={cn(CHECKBOX, 'mt-0.5')}
                                                    checked={selected.has(c.bookmarkId)}
                                                    disabled={locked}
                                                    onChange={e => select([c.bookmarkId], e.target.checked)}
                                                />
                                                <div className="min-w-0 space-y-0.5">
                                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                                        <span className="min-w-0 text-sm font-medium wrap-break-word">
                                                            {title}
                                                        </span>
                                                        <span
                                                            className={cn(
                                                                'bg-muted rounded px-1.5 py-0.5 text-xs',
                                                                c.tier === 'hit'
                                                                    ? 'text-destructive'
                                                                    : c.tier === 'high'
                                                                      ? 'text-amber-700 dark:text-amber-400'
                                                                      : 'text-muted-foreground',
                                                            )}
                                                        >
                                                            {TIER_LABEL[c.tier]}
                                                        </span>
                                                    </div>
                                                    {location && (
                                                        <p className="text-muted-foreground text-xs wrap-break-word">
                                                            {location}
                                                        </p>
                                                    )}
                                                    <p className="text-muted-foreground text-xs wrap-break-word">
                                                        {c.signals.join(' · ')}
                                                    </p>
                                                </div>
                                                <div className="col-start-2 flex flex-wrap gap-1 xl:col-start-3">
                                                    <Button
                                                        variant="secondary"
                                                        size="xs"
                                                        disabled={locked}
                                                        onClick={() => void mark([c.bookmarkId])}
                                                    >
                                                        标为私密
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        disabled={locked || !host}
                                                        title={host && `将 ${host} 加入拦截词表`}
                                                        onClick={() => void addWord(host)}
                                                    >
                                                        域名加入词表
                                                    </Button>
                                                    <Button
                                                        variant="ghost"
                                                        size="xs"
                                                        disabled={locked}
                                                        title="后续体检跳过这条书签"
                                                        onClick={() => void ignore(c.bookmarkId)}
                                                    >
                                                        忽略
                                                    </Button>
                                                </div>
                                            </li>
                                        )
                                    })}
                                </ul>
                                <NumberedPagination
                                    label="体检结果分页"
                                    page={page}
                                    total={candidates.length}
                                    pageSize={PAGE_SIZE}
                                    disabled={locked}
                                    onPageChange={setPage}
                                />
                            </>
                        )}
                    </div>
                )}
            </section>

            <section aria-labelledby="sensitive-words-title" className="space-y-3">
                <div>
                    <h4 id="sensitive-words-title" className="settings-section-title flex items-center gap-2">
                        <ListFilter className="size-4" aria-hidden /> 拦截词表
                    </h4>
                    <p className="settings-help mt-1">
                        词表是最直接的保护规则。命中标题或网址后，书签会跳过 AI 整理并保留在原目录。
                    </p>
                    {wordList && !wordError && (
                        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                            <span className="flex items-center gap-2">
                                <CheckCircle2 className="size-3.5 text-emerald-600" aria-hidden />
                                内置规则 {wordList.builtinCount} 条，已自动生效。你只需要补充自己的词或域名。
                            </span>
                            <Button
                                type="button"
                                variant="ghost"
                                size="xs"
                                className="text-primary"
                                disabled={!builtinRules}
                                onClick={() => setBuiltinRulesOpen(true)}
                            >
                                <Eye /> 查看规则
                            </Button>
                        </div>
                    )}
                </div>
                <div className="rounded-lg bg-muted/50 px-3 py-2.5 text-xs">
                    <p className="font-medium">怎么写？</p>
                    <p className="settings-help mt-0.5">
                        域名可以写成 <code className="rounded bg-background px-1">example.com</code>，标题关键词可以写成 <code className="rounded bg-background px-1">关键词</code>。命中任意一处就会触发保护。
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="text-muted-foreground">试试填入：</span>
                        {['example.com', '关键词'].map(example => (
                            <button
                                key={example}
                                type="button"
                                className="rounded-md bg-background px-2 py-1 text-xs text-primary hover:bg-primary/10"
                                onClick={() => setInput(example)}
                            >
                                {example}
                            </button>
                        ))}
                    </div>
                </div>
                <form
                    className="space-y-2.5"
                    onSubmit={e => {
                        e.preventDefault()
                        void addWord(input, true)
                    }}
                >
                    <label htmlFor={wordInputId} className="block text-sm font-medium">
                        添加自定义规则
                    </label>
                    <div className="flex items-center gap-2">
                        <Input
                            id={wordInputId}
                            className="h-8 min-w-0 text-sm"
                            value={input}
                            placeholder="例如 example.com 或 标题关键词"
                            onChange={e => setInput(e.target.value)}
                        />
                        <Button variant="outline" size="sm" type="submit" disabled={locked || !input.trim()}>
                            <Plus /> 添加
                        </Button>
                    </div>
                </form>
                {wordsLoading ? (
                    <p role="status" className="text-muted-foreground text-xs">
                        正在加载词表…
                    </p>
                ) : wordError ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <p role="alert" className="text-destructive text-xs wrap-break-word">
                            词表加载失败。{wordError}
                        </p>
                        <Button variant="outline" size="xs" onClick={reloadWords}>
                            重试
                        </Button>
                    </div>
                ) : words.length === 0 ? (
                    <p className="text-muted-foreground text-xs">还没有自定义规则。</p>
                ) : (
                    <>
                        <ul aria-label="自定义规则">
                            {visibleWords.map((w, index) => (
                                <Fragment key={w.id}>
                                    {index > 0 && <li className="bg-border/60 mx-2 h-px" aria-hidden />}
                                    <li className="data-row list-row justify-between">
                                        <span className="min-w-0 text-sm wrap-break-word">{w.pattern}</span>
                                        <Button
                                            variant="ghost"
                                            size="xs"
                                            aria-label={`移除规则 ${w.pattern}`}
                                            disabled={locked}
                                            onClick={() => void removeWord(w.id)}
                                        >
                                            移除
                                        </Button>
                                    </li>
                                </Fragment>
                            ))}
                        </ul>
                        <NumberedPagination
                            label="自定义规则分页"
                            page={wordPage}
                            total={words.length}
                            pageSize={PAGE_SIZE}
                            disabled={locked}
                            onPageChange={setWordPage}
                        />
                    </>
                )}
            </section>

            <Dialog open={builtinRulesOpen} onOpenChange={setBuiltinRulesOpen}>
                <DialogContent className="sm:max-w-2xl">
                    <DialogHeader>
                        <DialogTitle>内置敏感规则（{wordList?.builtinCount ?? 0} 条）</DialogTitle>
                        <DialogDescription>
                            这些规则由系统维护，自动参与网址检查。它们只能查看，不能删除。自定义规则还会额外检查书签标题。
                        </DialogDescription>
                    </DialogHeader>
                    <div className="scroll-slim max-h-[min(65vh,560px)] space-y-4 overflow-y-auto pr-2">
                        {builtinRuleGroups.map(group => (
                            <section key={group.key} className="rounded-lg bg-muted/50 p-3">
                                <div className="flex items-center justify-between gap-3">
                                    <h3 className="text-sm font-semibold">{group.title}</h3>
                                    <span className="text-muted-foreground text-xs">{group.rules.length} 条</span>
                                </div>
                                <p className="settings-help mt-1">{group.description}</p>
                                <ul className="mt-2 grid gap-x-4 gap-y-1.5 sm:grid-cols-2" aria-label={group.title}>
                                    {group.rules.map(rule => (
                                        <li key={rule} className="flex min-w-0 items-center gap-2 text-xs">
                                            <span className="bg-primary size-1.5 shrink-0 rounded-full" aria-hidden />
                                            <code className="min-w-0 break-all">{rule}</code>
                                        </li>
                                    ))}
                                </ul>
                            </section>
                        ))}
                        <p className="settings-help rounded-lg bg-muted/50 px-3 py-2">
                            你可以在下方添加自己的域名或标题关键词。例如添加 <code className="rounded bg-background px-1">example.com</code> 后，网址和标题命中它的书签都会跳过 AI 整理并保留原目录。
                        </p>
                    </div>
                </DialogContent>
            </Dialog>
        </div>
    )
}
