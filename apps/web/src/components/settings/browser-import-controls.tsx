import { useState, type ReactNode } from 'react'
import { useShell } from '@/components/layout'
import { Btn } from '@/components/shared'
import { SectionTitle } from './section-title'
import { useBrowserControls } from './use-browser-controls'

export function BrowserImportControls({ fileImport, restore }: { fileImport: ReactNode; restore: ReactNode }) {
    const { cfg } = useShell()
    const { status, busy, actionError, execute } = useBrowserControls(cfg)
    const [opened, setOpened] = useState(false)
    async function open(action: 'missing' | 'replace') {
        setOpened(false)
        if (await execute(action)) setOpened(true)
    }

    return (
        <div>
            <SectionTitle>导入书签</SectionTitle>
            <div className="flex flex-wrap gap-2">
                {status && (
                    <Btn disabled={busy || status.paused} onClick={() => void open('missing')}>
                        补入缺失书签…
                    </Btn>
                )}
                {fileImport}
            </div>
            <p className="settings-help mt-2">
                {status ? '从当前浏览器补入或选择文件，' : '从文件导入，'}按网址去重，保留已有书签。
            </p>
            <details
                key={String(!!status?.paused)}
                open={status?.paused || undefined}
                className="settings-disclosure mt-4"
            >
                <summary>
                    {status?.paused ? '重导进行中 · 查看或恢复任务' : '高级操作 · 替换整个书签库'}
                </summary>
                <p className="my-3 text-[13px] leading-5">
                    以下操作会替换全部书签、目录和资料。请先关闭双向同步并导出备份。
                </p>
                <div className="flex flex-wrap gap-2">
                    {status && (
                        <Btn disabled={busy} onClick={() => void open('replace')}>
                            {status.paused ? '查看重导任务' : '从浏览器重新导入…'}
                        </Btn>
                    )}
                    {restore}
                </div>
            </details>
            {opened && status && <p role="status" className="mt-2 text-xs">请在插件窗口核对来源与范围。</p>}
            {actionError && <p role="alert" className="mt-2 text-xs text-muted-foreground">{actionError}</p>}
        </div>
    )
}
