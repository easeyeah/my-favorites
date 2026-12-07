import { useCallback, useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { Check, Loader2, Plus, ShieldCheck, Sparkles, Trash2 } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Btn, EmptyHint, NumberedPagination, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { ApiError, fetchers, type SensitiveAuditResult, type SensitiveAuditTier, type SensitiveWordRow } from '@/lib/api'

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

export function SensitiveCard() {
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
