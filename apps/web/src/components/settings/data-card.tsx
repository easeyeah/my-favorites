import { useState } from 'react'
import { Download, FileUp, Upload } from 'lucide-react'
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Btn, downloadBlob, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { StorageCard } from '@/components/settings/storage-card'
import { ApiError, apiCall, apiDownloadBlob, apiPostHtml } from '@/lib/api'

// ---------- 数据（导入 / 导出） ----------

export function DataCard() {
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

    /**
     * D148：从备份整体恢复——先清空当前库（reset-library，服务端自动留一份 pre-reset 兜底），
     * 再按所选 JSON 备份原样灌回（id/目录/资料/收纳盒状态）。用于纠正「重复导入 / 双写并发建目录」
     * 造成的脏数据。⚠ 破坏性：当前库全部数据会被备份内容替换；请确保双向同步已关闭。
     */
    const restoreFromBackup = async (file: File) => {
        if (
            !window.confirm(
                '从备份恢复会先【清空当前管理台的全部书签、目录与资料】，再用所选 JSON 备份整体重建，当前数据不保留。\n\n请确认已关闭双向同步（否则会与同步并发）。继续？',
            )
        )
            return
        try {
            const body = JSON.parse(await file.text()) as { bookmarks?: unknown[] }
            if (!Array.isArray(body.bookmarks) || body.bookmarks.length === 0) {
                toast.err('文件不是有效的 JSON 全量备份（没有 bookmarks 数组）')
                return
            }
            const reset = await apiCall<{ bookmarks: number; folders: number }>(cfg, '/bookmarks/reset-library', {
                method: 'POST',
                body: JSON.stringify({ confirm: true }),
            })
            const r = await apiCall<{ restored: number; skipped: number }>(cfg, '/import/json', {
                method: 'POST',
                body: JSON.stringify(body),
            })
            toast.ok(`恢复完成：已清空 ${reset.bookmarks} 条旧数据 → 从备份灌回 ${r.restored} 条（跳过 ${r.skipped}）`)
        } catch (e) {
            toast.err(`恢复失败：${e instanceof ApiError || e instanceof Error ? e.message : String(e)}`)
        }
    }

    const importHtml = async (file: File, scope: 'all' | 'bar' | 'other' = 'all') => {
        try {
            // D145：导入范围（仅收藏夹栏/仅其他书签）——服务端按第一层容器名过滤，与扩展引导同一口径
            const path = `/bookmarks/ingest/html${scope === 'all' ? '' : `?scope=${scope}`}`
            const r = (await apiPostHtml(cfg, path, await file.text())) as {
                imported?: number
                skipped_duplicate?: number
                skipped_invalid?: number
                total?: number
            }
            const parts = [
                `共 ${r.total ?? 0} 条`,
                `导入 ${r.imported ?? 0}`,
                `重复 ${r.skipped_duplicate ?? 0}`,
                `无效 ${r.skipped_invalid ?? 0}`,
            ]
            toast.ok(`导入完成：${parts.join(' · ')}（按规范 URL 幂等去重，目录结构保留）`)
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
                <div className="flex flex-wrap gap-2">
                    <Btn onClick={() => setImportOpen(true)}>
                        <Upload /> 导入书签…
                    </Btn>
                    <label className="hover:bg-accent/40 inline-flex cursor-pointer items-center gap-1.5 rounded-md px-3 py-1.5 text-sm transition-colors">
                        <FileUp className="size-4" /> 从备份恢复（清空后重建）
                        <input
                            type="file"
                            accept=".json,application/json"
                            className="hidden"
                            onChange={e => {
                                const f = e.target.files?.[0]
                                e.target.value = ''
                                if (f) void restoreFromBackup(f)
                            }}
                        />
                    </label>
                </div>
                <p className="text-muted-foreground mt-2.5 text-xs leading-relaxed">
                    「导入」按 URL 去重、直接并入现有库（不进收纳盒）；「从备份恢复」先清空再按 JSON 备份整体重建——用于纠正误操作 / 重复数据。破坏性操作，请先关闭双向同步。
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
    onHtml: (f: File, scope: 'all' | 'bar' | 'other') => void
}) {
    /** D145：HTML 导入范围（对 JSON 备份无意义，不展示） */
    const [scope, setScope] = useState<'all' | 'bar' | 'other'>('all')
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
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="text-muted-foreground">HTML 导入范围</span>
                    <div className="bg-muted flex gap-1 rounded-lg p-1">
                        {(
                            [
                                ['all', '完整文件'],
                                ['bar', '仅收藏夹栏'],
                                ['other', '仅其他书签'],
                            ] as const
                        ).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                className={`rounded-md px-2.5 py-1 text-xs transition-colors ${
                                    scope === value
                                        ? 'bg-primary text-primary-foreground font-medium'
                                        : 'text-muted-foreground hover:text-foreground'
                                }`}
                                onClick={() => setScope(value)}
                            >
                                {label}
                            </button>
                        ))}
                    </div>
                </div>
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
                                    onHtml(f, scope)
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

