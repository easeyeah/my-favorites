import { useState, useEffect, useCallback, useRef, type ReactNode } from 'react'
import { useRoute, useShell } from '@/components/layout'
import { Btn } from '@/components/shared'
import type { BrowserStatus, BrowserAction } from '@mf/shared'
import { browserAction, CONNECT_HINT, CONNECTION_CHANGED, listenForPair, PAIR_HASH } from '@/lib/browser-link'
import { SectionTitle } from './section-title'

const REFRESH_MS = 15_000 // 仅在可见的同步页检查后台变化
function summary(s: BrowserStatus) {
    if (s.paused) return '同步已暂停，请在数据管理中查看重新导入任务。'
    if (!s.on) return '同步已关闭，浏览器中的书签会保留。'
    const i = s.info
    if (!i) return '等待首次同步…'
    if (i.state === 'pending_confirm' || i.deleteGuard)
        return `${i.pendingDeleteCount ?? i.deleteGuard?.count ?? 0} 条删除待确认`
    if (i.state === 'error' || (i.ok === false && i.state !== 'retrying'))
        return (i.error || '同步失败') + '，请检查连接后重试。'
    if (i.state === 'retrying')
        return `${(i.retryCount ?? 0) + (i.outboxCount ?? 0)} 条变更待重试 · ${i.error ?? '将自动重试'}`
    const detail = [
        ['库到浏览器', i.stats?.pulledApplied],
        ['浏览器到库', i.stats?.pushedOk],
        ['浏览器新建', i.stats?.createdInBrowser],
        ['浏览器删除', i.stats?.deletedBrowser],
        ['库删除', i.stats?.deletedLibrary],
    ]
        .filter(([, count]) => count)
        .map(([label, count]) => label + ' ' + count)
    return [
        '同步完成',
        ...detail,
        i.alignMs && '对齐耗时 ' + (i.alignMs / 1000).toFixed(1) + ' 秒',
        i.at && '上次同步 ' + new Date(i.at).toLocaleString('zh-CN'),
        i.conflicts && i.conflicts + ' 处冲突以管理台为准',
        i.rejectedCount && i.rejectedCount + ' 条变更被拒绝',
    ]
        .filter(Boolean)
        .join(' · ')
}
export function BrowserCard({ fileImport, restore }: { fileImport?: ReactNode; restore?: ReactNode }) {
    const imports = !!fileImport
    const { cfg, currentUser } = useShell()
    const { params } = useRoute()
    const pairing = !imports && params.get('pair') === '1'
    const install = !imports && params.get('install') === '1'
    const [auto, setAuto] = useState(false)
    const [pairError, setPairError] = useState('')
    useEffect(() => {
        setPairError('')
        setAuto(false)
        if (pairing) return listenForPair(cfg, setPairError, setAuto)
    }, [pairing, cfg])
    const [status, setStatus] = useState<BrowserStatus>()
    useEffect(() => {
        if (pairing && status && location.hash === PAIR_HASH) location.replace('#settings/browser')
    }, [pairing, status])
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState('')
    const [note, setNote] = useState('')
    const active = useRef(false)
    const generation = useRef(0)
    const refresh = useCallback(async () => {
        const run = ++generation.current
        try {
            const next = await browserAction(cfg, 'status')
            if (run === generation.current) {
                setStatus(next)
                setError('')
            }
        } catch (e) {
            if (run === generation.current) {
                setStatus(undefined)
                setError(e instanceof Error ? e.message : '请重新连接插件')
            }
        }
    }, [cfg])
    useEffect(() => {
        const check = () => {
            if (!active.current && !document.hidden) {
                setNote('')
                void refresh()
            }
        }
        void refresh()
        window.addEventListener(CONNECTION_CHANGED, check)
        window.addEventListener('focus', check)
        const timer = imports ? undefined : setInterval(check, REFRESH_MS)
        return () => {
            generation.current++
            clearInterval(timer)
            window.removeEventListener(CONNECTION_CHANGED, check)
            window.removeEventListener('focus', check)
        }
    }, [refresh, imports])
    async function run(action: BrowserAction) {
        if (active.current) return
        if (action === 'confirm' && !window.confirm(summary(status!) + '。确认删除这批书签？')) return
        active.current = true
        ++generation.current
        setBusy(true)
        if (action === 'enable' || action === 'disable')
            setStatus(prev => (prev ? { ...prev, on: action === 'enable', info: undefined } : prev))
        setError('')
        setNote(action === 'enable' ? '正在全量对齐，请稍候…' : '正在处理…')
        try {
            await browserAction(cfg, action)
            setNote(imports ? '请在插件窗口核对来源与范围。' : '')
            await refresh()
        } catch (e) {
            setNote('')
            await refresh()
            setError(e instanceof Error ? e.message : '操作未完成，请检查插件连接后重试。')
        } finally {
            active.current = false
            setBusy(false)
        }
    }
    const locked = busy || status?.paused
    const guard = status?.on && (status.info?.deleteGuard || status.info?.state === 'pending_confirm')
    return (
        <div className={imports ? 'mt-6' : 'space-y-6'}>
            <div>
                <SectionTitle>{imports ? '导入书签' : '当前浏览器'}</SectionTitle>
                {!status && !error && <p className="text-muted-foreground text-xs">正在检查插件连接…</p>}
                {status && !imports && (
                    <div className="data-row flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-3">
                        <div className="text-[13px]">
                            <span className="mr-2 inline-block size-2 rounded-full bg-green-600" />
                            已连接 · {status.username} · 插件 v{status.version}
                            <p className="text-muted-foreground mt-1 break-all text-xs">{cfg.serverUrl}</p>
                        </div>
                        <span className="text-xs text-muted-foreground">切换服务或断开连接，请点插件左下角的账号。</span>
                    </div>
                )}
                {imports && (
                    <>
                        <div className="flex flex-wrap gap-2">
                            {status && (
                                <Btn disabled={locked} onClick={() => void run('missing')}>
                                    补入缺失书签…
                                </Btn>
                            )}
                            {fileImport}
                        </div>
                        <p className="text-muted-foreground mt-2 text-xs">
                            {status ? '从当前浏览器补入或选择文件，' : '从文件导入，'}按网址去重，保留已有书签。
                        </p>
                        <details
                            key={String(!!status?.paused)}
                            open={status?.paused || undefined}
                            className="mt-4 rounded-lg bg-muted px-3 py-2"
                        >
                            <summary className="cursor-pointer text-xs font-medium">
                                {status?.paused ? '重导进行中 · 查看或恢复任务' : '高级操作 · 替换整个书签库'}
                            </summary>
                            <p className="my-3 text-xs leading-relaxed">
                                以下操作会替换全部书签、目录和资料。请先关闭双向同步并导出备份。
                            </p>
                            <div className="flex flex-wrap gap-2">
                                {status && (
                                    <Btn disabled={busy} onClick={() => void run('replace')}>
                                        {status.paused ? '查看重导任务' : '从浏览器重新导入…'}
                                    </Btn>
                                )}
                                {restore}
                            </div>
                        </details>
                    </>
                )}
                {note && (
                    <p role="status" id="msg-sync" className="mt-2 text-xs">
                        {note}
                    </p>
                )}
                {!status && error && cfg.token && (
                    <section className="mt-3 space-y-3 rounded-lg bg-muted px-4 py-3 text-[13px]">
                        {auto ? <p role="status">正在连接浏览器…</p> : cfg.serverUrl.replace(/\/$/, '') !== location.origin ||
                        location.search ||
                        location.pathname !== '/' ? (
                            <p>
                                请从服务地址 <b>{cfg.serverUrl}</b> 打开管理台首页，再连接浏览器。
                            </p>
                        ) : (
                            <>
                                <p className="font-semibold">{pairing ? '打开插件即可连接' : '连接当前浏览器'}</p>
                                {pairing ? (
                                    <>
                                        <p>
                                            保持此页打开，点击浏览器工具栏的 my-favorites，插件会自动登录
                                            <b className="ml-1">{currentUser?.username || '管理员'}</b>。
                                        </p>
                                        <p className="text-muted-foreground text-xs">
                                            首次连接自建服务可能需要核对地址。双向同步默认关闭。
                                        </p>
                                        {pairError && <p role="alert">{pairError}</p>}
                                    </>
                                ) : (
                                    <Btn size="xs" primary onClick={() => (location.hash = PAIR_HASH)}>
                                        连接浏览器
                                    </Btn>
                                )}
                                <details open={install || undefined}>
                                    <summary className="cursor-pointer text-xs font-medium">安装插件</summary>
                                    <p className="mt-2 text-xs leading-relaxed">
                                        解压与服务配套的 my-favorites 插件包。在 Chrome 或 Edge
                                        的「管理扩展」中开启开发者模式，选择「加载已解压的扩展」，选中包含 manifest.json
                                        的目录。安装后回到此页，按连接提示操作。
                                    </p>
                                </details>
                            </>
                        )}
                    </section>
                )}
                {error && (!pairing || error !== CONNECT_HINT) && (
                    <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        {error}
                        <Btn size="xs" disabled={busy} onClick={() => void refresh()}>
                            重新检测
                        </Btn>
                    </div>
                )}
            </div>
            {status && !imports && (
                <>
                    <div>
                        <SectionTitle>收藏夹同步</SectionTitle>
                        <div className="data-row flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
                            <label className="flex items-center gap-2">
                                <input
                                    id="sync-master"
                                    className="accent-primary size-4"
                                    type="checkbox"
                                    checked={status.on}
                                    disabled={locked}
                                    onChange={() => void run(status.on ? 'disable' : 'enable')}
                                />
                                开启双向同步
                            </label>
                            <Btn size="xs" disabled={!status.on || locked || !!guard} onClick={() => void run('sync')}>
                                立即同步
                            </Btn>
                        </div>
                        <p className="text-muted-foreground text-xs">
                            仅影响当前浏览器。首次开启将全量对齐，之后两端的增删和移动会互相同步。
                        </p>
                        <p id="sync-status-line" role="status" className="mt-2 break-words text-xs">
                            {summary(status)}
                        </p>
                        {guard && (
                            <div className="mt-3 rounded-lg bg-muted p-3 text-xs">
                                从浏览器恢复会重建书签，原备注和快照无法恢复。
                                <div className="mt-3 flex flex-wrap gap-2">
                                    <Btn size="xs" disabled={locked} onClick={() => void run('restore')}>
                                        取消删除并从保留侧恢复
                                    </Btn>
                                    <Btn danger size="xs" disabled={locked} onClick={() => void run('confirm')}>
                                        确认执行大批量删除
                                    </Btn>
                                </div>
                            </div>
                        )}
                    </div>
                    <div>
                        <SectionTitle>收纳盒</SectionTitle>
                        <label className="data-row flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
                            投递文件夹位置
                            <select
                                className="h-8 rounded-md border bg-background px-2 text-xs"
                                value={status.parent}
                                disabled={locked}
                                onChange={e => void run(e.target.value === '2' ? 'other' : 'bar')}
                            >
                                <option value="1">书签栏</option>
                                <option value="2">其他书签</option>
                            </select>
                        </label>
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            {!status.ready
                                ? '未找到投递文件夹'
                                : status.pending
                                  ? status.pending + ' 条待同步'
                                  : '拖入书签后自动整理，结果可在书签库查看。'}
                            {status.lastError && <span>{status.lastError}</span>}
                            {(!status.ready || status.lastError || !!status.pending) && (
                                <Btn
                                    size="xs"
                                    disabled={locked}
                                    onClick={() => void run(!status.ready ? 'repair' : 'retry')}
                                >
                                    修复并重试
                                </Btn>
                            )}
                        </div>
                    </div>
                </>
            )}
        </div>
    )
}
