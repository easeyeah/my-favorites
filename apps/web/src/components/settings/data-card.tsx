import { useRef, useState, type ReactNode } from 'react'
import { Download, Upload } from 'lucide-react'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { buttonVariants } from '@/components/ui/button'
import { Btn, downloadBlob, toast } from '@/components/shared'
import { useShell } from '@/components/layout'
import { SectionTitle } from '@/components/settings/section-title'
import { SettingsGroup, SettingsRow } from '@/components/settings/settings-row'
import { StorageCard } from '@/components/settings/storage-card'
import { BrowserReimportDialog, MissingImportDialog } from '@/components/settings/browser-import-dialogs'
import { useBrowserControls } from '@/components/settings/use-browser-controls'
import { ApiError, apiCall, apiDownloadBlob, apiPostHtml } from '@/lib/api'
import { cn } from '@/lib/utils'

// ---------- 数据（导入 / 导出） ----------

export function DataCard() {
    const { cfg } = useShell()
    const { status, busy } = useBrowserControls(cfg)
    const [importOpen, setImportOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [restoreOpen, setRestoreOpen] = useState(false)
    const [missingOpen, setMissingOpen] = useState(false)
    const [reimportOpen, setReimportOpen] = useState(false)
    const restoreInput = useRef<HTMLInputElement>(null)

    const exportJson = async () => {
        try {
            const blob = await apiDownloadBlob(cfg, '/export/user')
            downloadBlob(blob, `favark-export-${new Date().toISOString().slice(0, 10)}.json`)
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
     * 造成的脏数据。⚠ 破坏性：当前库全部数据会被备份内容替换；恢复期间请避免同时改浏览器收藏夹。
     */
    const restoreFromBackup = async (file: File) => {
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
        <div className="settings-stack text-sm">
            <StorageCard />
            <section className="settings-block">
                <SectionTitle>导入与导出</SectionTitle>
                <div className="flex flex-wrap gap-2">
                    <Btn primary onClick={() => setImportOpen(true)}>
                        <Upload /> 导入
                    </Btn>
                    <Btn onClick={() => setExportOpen(true)}>
                        <Download /> 导出
                    </Btn>
                </div>
                <p className="settings-help mt-2">导入只补缺失书签，已有内容保留。导出可下载完整备份或浏览器书签文件。</p>
                {status?.paused && (
                    <p role="status" className="settings-help mt-2">
                        同步已暂停。可在下方高级操作中查看重导任务。
                    </p>
                )}
            </section>
            <section className="settings-block" aria-labelledby="data-advanced-title">
                <SectionTitle>
                    <span id="data-advanced-title">高级操作</span>
                </SectionTitle>
                <p className="settings-help mb-1">以下操作会替换全部书签、目录和资料。重导期间会暂停同步。</p>
                <SettingsGroup>
                    {status && (
                        <SettingsRow
                            label="用当前浏览器替换"
                            hint="按浏览器收藏夹重建整个库，不改本机书签。"
                        >
                            <Btn danger disabled={busy} onClick={() => setReimportOpen(true)}>
                                {status.paused ? '查看重导任务' : '从浏览器重新导入…'}
                            </Btn>
                        </SettingsRow>
                    )}
                    <SettingsRow label="用备份恢复" hint="先清空当前库，再灌回所选 JSON 备份。">
                        <Btn danger onClick={() => setRestoreOpen(true)}>
                            选择备份
                        </Btn>
                        <input
                            ref={restoreInput}
                            type="file"
                            accept=".json,application/json"
                            className="sr-only"
                            onChange={e => {
                                const f = e.target.files?.[0]
                                e.target.value = ''
                                if (f) void restoreFromBackup(f)
                            }}
                        />
                    </SettingsRow>
                </SettingsGroup>
            </section>
            <ImportDialog
                open={importOpen}
                onOpenChange={setImportOpen}
                browserReady={!!status}
                browserDisabled={busy || !!status?.paused}
                onBrowser={() => {
                    setImportOpen(false)
                    setMissingOpen(true)
                }}
                onJson={importJson}
                onHtml={importHtml}
            />
            <ExportDialog open={exportOpen} onOpenChange={setExportOpen} onJson={exportJson} onHtml={exportHtml} />
            <MissingImportDialog open={missingOpen} onOpenChange={setMissingOpen} />
            <BrowserReimportDialog open={reimportOpen} onOpenChange={setReimportOpen} />
            <Dialog open={restoreOpen} onOpenChange={setRestoreOpen}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle>从备份恢复</DialogTitle>
                        <DialogDescription>
                            会先清空当前管理台的全部书签、目录与资料，再用所选 JSON
                            备份整体重建，当前数据不保留。恢复完成前请不要同时改浏览器收藏夹。
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn>取消</Btn>
                        </DialogClose>
                        <Btn
                            danger
                            onClick={() => {
                                setRestoreOpen(false)
                                restoreInput.current?.click()
                            }}
                        >
                            选择备份文件
                        </Btn>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    )
}

function FilePick({
    accept,
    children,
    onFile,
}: {
    accept: string
    children: ReactNode
    onFile: (file: File) => void
}) {
    return (
        <label
            className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'cursor-pointer focus-within:border-ring focus-within:ring-ring/50 focus-within:ring-[3px]',
            )}
        >
            {children}
            <input
                type="file"
                accept={accept}
                className="sr-only"
                onChange={e => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) onFile(file)
                }}
            />
        </label>
    )
}

