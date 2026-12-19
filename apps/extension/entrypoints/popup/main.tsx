import { Connection, OnboardingHint, Pending } from './connection'
import { Pair, pairTarget } from './pair'
/** 收藏弹窗。推荐只决定初始去向，用户手选优先，展开后可查看理由与其他目录。 */
import { Icon } from '../../src/components/icon'
import { DestinationPicker, FolderLabel, folderLocation, folderLocations, inbox, type Destination } from './destination-picker'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { browser } from 'wxt/browser'
import { deploymentLabel, reportedDeployment, type DeploymentKind, matchCategoryFolderGlobally, matchFolderByCodePrefix, matchFolderExact, splitCategoryPath } from '@mf/shared'
import { api, getConfig, trackEvent, type ExtensionConfig, type FolderDto, type InboxItemDto, type SuggestDto } from '../../src/lib/api'
import {
    isConfidentCandidate,
    pickDefaultFolderId,
    SUGGEST_NEW_CATEGORY_CONFIDENCE,
} from '../../src/lib/suggest-confidence'
import './popup.css'

const POPUP_SUGGEST_TIMEOUT_MS = 14_000

function hostOf(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, '')
    } catch {
        return url
    }
}

function Popup({cfg}:{cfg:ExtensionConfig}) {
    const [account,setAccount]=useState(false)
    const [name,setName]=useState(cfg.accountName)
    const [deployment, setDeployment] = useState(cfg.deployment)
    const [tabInfo, setTabInfo] = useState<chrome.tabs.Tab | null>()
    const [suggest, setSuggest] = useState<SuggestDto | null>(null)
    // false=正常；字符串=被隐私策略拦截的原因码（区分「命中清单」与「规则未加载」，不误标用户网站为隐私站）
    const [privacy, setPrivacy] = useState<false | 'privacy_domain' | 'private_bookmark' | 'policy_not_loaded'>(false)
    const privacyReason = (r: string): typeof privacy =>
        r === 'privacy_domain' || r === 'private_bookmark' || r === 'policy_not_loaded' ? r : 'policy_not_loaded'
    const [folders, setFolders] = useState<FolderDto[]>([])
    const [foldersLoaded, setFoldersLoaded] = useState(false)
    const [manual, setManual] = useState<Destination | null>(null)
    const [panel, setPanel] = useState<'folders' | 'note' | 'queue' | null>(null)
    // 收纳盒原本不拍快照，保持默认关闭，单次开启不更改普通收藏的偏好。
    const [inboxSnapshot, setInboxSnapshot] = useState(false)
    // 站点图标加载失败（内网页/坏链接）时回退品牌标
    const openAdmin = async (sync = false) => {
        const result = await browser.runtime.sendMessage({ type: 'open-admin', sync })
        if (result?.error) setStatus('打开失败，请检查服务地址')
        else window.close()
    }
    const [connection, setConnection] = useState('检测中')
    const [alert, setAlert] = useState('')
    useEffect(() => {
        void browser.runtime.sendMessage({ type: 'sync-status' }).then(result => {
            if (result?.on && result.info?.state && result.info.state !== 'ok')
                setAlert(result.info.state === 'pending_confirm' ? '删除待确认' : '同步异常')
        }).catch(() => setAlert('检查同步'))
        void api<{ username?: string; deployment?: DeploymentKind; deployMode?: string }>('/auth/me', { signal: AbortSignal.timeout(3000), redirect: 'error' })
            .then(me => {
                setName(me.username || '当前账号')
                setDeployment(reportedDeployment(me) ?? cfg.deployment)
                setConnection('已连接')
            })
            .catch(e => setConnection(String(e).includes('401') ? '授权已失效' : '检查连接'))
    }, [])
    const [iconOk, setIconOk] = useState(true)
    const [snapshotOn, setSnapshotOn] = useState(true)
    const [note, setNote] = useState('')
    const [status, setStatus] = useState('')
    const [busy, setBusy] = useState(false)
    const [suggesting, setSuggesting] = useState(false)
    const [inboxItems, setInboxItems] = useState<InboxItemDto[]>([])
    const [deviceId, setDeviceId] = useState<string>('')

    const flash = (t: string) => {
        setStatus(t)
        setTimeout(() => setStatus(''), 3500)
    }

    const loadInbox = useCallback(() => {
        void api<{ items: InboxItemDto[]; placed: unknown[]; ambiguousCount: number }>('/inbox/items', {})
            .then(r => {
                setInboxItems(r.items)
            })
            .catch(() => undefined)
    }, [])

    const refreshSuggest = useCallback(async (url: string, title: string) => {
        if (!/^https?:/.test(url)) return
        setSuggesting(true)
        try {
            const res = (await Promise.race([
                browser.runtime.sendMessage({
                    type: 'popup-suggest',
                    url,
                    title,
                }),
                new Promise<{ error: string }>(resolve =>
                    setTimeout(() => resolve({ error: 'popup_suggest_timeout' }), POPUP_SUGGEST_TIMEOUT_MS),
                ),
            ])) as { suggest?: SuggestDto; error?: string } | undefined
            if (!res?.suggest) throw new Error(res?.error ?? 'no_response')
            setSuggest(res.suggest)
        } catch (err) {
            setSuggest(null)
            setStatus(String(err).includes('timeout') ? '推荐超时，可手选目录' : '推荐不可用，可手选目录')
            setTimeout(() => setStatus(''), 3500)
        } finally {
            setSuggesting(false)
        }
    }, [])

    useEffect(() => {
        void (async () => {
            const [t, dv, prefs] = await Promise.all([
                browser.tabs.query({ active: true, currentWindow: true }).then(([x]) => x ?? null),
                import('../../src/lib/device').then(m => m.getDeviceId()),
                browser.storage.local.get(['snapshotDefault']).catch(() => ({ snapshotDefault: false })),
            ])
            setDeviceId(dv)
            setSnapshotOn(prefs['snapshotDefault'] !== false)
            if (t?.url && /^https?:/.test(t.url)) {
                const reason = await decidePrivacySafe('read_content', t.url)
                    .then(d => d.allowed ? false as const : privacyReason(d.reason))
                    .catch(() => 'policy_not_loaded' as const)
                setPrivacy(reason)
                if (!reason) void refreshSuggest(t.url, t.title ?? '')
            }
            setTabInfo(t)
            void api<FolderDto[]>('/folders', {})
                .then(items => {
                    setFolders(items)
                    setFoldersLoaded(true)
                })
                .catch(() => setStatus('无法加载目录，请检查连接'))
            loadInbox()
        })().catch(() => {
            setTabInfo(null)
            setStatus('无法读取当前网页，请重新打开弹窗')
        })
    }, [loadInbox, refreshSuggest])

    const sendToInbox = async () => {
        setBusy(true)
        try {
            const res = await browser.runtime.sendMessage({
                type: 'save-to-inbox', note: note || undefined, snapshot: inboxSnapshot,
            }) as { saved?: boolean; error?: string } | undefined
            if (typeof res?.saved !== 'boolean' || res.error) {
                void trackEvent('bookmark_saved', {
                    surface: 'popup',
                    persisted: false,
                    duplicate: false,
                    reason: res?.error ? 'other' : 'network',
                })
                throw new Error(res?.error ?? '后台无响应')
            }
            setStatus(res.saved ? '已放入收纳盒' : '已收藏过')
            setTimeout(() => window.close(), 180)
        } catch (err) {
            setBusy(false)
            flash(`收藏失败：${String(err).slice(0, 60)}`)
        }
    }

    /** 变体 A：收藏到 AI 建议目录（或用户改选的目录）+ 快照开关 + 备注 */
    const saveToFolder = (folderId: string) => {
        if (!folderId) return
        setBusy(true)
        setStatus('收藏中…')
        void browser.runtime.sendMessage(
            { type: 'save-current', folderId, note: note || undefined, snapshot: !privacy && snapshotOn, userChoice: true },
            (res: { saved?: boolean; folderName?: string; error?: string } | undefined) => {
                setBusy(false)
                const done = Boolean(res && !res.error)
                if (!done) {
                    void trackEvent('bookmark_saved', {
                        surface: 'popup',
                        persisted: false,
                        duplicate: false,
                        reason: res?.error ? 'other' : 'network',
                    })
                }
                setStatus(
                    res?.error
                        ? `收藏失败：${res.error.slice(0, 60)}`
                        : res?.saved
                          ? `已收藏到 ${res.folderName ?? '目标目录'}`
                          : res
                            ? '已收藏过（未重复）'
                            : '收藏失败：后台无响应（服务端不可达？）',
                )
                setTimeout(() => setStatus(''), 3500)
                if (done) setTimeout(() => window.close(), 180)
            },
        )
    }

    /**
     * D144：新建目录按分隔符逐级建子目录（「娱乐\视频」→ 娱乐/视频 两层），不是把一个
     * 带斜杠的字符串当目录名。逐级复用已有目录（顶级走 D99/D131 全局梯子，子级在父下
     * 精确名/编号前缀匹配），缺哪级补哪级；复用梯子与收纳盒归位同一份 shared 实现。
     */
    const createFolderAndSave = async (rawName: string) => {
        const segments = splitCategoryPath(rawName)
            .map(seg => seg.slice(0, 60))
            .filter(Boolean)
        if (segments.length === 0) return
        setBusy(true)
        try {
            const known = [...folders]
            let parentId: string | null = null
            let leaf: FolderDto | undefined
            for (const seg of segments) {
                const hit: FolderDto | undefined =
                    parentId === null
                        ? matchCategoryFolderGlobally(known, seg)
                        : (matchFolderExact(
                              known.filter(f => f.parent_id === parentId),
                              seg,
                          ) ??
                          matchFolderByCodePrefix(
                              known.filter(f => f.parent_id === parentId),
                              seg,
                          ))
                if (hit) {
                    parentId = hit.id
                    leaf = hit
                    continue
                }
                const created: FolderDto = await api<FolderDto>('/folders', {
                    method: 'POST',
                    body: JSON.stringify({ name: seg, parentId }),
                })
                known.push(created)
                setFolders(prev => (prev.some(f => f.id === created.id) ? prev : [...prev, created]))
                parentId = created.id
                leaf = created
            }
            if (!leaf) return
            setManual({ kind: 'folder', id: leaf.id, name: segments.join(' / ') })
            saveToFolder(leaf.id)
        } catch (err) {
            setBusy(false)
            flash(`新建目录失败：${String(err).slice(0, 60)}`)
        }
    }

    /** 手动选目录（收纳盒条目 assign；隐私条目可按域名记忆） */
    const assign = (bookmarkId: string, folderId: string, rememberDomain = false) => {
        void api('/inbox/assign', {
            method: 'POST',
            body: JSON.stringify({ bookmarkId, folderId, deviceId, rememberDomain }),
        })
            .then(() => {
                flash('已归位')
                loadInbox()
            })
            .catch((err: unknown) => flash(`归位失败：${String(err).slice(0, 60)}`))
    }

    const retry = (bookmarkId: string) => {
        void api('/inbox/retry', { method: 'POST', body: JSON.stringify({ bookmarkId, deviceId }) })
            .then(() => {
                flash('已重新排队处理')
                setTimeout(loadInbox, 1200)
            })
            .catch((err: unknown) => flash(`重试失败：${String(err).slice(0, 60)}`))
    }

    const folderOptions = useMemo(() => folderLocations(folders), [folders])
    const currentUrl = tabInfo?.url ?? ''
    const savable = /^https?:/.test(currentUrl)
    const suggestedId = pickDefaultFolderId(suggest?.candidates) ||
        (suggest?.source !== 'none' && isConfidentCandidate(suggest) ? suggest?.folderId : null)
    const topId = foldersLoaded && !folderOptions.some(f => f.id === suggestedId) ? null : suggestedId
    const top = suggest?.candidates?.find(c => c.folderId === topId)
    const suggestedPath = top?.path?.length ? top.path : suggest?.folderId === topId ? suggest?.folderPath : undefined
    const newName = !suggest?.folderId && (suggest?.confidence ?? 0) >= SUGGEST_NEW_CATEGORY_CONFIDENCE
        ? suggest?.newCategorySuggestions?.[0] : undefined
    const automatic: Destination | null = privacy ? null
        : newName ? { kind: 'new', name: newName }
        : topId ? { kind: 'folder', id: topId, name: top?.name || suggestedPath?.at(-1) || suggest?.category || '' }
        : inbox
    const destination = manual ?? automatic
    const existing = destination?.kind === 'folder' ? folderOptions.find(f => f.id === destination.id) : undefined
    const folderTrail = destination?.kind === 'folder'
        ? existing ?? folderLocation(!manual && suggestedPath?.length ? suggestedPath : [destination.name], false)
        : undefined
    const destinationLabel = folderTrail?.label ?? destination?.name ?? '选择目录'
    const inInbox = destination?.kind === 'inbox'
    const creating = destination?.kind === 'new'
    const hint = suggest?.emptyReason && ({
        unconfigured: '未配置模型',
        restricted: '推荐受限',
        invalid_evidence: '页面依据不足',
        uncertain: '用途不明',
        no_match: '暂无匹配',
        model_failed: '推荐不可用',
    } as const)[suggest.emptyReason]
    const badge = creating ? '新建' : manual || privacy ? '' : suggesting ? '推荐中…'
        : !inInbox ? '推荐' : hint || (suggest?.candidates?.length ? '可手选' : '自动归位')
    const snapshot = inInbox ? inboxSnapshot : snapshotOn
    const toggle = (next: NonNullable<typeof panel>) => setPanel(prev => prev === next ? null : next)
    const save = () => {
        if (!destination || !savable || busy) return
        setPanel(null)
        setManual(destination)
        if (destination.kind === 'new') void createFolderAndSave(destination.name)
        else if (destination.kind === 'folder') saveToFolder(destination.id)
        else void sendToInbox()
    }

    if (account) return <Connection initial={{...cfg,accountName:name,deployment}} expired={connection==='授权已失效'} back={()=>setAccount(false)}/>
    return (
        <main className="popup" aria-busy={tabInfo === undefined} onKeyDown={e => {
            if (e.key === 'Escape' && panel) {
                e.preventDefault()
                setPanel(null)
            }
        }}>
            <OnboardingHint />
            <header className="flex items-center gap-2.5">
                <h1 className="sr-only">my-favorites</h1>
                <span className="site-mark">
                    <img src={tabInfo?.favIconUrl && iconOk ? tabInfo.favIconUrl : '/brand/mark-color.svg'}
                        onError={() => setIconOk(false)} alt="" className="size-6 rounded-md object-contain" />
                </span>
                <div className="min-w-0 flex-1">
                    <p className="truncate text-[14px] font-semibold" title={tabInfo?.title}>{tabInfo?.title || hostOf(currentUrl)}</p>
                    <p className="muted truncate text-xs">{hostOf(currentUrl)}</p>
                </div>
                {inboxItems.length > 0 && (
                    <button className="tool relative" aria-expanded={panel === 'queue'} title="收纳盒"
                        aria-label={`收纳盒，${inboxItems.length} 条`} onClick={() => toggle('queue')}>
                        <Icon name="inbox" size={18} />
                        <span className="count">{inboxItems.length > 99 ? '99+' : inboxItems.length}</span>
                    </button>
                )}
            </header>
            <div className="scroll-slim min-h-0 overflow-y-auto">
                {tabInfo === undefined && <div className="h-[110px]" />}
                {savable && (
                    <section>
                        <div className="mb-2 flex items-center justify-between text-xs">
                            <span className="muted">收藏到</span>
                            {privacy && <span className="text-amber-700 dark:text-amber-400">
                                <Icon name="shield" size={14} /> {privacy === 'policy_not_loaded' ? '隐私规则未同步' : '隐私保护'} · 仅存网址
                            </span>}
                        </div>
                        <button className="destination" aria-expanded={panel === 'folders'}
                            aria-label={`收藏到 ${creating ? '新建 ' : ''}${destinationLabel}`}
                            title={destinationLabel} disabled={busy}
                            onClick={() => toggle('folders')}>
                            <Icon name={inInbox ? 'inbox' : creating ? 'create' : 'folder'} size={19} className="accent" />
                            {folderTrail && destination ? (
                                <FolderLabel parent={folderTrail.parentLabel} name={existing?.name ?? destination.name} />
                            ) : (
                                <span className="flex-1 truncate text-left text-sm font-medium" dir="rtl">
                                    <bdi>{destination?.name || '选择目录'}</bdi>
                                </span>
                            )}
                            {badge && <span className="badge" aria-live="polite">
                                {!inInbox && !creating && <Icon name="spark" size={13} />} {badge}
                            </span>}
                            <svg className="muted chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                                <path d="m6 9 6 6 6-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
                            </svg>
                        </button>
                        {panel === 'folders' && (
                            <DestinationPicker folders={folderOptions} suggestion={suggest} privacy={!!privacy}
                                selected={destination} onChoose={next => {
                                    setManual(next)
                                    setPanel(null)
                                }} />
                        )}
                    </section>
                )}
                {panel === 'queue' && inboxItems.length > 0 && (
                    <section className="mt-3">
                        <p className="muted text-xs">收纳盒 · {inboxItems.length}</p>
                        <ul className="divide-y divide-neutral-100 text-[13px] dark:divide-neutral-800">
                            {inboxItems.map(it => (
                                <li key={it.id} className="py-2">
                                    <div className="truncate font-medium">{it.title}</div>
                                    <div className="mt-0.5 truncate text-xs text-neutral-400">
                                        {hostOf(it.url_canonical)}
                                    </div>
                                    {it.state === 'pending' && (
                                        <p className="mt-1 text-xs text-neutral-400">
                                            <Icon name="clock" /> 正在归位…
                                        </p>
                                    )}
                                    {it.state === 'retry' && (
                                        <p className="mt-1 flex items-center gap-2 text-xs text-amber-600">
                                            暂不可用 · 第 {it.attempts + 1}/5 次
                                            <button
                                                className="rounded-md bg-neutral-100 px-1.5 py-0.5 hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
                                                onClick={() => retry(it.id)}
                                            >
                                                重试
                                            </button>
                                        </p>
                                    )}
                                    {it.state === 'ambiguous' && (
                                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                            {it.suggestCategory && (
                                                <span className="text-xs text-amber-600">
                                                    AI 倾向「{it.suggestCategory}」
                                                </span>
                                            )}
                                            {folderOptions.slice(0, 3).map(f => (
                                                <button
                                                    key={f.id}
                                                    title={f.label}
                                                    className="flex h-7 max-w-full items-center gap-1 rounded-md bg-neutral-100 px-2 text-xs text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                                                    onClick={() => assign(it.id, f.id, it.is_private === 1)}
                                                >
                                                    <Icon name="folder" /><span className="truncate" dir="rtl"><bdi dir="ltr">{f.label}</bdi></span>
                                                </button>
                                            ))}
                                        </div>
                                    )}
                                    {it.state === 'privacy_hold' && (
                                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                            <span className="text-xs text-red-600"><Icon name="shield" /> 仅存 URL</span>
                                            {folderOptions.slice(0, 3).map(f => (
                                                <button
                                                    key={f.id}
                                                    title={f.label}
                                                    className="flex h-7 max-w-full items-center gap-1 rounded-md bg-neutral-100 px-2 text-xs text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                                                    onClick={() => assign(it.id, f.id, true)}
                                                >
                                                    <Icon name="folder" /><span className="truncate" dir="rtl"><bdi dir="ltr">{f.label}</bdi></span>
                                                </button>
                                            ))}
                                            {folderOptions.length > 0 && (
                                                <button
                                                    className="rounded-md bg-neutral-100 px-1.5 py-1 text-xs hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
                                                    title={`按域名记忆：${hostOf(it.url_canonical)} 以后自动进「${(folderOptions.find(f => f.id === it.domainRuleFolderId) ?? folderOptions[0]!).label}」`}
                                                    onClick={() =>
                                                        assign(
                                                            it.id,
                                                            it.domainRuleFolderId ?? folderOptions[0]!.id,
                                                            true,
                                                        )
                                                    }
                                                >
                                                    按域名记忆
                                                </button>
                                            )}
                                        </div>
                                    )}
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
                {savable && !privacy && (
                    <section>
                        <div className="actions">
                            <button className="tool" onClick={() => toggle('note')} aria-expanded={panel === 'note'}>
                                <Icon name="edit" /> {note ? '已写备注' : '备注'}
                            </button>
                            <button role="switch" className="tool" aria-checked={snapshot} aria-label="保存快照"
                                disabled={busy}
                                onClick={() => {
                                    if (inInbox) {
                                        setManual(inbox)
                                        setInboxSnapshot(!snapshot)
                                    } else {
                                        setSnapshotOn(!snapshot)
                                        void browser.storage.local.set({ snapshotDefault: !snapshot })
                                    }
                                }}>
                                <Icon name="camera" /> 快照 <span className="track" />
                            </button>
                        </div>
                        {panel === 'note' && (
                            <textarea autoFocus aria-label="备注" className="field resize-none" rows={2}
                                placeholder="写点备注…" value={note} onChange={e => setNote(e.target.value)} />
                        )}
                    </section>
                )}
            </div>
            <footer>
                <Pending/>
                {status && <p role="status" className="muted mb-2 break-words text-center text-xs">{status}</p>}
                <button className="primary" disabled={!savable || busy || !destination} onClick={save}>
                    <Icon name={busy ? 'clock' : creating ? 'create' : 'bookmark'} size={17} />
                    {tabInfo === undefined ? '读取中…' : busy ? '收藏中…' : !savable ? '此页不支持收藏' : creating ? '新建并收藏' : '收藏'}
                </button>
                <div className="mt-3 flex items-center justify-between text-xs">
                    <button className="flex max-w-32 items-center gap-1 muted" title={`${connection} · ${deploymentLabel(deployment)} · ${cfg.serverUrl}`}
                        aria-label="管理插件连接" onClick={()=>setAccount(true)}>
                        <span className={'inline-block size-1.5 shrink-0 rounded-full '+(connection==='已连接'?'bg-green-600':'bg-amber-500')}/>
                        <span className="truncate">{connection === '已连接' ? [deployment && deploymentLabel(deployment), name].filter(Boolean).join(' · ') : connection}</span>
                        <span aria-hidden="true">▾</span>
                    </button>
                    {alert && (
                        <button className="text-amber-600" onClick={() => void openAdmin(true)}>
                            {alert}
                        </button>
                    )}
                    <button className="font-medium accent" onClick={() => void openAdmin()}>
                        打开管理台
                    </button>
                </div>
            </footer>
        </main>
    )
}

// decidePrivacy 由 background/lib 导出（popup 里做本地前置判定）
async function decidePrivacySafe(action: 'read_content', url: string) {
    const { decidePrivacy } = await import('../../src/lib/privacy')
    return decidePrivacy(action, url)
}

function App() {
    const [cfg,setCfg]=useState<ExtensionConfig>()
    const [target,setTarget]=useState<ReturnType<typeof pairTarget>>()
    const [failure,setFailure]=useState(false)
    useEffect(()=>{
        Promise.all([getConfig(),browser.tabs.query({active:true,currentWindow:true})])
            .then(([initial,[tab]])=>{setTarget(pairTarget(tab));setCfg(initial)})
            .catch(()=>setFailure(true))
    },[])
    const [manage,setManage]=useState(false)
    if(!cfg) return <main className="popup">{failure?'无法读取连接，请重新打开插件。':'正在读取连接…'}</main>
    if(target&&!manage) return <Pair target={target} manage={()=>setManage(true)}/>
    if(!cfg.token||manage) return <Connection initial={cfg} pairing={manage} back={manage?()=>{void getConfig().then(next=>{setCfg(next);setManage(false)})}:undefined}/>
    return <Popup cfg={cfg}/>
}
createRoot(document.getElementById('root')!).render(<App/>)
