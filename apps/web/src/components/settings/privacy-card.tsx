import { useCallback, useEffect, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Btn, EmptyHint, NumberedPagination, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { ApiError, apiCall, fetchers } from '@/lib/api'

const PAGE_SIZE = 10

export function PrivacyCard() {
    const { cfg, refreshBadges } = useShell()
    const [patterns, setPatterns] = useState<string[]>([])
    const [page, setPage] = useState(1)
    const current = Math.min(page, Math.max(1, Math.ceil(patterns.length / PAGE_SIZE)))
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
            setPage(previous => Math.min(previous, Math.max(1, Math.ceil(r.patterns.length / PAGE_SIZE))))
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
                    className="h-8 flex-1"
                    aria-label="隐私域名模式"
                    value={input}
                    placeholder="*.example.com 或 example.com，回车添加"
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => e.key === 'Enter' && add()}
                />
                <Btn onClick={add} disabled={!input.trim()}>
                    <Plus /> 添加
                </Btn>
            </div>
            {patterns.length === 0 ? (
                <EmptyHint>清单为空（默认内置清单未加载？）</EmptyHint>
            ) : (
                <div>
                    <ul aria-label="隐私域名">
                        {patterns.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE).map((pattern, index) => (
                            <li key={pattern}>
                                {index > 0 && <div aria-hidden className="mx-2 h-px bg-border/60" />}
                                <div className="data-row flex items-center gap-2 px-2 py-1.5">
                                    <code className="min-w-0 flex-1 break-all text-[13px]">{pattern}</code>
                                    <Button
                                        variant="ghost"
                                        size="xs"
                                        className="w-7 p-0 text-destructive"
                                        title="从清单移除（若为内置规则，服务端会保留）"
                                        aria-label={`移除 ${pattern}`}
                                        onClick={() => setRemoveTarget(pattern)}
                                    >
                                        <Trash2 />
                                    </Button>
                                </div>
                            </li>
                        ))}
                    </ul>
                    <NumberedPagination
                        label="隐私域名分页"
                        page={current}
                        total={patterns.length}
                        pageSize={PAGE_SIZE}
                        onPageChange={setPage}
                    />
                </div>
            )}
            <p className="settings-help mt-3">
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
