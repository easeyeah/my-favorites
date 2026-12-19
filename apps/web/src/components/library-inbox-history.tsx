/**
 * D54 收纳盒「最近自动归位」区（自 library.tsx 抽出）：去向可见 + 可撤销。
 * 与列表容器平级渲染——盒空（待处理全部归位完）时历史仍可见（旧实现嵌在容器内随 EmptyState 消失的根因修复）。
 */
import { Fragment } from 'react'
import { Button } from '@/components/ui/button'
import { NumberedPagination } from '@/components/shared'
import type { InboxPlaced } from '@/lib/api'

export function InboxPlacedHistory({
    rows,
    error,
    loading,
    undoing,
    page,
    total,
    pageSize,
    onUndoConvert,
    onActivateHistory,
    onPageChange,
}: {
    rows: InboxPlaced[]
    error: string
    loading: boolean
    undoing: boolean
    page: number
    total: number
    pageSize: number
    onUndoConvert: (versionId: string) => void
    onActivateHistory: () => void
    onPageChange: (page: number) => void
}) {
    return (
        <div className="bg-muted/40 mx-2 mt-3 rounded-xl px-4 py-2.5" data-marquee-skip>
            <h3 className="text-muted-foreground mb-1 text-[11px] font-medium">最近自动归位</h3>
            {error && (
                <p className="text-muted-foreground mb-2 text-xs" role="status">
                    {error}
                </p>
            )}
            <ul aria-busy={loading}>
                {rows.map((p, index) => (
                    <Fragment key={p.bookmark_id}>
                        <li className="data-row library-row flex items-center gap-2.5 rounded-lg px-1 py-1.5 text-[13px]">
                            <a
                                href={p.url_canonical}
                                target="_blank"
                                rel="noreferrer"
                                className="min-w-0 flex-1 truncate underline-offset-2 hover:text-primary hover:underline"
                            >
                                {p.title}
                            </a>
                            {/* D91：转资料条目去向显示「资料库」；普通归位显示目录名 */}
                            {p.materialized === 1 ? (
                                <span className="shrink-0 text-xs">
                                    →「<span className="font-medium">资料库</span>」
                                </span>
                            ) : (
                                p.folder_name && (
                                    <span className="shrink-0 text-xs">
                                        →「<span className="font-medium">{p.folder_name}</span>」
                                    </span>
                                )
                            )}
                            {p.materialized !== 1 && p.reason && (
                                <span className="text-muted-foreground shrink-0 text-[11px]">{p.reason}</span>
                            )}
                            {p.materialized === 1 && p.convert_version_id ? (
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={undoing}
                                    aria-label={`撤销自动转资料：${p.title}`}
                                    title="恢复为书签（资料保留；启用同步的设备会重建节点）"
                                    onClick={() => onUndoConvert(p.convert_version_id!)}
                                >
                                    撤销
                                </Button>
                            ) : p.version_id ? (
                                <Button
                                    variant="ghost"
                                    size="xs"
                                    disabled={undoing}
                                    aria-label={`撤销…（${p.title}）`}
                                    title="归位记入版本历史，可精确撤销这一次"
                                    onClick={onActivateHistory}
                                >
                                    撤销…
                                </Button>
                            ) : null}
                        </li>
                        {index < rows.length - 1 && (
                            <li aria-hidden="true" className="border-border/40 mx-1 border-t" />
                        )}
                    </Fragment>
                ))}
            </ul>
            <NumberedPagination
                label="收纳盒归位记录分页"
                page={page}
                pageSize={pageSize}
                total={total}
                disabled={loading || undoing}
                onPageChange={onPageChange}
            />
        </div>
    )
}
