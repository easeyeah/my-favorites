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

    const importHtml = async (file: File) => {
        try {
            const r = (await apiPostHtml(cfg, '/bookmarks/ingest/html', await file.text())) as {
                imported?: number
                skipped_duplicate?: number
            }
            toast.ok(`导入完成：${r.imported ?? 0} 条 · 重复跳过 ${r.skipped_duplicate ?? 0} 条（按规范 URL 幂等去重）`)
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
                <Btn onClick={() => setImportOpen(true)}>
                    <Upload /> 导入书签…
                </Btn>
                <p className="text-muted-foreground mt-2.5 text-xs leading-relaxed">
                    支持本工具的 JSON 备份或浏览器的 Netscape HTML；按 URL 去重，直接归入对应目录（不进收纳盒）。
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
    onHtml: (f: File) => void
}) {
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
                                    onHtml(f)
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