function ImportDialog({
    open,
    onOpenChange,
    browserReady,
    browserDisabled,
    onBrowser,
    onJson,
    onHtml,
}: {
    open: boolean
    onOpenChange: (v: boolean) => void
    browserReady: boolean
    browserDisabled: boolean
    onBrowser: () => void
    onJson: (f: File) => void
    onHtml: (f: File, scope: 'all' | 'bar' | 'other') => void
}) {
    /** D145：HTML 导入范围（对 JSON 备份无意义，不展示） */
    const [scope, setScope] = useState<'all' | 'bar' | 'other'>('all')
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>导入</DialogTitle>
                    <DialogDescription>只添加缺失书签，已有书签和目录保留。导入不进收纳盒。</DialogDescription>
                </DialogHeader>
                <SettingsGroup>
                    {browserReady && (
                        <SettingsRow label="当前浏览器" hint="补入库里还没有的书签，已有条目不动。">
                            <Btn disabled={browserDisabled} onClick={onBrowser}>
                                补入缺失书签…
                            </Btn>
                        </SettingsRow>
                    )}
                    <SettingsRow label="浏览器书签文件" hint="Netscape HTML。可只导入收藏夹栏或其他书签。">
                        <FilePick
                            accept=".html,.htm,text/html"
                            onFile={file => {
                                onHtml(file, scope)
                                onOpenChange(false)
                            }}
                        >
                            选择 HTML
                        </FilePick>
                    </SettingsRow>
                    <div className="flex flex-wrap items-center gap-2 py-2.5 text-xs">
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
                    <SettingsRow label="本工具备份" hint="JSON。按条目补回，不清空当前库。">
                        <FilePick
                            accept=".json,application/json"
                            onFile={file => {
                                onJson(file)
                                onOpenChange(false)
                            }}
                        >
                            选择 JSON
                        </FilePick>
                    </SettingsRow>
                </SettingsGroup>
                <DialogFooter>
                    <DialogClose asChild>
                        <Btn>关闭</Btn>
                    </DialogClose>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}

function ExportDialog({
    open,
    onOpenChange,
    onJson,
    onHtml,
}: {
    open: boolean
    onOpenChange: (v: boolean) => void
    onJson: () => void
    onHtml: () => void
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>导出</DialogTitle>
                    <DialogDescription>下载当前账号的数据。完整备份用 JSON，导入浏览器用 HTML。</DialogDescription>
                </DialogHeader>
                <SettingsGroup>
                    <SettingsRow label="完整备份" hint="JSON。含私密和资料，不含密码、令牌和快照文件。">
                        <Btn
                            onClick={() => {
                                onJson()
                                onOpenChange(false)
                            }}
                        >
                            <Download /> 导出 JSON
                        </Btn>
                    </SettingsRow>
                    <SettingsRow label="浏览器书签" hint="HTML。可直接导入 Chrome、Edge 等浏览器。">
                        <Btn
                            onClick={() => {
                                onHtml()
                                onOpenChange(false)
                            }}
                        >
                            <Download /> 导出 HTML
                        </Btn>
                    </SettingsRow>
                </SettingsGroup>
                <DialogFooter>
                    <DialogClose asChild>
                        <Btn>关闭</Btn>
                    </DialogClose>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    )
}
