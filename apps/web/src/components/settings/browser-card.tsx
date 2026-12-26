import { useEffect, useState } from 'react'
import { useRoute, useShell } from '@/components/layout'
import { Btn } from '@/components/shared'
import type { BrowserStatus, BrowserAction } from '@mf/shared'
import { sameServiceOrigin } from '@mf/shared'
import { AccountMismatch, CONNECT_HINT, Disconnected, listenForPair, PAIR_HASH } from '@/lib/browser-link'
import { SectionTitle, SettingsDisclosure } from './section-title'
import { SettingsGroup, SettingsRow } from './settings-row'
import { useBrowserControls } from './use-browser-controls'

const REFRESH_MS = 15_000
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
export function BrowserCard() {
    const { cfg, currentUser } = useShell()
    const { params } = useRoute()
    const pairing = params.get('pair') === '1'
    const install = params.get('install') === '1'
    const [auto, setAuto] = useState(false)
    const [pairError, setPairError] = useState('')
    const { status, statusError, actionError, pendingAction, busy, refresh, execute } = useBrowserControls(cfg, REFRESH_MS)
    useEffect(() => {
        setPairError('')
        setAuto(false)
        if (pairing) return listenForPair(cfg, setPairError, setAuto)
    }, [pairing, cfg])
    useEffect(() => {
        if (pairing && status && location.hash === PAIR_HASH) {
            const next = sessionStorage.getItem('mf-after-pair') === 'overview' ? '#overview' : '#settings/browser'
            sessionStorage.removeItem('mf-after-pair')
            location.replace(next)
        }
    }, [pairing, status])
    const canPair = sameServiceOrigin(cfg.serverUrl, location.origin) && location.pathname === '/' && !location.search
    const locked = busy || status?.paused
    const guard = status?.on && (status.info?.deleteGuard || status.info?.state === 'pending_confirm')
    const connectionError =
        statusError?.message === CONNECT_HINT || statusError instanceof Disconnected ? undefined : statusError?.message
    const mismatch = statusError instanceof AccountMismatch

    function run(action: BrowserAction) {
        if (action === 'confirm' && (!status || !window.confirm(summary(status) + '。确认删除这批书签？'))) return
        void execute(action)
    }

    return (
        <div className="settings-stack">
            <div>
                <SectionTitle>当前浏览器</SectionTitle>
                {!status && !statusError && <p className="settings-help">正在检查插件连接…</p>}
                {status && (
                    <div className="data-row flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-3">
                        <div className="text-sm">
                            <span className="mr-2 inline-block size-2 rounded-full bg-green-600" />
                            已连接 · {status.username} · 插件 v{status.version}
                            <p className="text-muted-foreground mt-1 break-all text-xs">{cfg.serverUrl}</p>
                        </div>
                        <span className="settings-help">切换服务或断开连接，请点插件左下角的账号。</span>
                    </div>
                )}
                {!status && statusError && (
                    <section aria-label="浏览器连接" className="space-y-3 rounded-lg bg-muted px-4 py-3 text-sm">
                        {auto ? <p role="status">正在连接浏览器…</p> : !canPair ? (
                            <p>请从服务地址 <b>{cfg.serverUrl}</b> 打开管理台，再进入「浏览器与同步」。</p>
                        ) : (
                            <>
                                <p className="font-semibold">
                                    {mismatch ? '插件与管理台账号不同' : pairing ? '打开插件即可连接' : '当前浏览器尚未连接'}
                                </p>
                                {!mismatch && (pairing ? (
                                    <>
                                        <p>
                                            保持此页打开，点击浏览器工具栏的藏舟，插件会自动登录
                                            <b className="ml-1">{currentUser?.username || '管理员'}</b>。
                                        </p>
                                        <p className="settings-help">
                                            首次连接服务可能需要核对地址。连上后会默认同步收藏夹。
                                        </p>
                                    </>
                                ) : (
                                    <p className="settings-help">
                                        连接后可从本机收藏夹导入书签，并默认同步两端改动。
                                    </p>
                                ))}
                                {pairError && <p role="alert">{pairError}</p>}
                                {connectionError && <p role="alert">{connectionError}</p>}
                                {(!pairing && !mismatch || connectionError) && (
                                    <div className="flex flex-wrap gap-2">
                                        {!pairing && !mismatch && <Btn size="xs" primary onClick={() => (location.hash = PAIR_HASH)}>连接浏览器</Btn>}
                                        {connectionError && <Btn size="xs" onClick={() => void refresh()}>重新检测</Btn>}
                                    </div>
                                )}
                                {!mismatch && (
                                    <SettingsDisclosure summary="安装插件" open={install}>
                                        <p className="mt-2 text-[13px] leading-5">
                                            解压与服务配套的藏舟插件包。在 Chrome 或 Edge
                                            的「管理扩展」中开启开发者模式，选择「加载已解压的扩展」，选中包含 manifest.json
                                            的目录。安装后回到此页，按连接提示操作。
                                        </p>
                                    </SettingsDisclosure>
                                )}
                            </>
                        )}
                    </section>
                )}
                {busy && <p role="status" id="msg-sync" className="mt-2 text-xs">
                    {pendingAction === 'enable' ? '正在全量对齐，请稍候…' : '正在处理…'}
                </p>}
                {actionError && <p role="alert" className="mt-2 settings-help">{actionError}</p>}
            </div>
            {status && (
                <>
                    <div>
                        <SectionTitle>收藏夹同步</SectionTitle>
                        <SettingsRow
                            label="开启双向同步"
                            htmlFor="sync-master"
                            hint="仅影响当前浏览器。默认开启；首次对齐后，两端的增删和移动会互相同步。"
                        >
                            <Btn size="sm" disabled={!status.on || locked || !!guard} onClick={() => void run('sync')}>
                                立即同步
                            </Btn>
                            <input
                                id="sync-master"
                                className="accent-primary size-4"
                                type="checkbox"
                                checked={status.on}
                                disabled={locked}
                                onChange={() => void run(status.on ? 'disable' : 'enable')}
                            />
                        </SettingsRow>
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
                        <SettingsGroup>
                            <SettingsRow
                                label="投递文件夹位置"
                                htmlFor="inbox-parent"
                                hint={
                                    !status.ready
                                        ? '未找到投递文件夹'
                                        : status.pending
                                          ? status.pending + ' 条待同步'
                                          : '拖入书签后自动整理，结果可在书签库查看。'
                                }
                            >
                                <select
                                    id="inbox-parent"
                                    className="h-8 rounded-md border bg-background px-2 text-sm"
                                    value={status.parent}
                                    disabled={locked}
                                    onChange={e => void run(e.target.value === '2' ? 'other' : 'bar')}
                                >
                                    <option value="1">书签栏</option>
                                    <option value="2">其他书签</option>
                                </select>
                            </SettingsRow>
                        </SettingsGroup>
                        {(status.lastError || !status.ready || !!status.pending) && (
                            <div className="mt-2 flex flex-wrap items-center gap-2 settings-help">
                                {status.lastError && <span>{status.lastError}</span>}
                                <Btn
                                    size="xs"
                                    disabled={locked}
                                    onClick={() => void run(!status.ready ? 'repair' : 'retry')}
                                >
                                    修复并重试
                                </Btn>
                            </div>
                        )}
                    </div>
                </>
            )}
        </div>
    )
}
