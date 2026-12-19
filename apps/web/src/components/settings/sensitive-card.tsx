import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { ClipboardCheck, ListFilter, Loader2, Plus, ScanSearch } from 'lucide-react'
import { Button } from '@/components/ui/button'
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
        <details className="settings-disclosure">
            <summary>高级扫描设置</summary>
            <div className="bg-muted/50 mt-2 space-y-2 rounded-lg px-3 py-2.5">
                <label className="flex w-fit cursor-pointer items-center gap-2 text-sm">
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
                <p className="settings-help">下次手动扫描时生效。使用已有的书签向量辅助识别。</p>
                {layer && result && (
                    <p
                        data-semantic-state={layer.available ? 'ready' : layer.reason}
                        data-semantic-coverage={`${layer.embedded}/${layer.eligible}`}
                        className="text-muted-foreground text-xs"
                    >
                        {layer.available
                            ? `上次扫描额外发现 ${result.flagged} 条，向量覆盖 ${layer.embedded}/${layer.eligible}。`
                            : layer.reason === 'no_vectors'
                              ? '上次扫描没有可用的书签向量，已完成基础检查。'
                              : '上次扫描的敏感样本不足，已完成基础检查。'}
                    </p>
                )}
            </div>
        </details>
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

    return (
        <div className="settings-stack text-sm">
            <section aria-labelledby="sensitive-scan-title" className="space-y-4">
                <div className="bg-muted/50 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl p-4">
                    <div className="min-w-0">
                        <h4 id="sensitive-scan-title" className="settings-section-title flex items-center gap-2">
                            <ScanSearch className="text-primary size-4" aria-hidden /> 书签体检
                        </h4>
                        <p className="settings-help mt-1">
                            找出可能敏感的书签。扫描只读已有数据，不访问网站或调用 AI。
                        </p>
                    </div>
                    <Button variant={audit ? 'outline' : 'default'} disabled={locked} onClick={() => void scan()}>
                        {scanning ? <Loader2 className="animate-spin" /> : null}
                        {scanning ? '正在扫描…' : audit ? '重新扫描' : '扫描书签库'}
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
                                                className="data-row grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 rounded-md px-3 py-2.5 xl:grid-cols-[auto_minmax(0,1fr)_auto] xl:items-center"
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
                        命中内置或自定义词表的书签会跳过 AI 整理，保留在原目录。
                    </p>
                    {wordList && !wordError && (
                        <p className="text-muted-foreground mt-1 text-xs">
                            内置规则 {wordList.builtinCount} 条，已生效
                        </p>
                    )}
                </div>
                <form
                    className="space-y-1.5"
                    onSubmit={e => {
                        e.preventDefault()
                        void addWord(input, true)
                    }}
                >
                    <label htmlFor={wordInputId} className="text-sm font-medium">
                        添加自定义规则
                    </label>
                    <div className="flex items-center gap-2">
                        <Input
                            id={wordInputId}
                            className="min-w-0 text-sm"
                            value={input}
                            placeholder="域名片段或标题关键词"
                            onChange={e => setInput(e.target.value)}
                        />
                        <Button variant="outline" type="submit" disabled={locked || !input.trim()}>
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
                                    <li className="data-row flex items-center justify-between gap-3 rounded-md px-2 py-1.5">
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
        </div>
    )
}
