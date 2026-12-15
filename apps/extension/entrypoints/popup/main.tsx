/**
 * popup · 一键收藏 + 收纳盒管理（2026-11-20 单面化定稿，替代 ptabs 标签制）
 *
 * 用户拍板：就留一个按钮 + 一个页面信息——
 *  · 顶部仅一条品牌栏（图形标 + ⚙ 设置），无页签；
 *  · 页面信息（真实站点图标 + 标题 + host）在最上；
 *  · 其他信息一律沉到下方滚动区，且「有才显示」：收纳盒待处理；
 *  · 唯一主按钮固定底部（D133 改实色蓝「确定…」口径，取代 D46 浅靛弱化）；快照/备注/改目录收进按钮上方「更多」。
 * 与浏览器融合：贴边交由原生气泡裁切；定高 320×450，切内容窗体不跳。
 *
 * 收藏语义不变（D37/D27）：A=自动分类命中（规则/LLM，D133）「确定收藏到「X」」；B=无候选「确定收藏到收纳盒」异步分类；
 * 隐私域名仅存 URL 手动选目录；D42 起无聊天面，歧义处理在收纳盒条目内。
 */
import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { browser } from 'wxt/browser'
import { matchCategoryFolderGlobally, matchFolderByCodePrefix, matchFolderExact, splitCategoryPath } from '@mf/shared'
import { api, getConfig, type FolderDto, type InboxItemDto, type SuggestDto } from '../../src/lib/api'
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

/**
 * AI 识别仪式卡（样式在 popup.css：流光渐变字 + 错拍呼吸星芒 + 三根微光扫过的骨架条）——
 * 骨架即「候选即将长出来的形状」，识别完成无缝换成真实候选；reduced-motion 自动去动。
 */
function AiThinking() {
    return (
        <div className="rounded-2xl bg-[#007AFF]/[0.06] px-3 py-3 dark:bg-[#007AFF]/15">
            <div className="flex items-center gap-2">
                <span className="flex items-center gap-px leading-none" aria-hidden>
                    <span className="ai-spark text-[14px]">✦</span>
                    <span className="ai-spark text-[10px]" style={{ animationDelay: '0.3s' }}>
                        ✦
                    </span>
                </span>
                <span className="ai-flow text-sm font-semibold">AI 正在阅读本页…</span>
            </div>
            <div className="mf-skel-stack mt-2.5 space-y-1.5" aria-hidden>
                <div className="mf-skel h-9 rounded-xl" />
                <div className="mf-skel h-6 w-4/5 rounded-lg" />
                <div className="mf-skel h-6 w-3/5 rounded-lg" />
            </div>
            <p className="mt-2 text-xs text-neutral-400">正文内容 · 站点信号 · 匹配你的目录体系</p>
        </div>
    )
}

function Popup() {
    const [tabInfo, setTabInfo] = useState<chrome.tabs.Tab | null>(null)
    const [suggest, setSuggest] = useState<SuggestDto | null>(null)
    // false=正常；字符串=被隐私策略拦截的原因码（区分「命中清单」与「规则未加载」，不误标用户网站为隐私站）
    const [privacy, setPrivacy] = useState<false | 'privacy_domain' | 'private_bookmark' | 'policy_not_loaded'>(false)
    const privacyReason = (r: string): typeof privacy =>
        r === 'privacy_domain' || r === 'private_bookmark' || r === 'policy_not_loaded' ? r : 'policy_not_loaded'
    const [folders, setFolders] = useState<FolderDto[]>([])
    const [folderChoice, setFolderChoice] = useState<string>('')
    const [newCategoryChoice, setNewCategoryChoice] = useState<string>('')
    const [manualCategoryInput, setManualCategoryInput] = useState('')
    // 站点图标加载失败（内网页/坏链接）时回退首字母色块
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
            const next = res.suggest
            setSuggest(next)
            setFolderChoice(prev =>
                prev && next.candidates?.some(c => c.folderId === prev)
                    ? prev
                    : // D142 B：低置信不默认选中（拿不准时不替用户做主）
                      pickDefaultFolderId(next.candidates),
            )
            // D157：服务端未落到现有目录（folderId null）且给出高置信新建建议时，默认选中新建——
            // 主按钮「确定并新建「X」」一键建出准确目录；低置信不替用户做主（新建是写操作，D71 口径）
            setNewCategoryChoice(
                !next.folderId && (next.confidence ?? 0) >= SUGGEST_NEW_CATEGORY_CONFIDENCE
                    ? (next.newCategorySuggestions?.[0] ?? '')
                    : '',
            )
        } catch (err) {
            setSuggest(null)
            setFolderChoice('')
            setNewCategoryChoice('')
            const msg = String(err ?? '')
            if (msg.includes('timeout')) {
                setStatus('分类识别超时，已回退最近结果或可先收藏到收纳盒')
                setTimeout(() => setStatus(''), 3500)
            } else {
                // D62③ 失败可观测：非超时失败不再静默，主按钮退回「确定收藏到收纳盒」
                setStatus('自动分类暂不可用，可先收藏到收纳盒')
                setTimeout(() => setStatus(''), 3500)
            }
        } finally {
            setSuggesting(false)
        }
    }, [])

    useEffect(() => {
        void (async () => {
            const [t, cfg, dv] = await Promise.all([
                browser.tabs.query({ active: true, currentWindow: true }).then(([x]) => x ?? null),
                getConfig(),
                import('../../src/lib/device').then(m => m.getDeviceId()),
            ])
            setTabInfo(t)
            setIconOk(true)
            setDeviceId(dv)
            void browser.storage.local.get(['snapshotDefault']).then(s => setSnapshotOn(s['snapshotDefault'] !== false))
            if (t?.url && /^https?:/.test(t.url)) {
                setPrivacy(
                    await decidePrivacySafe('read_content', t.url)
                        .then(d => (d.allowed ? false : privacyReason(d.reason)))
                        // 判定本身出错也必须走保守侧：视为规则未加载，仅存 URL
                        .catch(() => 'policy_not_loaded' as const),
                )
                // §10① 契约修正：服务端注册的是 /bookmarks/suggest（routes/bookmarks.ts）——
                // 旧路径 /pipeline/suggest 是 404，被下方 catch 静默吞掉，「✓ 收藏到「X」」从未出现
                void refreshSuggest(t.url, t.title ?? '')
            }
            void api<FolderDto[]>('/folders', {})
                .then(setFolders)
                .catch(() => undefined)
            loadInbox()
        })()
    }, [loadInbox, refreshSuggest])

    const send = (type: string, okText: string, dupText: string) => {
        setStatus('处理中…')
        void browser.runtime.sendMessage({ type }, (res: { saved: boolean } | undefined) => {
            const done = res?.saved === true || res?.saved === false
            setStatus(res?.saved ? okText : res?.saved === false ? dupText : '失败：请检查服务端设置')
            setTimeout(() => setStatus(''), 3000)
            if (done) setTimeout(() => window.close(), 180)
        })
    }

    /** 变体 A：收藏到 AI 建议目录（或用户改选的目录）+ 快照开关 + 备注 */
    const saveToFolder = (folderId: string) => {
        if (!folderId) return
        setBusy(true)
        setStatus('收藏中…')
        void browser.runtime.sendMessage(
            { type: 'save-current', folderId, note: note || undefined, snapshot: snapshotOn, userChoice: true },
            (res: { saved?: boolean; folderName?: string; error?: string } | undefined) => {
                setBusy(false)
                const done = Boolean(res && !res.error)
                setStatus(
                    res?.error
                        ? `❌ 收藏失败：${res.error.slice(0, 60)}`
                        : res?.saved
                          ? `✅ 已收藏到 ${res.folderName ?? '目标目录'}${snapshotOn ? ' · 📸 快照已保存' : ''}`
                          : res
                            ? '已收藏过（未重复）'
                            : '❌ 收藏失败：后台无响应（服务端不可达？）',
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
            setFolderChoice(leaf.id)
            setNewCategoryChoice('')
            setManualCategoryInput('')
            saveToFolder(leaf.id)
        } catch (err) {
            setBusy(false)
            flash(`❌ 新建目录失败：${String(err).slice(0, 60)}`)
        }
    }

    /** 手动选目录（收纳盒条目 assign；隐私条目可按域名记忆） */
    const assign = (bookmarkId: string, folderId: string, rememberDomain = false) => {
        void api('/inbox/assign', {
            method: 'POST',
            body: JSON.stringify({ bookmarkId, folderId, deviceId, rememberDomain }),
        })
            .then(() => {
                flash('✅ 已归位')
                loadInbox()
            })
            .catch((err: unknown) => flash(`❌ 归位失败：${String(err).slice(0, 60)}`))
    }

    const retry = (bookmarkId: string) => {
        void api('/inbox/retry', { method: 'POST', body: JSON.stringify({ bookmarkId, deviceId }) })
            .then(() => {
                flash('已重新排队处理')
                setTimeout(loadInbox, 1200)
            })
            .catch((err: unknown) => flash(`❌ 重试失败：${String(err).slice(0, 60)}`))
    }

    const folderOptions = folders.filter(f => f.is_system_inbox !== 1)
    const suggestFolder = suggest?.folderId ?? ''
    const hit = suggest && suggest.source !== 'none' && suggestFolder
    const currentUrl = tabInfo?.url ?? ''
    const savable = /^https?:/.test(currentUrl)
    const candidates = suggest?.candidates?.filter(c => folderOptions.some(f => f.id === c.folderId)).slice(0, 3) ?? []
    const privacyChoices = folderOptions.slice(0, 3)
    const llmNewCategorySuggestions = privacy ? [] : (suggest?.newCategorySuggestions ?? [])
    const llmFreeSuggestion = privacy ? null : (suggest?.llmCategorySuggestion ?? null)
    // 唯一主按钮的目标：用户点选候选 > 高置信首选 > 收纳盒兜底
    // D142 B：自动落点必须过置信门槛——低置信候选（含被 cap 的兜底目录）不默认选中，
    // 主按钮退回「确定收藏到收纳盒」（异步分类有正文取证，比 popup 元数据猜测更准）
    const confidentTop = isConfidentCandidate(candidates[0]) ? candidates[0]!.folderId : ''
    const confidentHit = hit && isConfidentCandidate(suggest)
    const targetId = folderChoice || confidentTop || (confidentHit ? suggestFolder : '')
    // 拿不准态：有候选但无一过阈且用户未选 → 候选区明示「请你选」，不给任何默认
    const unsure =
        !privacy && candidates.length > 0 && !folderChoice && !newCategoryChoice && !confidentTop && !confidentHit
    const targetName =
        folders.find(f => f.id === folderChoice)?.name ??
        candidates.find(f => f.folderId === targetId)?.name ??
        (hit ? suggest!.folderPath.join(' / ') || suggest!.category : '')

    return (
        // 定高 540px（用户拍板：面板不许乱动）：建议加载前后框体零跳动；
        // 内容贴顶经单一滚动列排布，空余落在底部主按钮之下，超长列内滚动
        <main className="flex h-[540px] w-[320px] flex-col bg-neutral-50/95 pb-3 dark:bg-neutral-950/95">
            {/* 顶栏：品牌标 + 设置（页签制已取消） */}
            <header className="flex shrink-0 items-center px-4 pb-1 pt-3">
                <img src="/brand/mark-color.svg" alt="" aria-hidden draggable={false} className="size-5 shrink-0" />
                <h1 className="sr-only">my-favorites</h1>
                <button
                    className="ml-auto rounded-md px-1.5 py-1 text-xs text-neutral-400 hover:bg-neutral-100 hover:text-neutral-600 dark:hover:bg-neutral-800"
                    title="设置"
                    onClick={() => void browser.tabs.create({ url: 'options.html' })}
                >
                    ⚙
                </button>
            </header>

            {/* 页面信息 */}
            <section className="shrink-0 px-4 pt-1">
                <div className="flex items-start gap-2.5">
                    {tabInfo?.favIconUrl && iconOk ? (
                        /* 站点真实图标（tabs 权限下 Tab.favIconUrl 现成可得） */
                        <img
                            src={tabInfo.favIconUrl}
                            alt=""
                            draggable={false}
                            onError={() => setIconOk(false)}
                            className="size-8 shrink-0 rounded-lg bg-neutral-100 object-contain p-1 dark:bg-neutral-800"
                        />
                    ) : (
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-neutral-100 text-sm font-bold text-neutral-500 dark:bg-neutral-800 dark:text-neutral-300">
                            {(tabInfo?.title?.trim()[0] ?? '?').toUpperCase()}
                        </span>
                    )}
                    <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-semibold">{tabInfo?.title ?? '…'}</div>
                        <div className="truncate font-mono text-xs text-neutral-400">{hostOf(currentUrl)}</div>
                    </div>
                </div>
                {privacy ? (
                    <p className="mt-2 rounded-lg bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">
                        🛡{' '}
                        {privacy === 'policy_not_loaded'
                            ? '隐私规则未同步 · 仅存 URL'
                            : '隐私域名 · 仅存 URL，手动选目录'}
                    </p>
                ) : (
                    !savable && <p className="mt-2 text-xs text-neutral-400">当前页不支持收藏（chrome:// 等系统页）</p>
                )}
            </section>

            {/* 单一内容滚动列：内容贴顶排布，多余高度沉到按钮下方——定高不跳（用户拍板「宁愿下方空着」），
                超长时此列内部滚动，状态行/更多/主按钮组成的底栏始终钉在最下 */}
            <div className="scroll-slim mt-3 flex-1 overflow-y-auto px-4">
                {savable &&
                    !privacy &&
                    (() => {
                        // 分层：主推落点 = 高亮块（默认首选或用户点选），其余候选收成「或换一个」纵向行，
                        // 新建分类收成一排 chips，手动输入沉底——去掉边框盒后靠字重/底色/图标区分主次
                        const hero = newCategoryChoice
                            ? null
                            : (candidates.find(c => c.folderId === (folderChoice || targetId)) ?? null)
                        const rest = hero ? candidates.filter(c => c !== hero) : []
                        const chip = (active: boolean) =>
                            `rounded-lg px-2 py-1 text-xs ${
                                active
                                    ? 'bg-[#007AFF]/10 font-medium text-[#007AFF] dark:bg-[#007AFF]/25 dark:text-[#8ec2ff]'
                                    : 'bg-neutral-100 text-neutral-600 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700'
                            }`
                        return (
                            <section className="mb-2">
                                <div className="mb-1.5 flex items-baseline justify-between gap-2">
                                    <p className="text-xs font-medium text-neutral-400">AI 推荐落点</p>
                                    <p className="text-xs text-neutral-400">{unsure ? '拿不准，请你选' : ''}</p>
                                </div>
                                {suggesting && candidates.length === 0 && <AiThinking />}
                                {!suggesting && candidates.length === 0 && !hero && (
                                    <p className="text-xs text-neutral-400">暂无可用目录候选</p>
                                )}
                                {hero && (
                                    <div className="rounded-xl bg-[#007AFF]/10 px-3 py-2 dark:bg-[#007AFF]/20">
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="truncate text-[15px] font-semibold text-[#007AFF] dark:text-[#8ec2ff]">
                                                ⭐ {hero.name}
                                            </span>
                                            <span className="shrink-0 text-xs text-[#007AFF]/70 dark:text-[#8ec2ff]/70">
                                                {Math.round((hero.confidence ?? 0) * 100)}%
                                            </span>
                                        </div>
                                        <p className="mt-0.5 truncate text-xs text-neutral-500">{hero.reason}</p>
                                    </div>
                                )}
                                {/* 备选/待选目录一律纵向逐行（用户拍板：不做横向排），整行可点、理由进 title */}
                                {(hero ? rest : candidates).length > 0 && (
                                    <div className={hero ? 'mt-1' : ''}>
                                        {hero && <p className="mb-0.5 text-xs text-neutral-400">或换一个</p>}
                                        <div className="space-y-0.5">
                                            {(hero ? rest : candidates).map(c => (
                                                <button
                                                    key={c.folderId}
                                                    type="button"
                                                    className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                                                    title={c.reason}
                                                    onClick={() => {
                                                        setFolderChoice(c.folderId)
                                                        setNewCategoryChoice('')
                                                    }}
                                                >
                                                    <span className="truncate">📁 {c.name}</span>
                                                    <span className="shrink-0 text-xs text-neutral-400">
                                                        {Math.round((c.confidence ?? 0) * 100)}%
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                                {(llmNewCategorySuggestions.length > 0 || llmFreeSuggestion) && (
                                    <div className="mt-2">
                                        <p className="mb-1 text-xs text-neutral-400">✨ 新建分类</p>
                                        {/* D156：已有同义目录时给一条更省的选择——不阻止新建，只提示可直接用 */}
                                        {!privacy && suggest?.similarExisting && (
                                            <button
                                                type="button"
                                                className="mb-1.5 flex w-full items-center gap-1 rounded px-1 py-0.5 text-left text-[11px] text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
                                                onClick={() => {
                                                    setFolderChoice(suggest.similarExisting!.folderId)
                                                    setNewCategoryChoice('')
                                                }}
                                            >
                                                已有相似分类「{suggest.similarExisting.name}」——直接用
                                            </button>
                                        )}
                                        <div className="flex flex-wrap gap-1.5">
                                            {llmNewCategorySuggestions.map(name => (
                                                <button
                                                    key={name}
                                                    type="button"
                                                    className={chip(newCategoryChoice === name)}
                                                    onClick={() => {
                                                        setNewCategoryChoice(name)
                                                        setFolderChoice('')
                                                    }}
                                                >
                                                    ✨ 新建「{name}」
                                                </button>
                                            ))}
                                            {llmFreeSuggestion && (
                                                <button
                                                    type="button"
                                                    className={chip(newCategoryChoice === llmFreeSuggestion.name)}
                                                    title="由页面语义直接推荐（不沿用本地目录）"
                                                    onClick={() => {
                                                        setNewCategoryChoice(llmFreeSuggestion.name)
                                                        setFolderChoice('')
                                                    }}
                                                >
                                                    🧠 新建「{llmFreeSuggestion.name}」
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                )}
                                <details className="mt-2 text-xs text-neutral-400">
                                    <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
                                        ✏️ 手动输入目录名
                                    </summary>
                                    <div className="mt-1.5 flex gap-1.5">
                                        <input
                                            className="min-w-0 flex-1 rounded-xl border px-2 py-1.5 text-[13px] dark:border-neutral-700"
                                            placeholder="新目录名（仅兜底）"
                                            value={manualCategoryInput}
                                            onChange={e => setManualCategoryInput(e.target.value)}
                                        />
                                        <button
                                            type="button"
                                            className="rounded-xl bg-neutral-100 px-2 py-1 text-xs text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                                            onClick={() => {
                                                const v = manualCategoryInput.trim()
                                                if (!v) return
                                                setNewCategoryChoice(v)
                                                setFolderChoice('')
                                            }}
                                        >
                                            使用
                                        </button>
                                    </div>
                                </details>
                            </section>
                        )
                    })()}
                {/* 收纳盒条目：有才显示，随单一内容列一起滚动 */}
                {inboxItems.length > 0 && (
                    <div>
                        <section className="mb-1">
                            <p className="mb-1 text-xs text-neutral-400">
                                📥 收纳盒 · {inboxItems.length} 条 · AI 自动归位，拿不准才问你
                            </p>
                            <ul className="divide-y divide-neutral-100 text-[13px] dark:divide-neutral-800">
                                {inboxItems.map(it => (
                                    <li key={it.id} className="py-2">
                                        <div className="truncate font-medium">{it.title}</div>
                                        <div className="mt-0.5 truncate text-xs text-neutral-400">
                                            {hostOf(it.url_canonical)}
                                        </div>
                                        {it.state === 'pending' && (
                                            <p className="mt-1 text-xs text-neutral-400">
                                                ⏳ AI 自动归位中（丢入即触发，最迟 1 分钟兜底）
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
                                                        className="h-7 rounded-md bg-neutral-100 px-2 text-xs text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                                                        onClick={() => assign(it.id, f.id, it.is_private === 1)}
                                                    >
                                                        📁 {f.name}
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                        {it.state === 'privacy_hold' && (
                                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                                                <span className="text-xs text-red-600">🛡 仅存 URL</span>
                                                {folderOptions.slice(0, 3).map(f => (
                                                    <button
                                                        key={f.id}
                                                        className="h-7 rounded-md bg-neutral-100 px-2 text-xs text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700"
                                                        onClick={() => assign(it.id, f.id, true)}
                                                    >
                                                        📁 {f.name}
                                                    </button>
                                                ))}
                                                {folderOptions.length > 0 && (
                                                    <button
                                                        className="rounded-md bg-neutral-100 px-1.5 py-1 text-xs hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
                                                        title={`按域名记忆：${hostOf(it.url_canonical)} 以后自动进「${folderOptions[0]!.name}」`}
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
                    </div>
                )}
            </div>
            {/* 底部固定：唯一主按钮（弱化为浅靛底深靛字）+ 低频「更多」 */}
            <footer className="shrink-0 px-4 pt-2">
                {status && <p className="mb-1.5 text-center text-xs text-emerald-600">{status}</p>}
                {savable && privacy && privacyChoices.length > 0 && (
                    <div className="mb-2 flex gap-1.5 overflow-x-auto">
                        {privacyChoices.map((candidate, index) => (
                            <button
                                key={candidate.id}
                                type="button"
                                className={`h-7 shrink-0 rounded-xl px-2 text-[13px] ${
                                    folderChoice === candidate.id
                                        ? 'bg-[#007AFF] text-white'
                                        : 'bg-neutral-100 text-neutral-700 hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-200 dark:hover:bg-neutral-700'
                                }`}
                                title={index === 0 ? '最可能分类' : '可选分类'}
                                onClick={() => setFolderChoice(candidate.id)}
                            >
                                📁 {candidate.name}
                            </button>
                        ))}
                    </div>
                )}
                {savable && !privacy && (
                    <details className="mb-2 text-xs text-neutral-500">
                        <summary className="list-none cursor-pointer text-xs text-neutral-400 [&::-webkit-details-marker]:hidden">
                            📸 更多 · 快照{snapshotOn ? '开' : '关'}
                            {note ? ' · 已写备注' : ''}
                        </summary>
                        <label className="flex items-center justify-between">
                            同时保存页面快照（防失效回看）
                            <input
                                type="checkbox"
                                checked={snapshotOn}
                                onChange={e => {
                                    setSnapshotOn(e.target.checked)
                                    void browser.storage.local.set({ snapshotDefault: e.target.checked })
                                }}
                            />
                        </label>
                        <input
                            className="mt-2 w-full rounded-lg border px-2 py-1.5 text-xs dark:border-neutral-700"
                            placeholder="备注——为什么收藏它？"
                            value={note}
                            onChange={e => setNote(e.target.value)}
                        />
                        {savable && (
                            <button
                                className="mt-2 w-full rounded-xl bg-neutral-100 px-3 py-1.5 text-xs hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700"
                                onClick={() => send('save-to-inbox', '已放入收纳盒', '已收藏过')}
                            >
                                不想了，先丢收纳盒
                            </button>
                        )}
                        {/* 管理台入口（低频折叠区）：深度整理/版本/发布都在管理台，深链到概览 */}
                        <a
                            className="mt-2 block cursor-pointer text-center text-[11px] text-neutral-400 hover:text-indigo-600 dark:hover:text-indigo-400"
                            onClick={() => {
                                void getConfig().then(c =>
                                    browser.tabs.create({ url: `${c.serverUrl.replace(/\/$/, '')}/#overview` }),
                                )
                                window.close()
                            }}
                        >
                            打开管理台 ↗
                        </a>
                    </details>
                )}
                <button
                    className="w-full rounded-2xl bg-[#007AFF] px-3 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#0062CC] disabled:opacity-40"
                    disabled={!savable || busy || (privacy !== false && !folderChoice)}
                    title={hit ? `自动分类建议：${targetName}` : 'AI 将读取页面自动分类，拿不准才会问你'}
                    onClick={() =>
                        newCategoryChoice && privacy === false
                            ? void createFolderAndSave(newCategoryChoice)
                            : targetId
                              ? void saveToFolder(targetId)
                              : send('save-to-inbox', '已放入收纳盒，AI 分类中…', '已收藏过')
                    }
                >
                    {busy
                        ? '收藏中…'
                        : !savable
                          ? '确定（此页不支持）'
                          : privacy !== false
                            ? '确定收藏'
                            : newCategoryChoice
                              ? `确定并新建「${newCategoryChoice}」`
                              : targetId
                                ? `确定收藏到「${targetName}」`
                                : '确定收藏到收纳盒'}
                </button>
            </footer>
        </main>
    )
}

// decidePrivacy 由 background/lib 导出（popup 里做本地前置判定）
async function decidePrivacySafe(action: 'read_content', url: string) {
    const { decidePrivacy } = await import('../../src/lib/privacy')
    return decidePrivacy(action, url)
}

createRoot(document.getElementById('root')!).render(<Popup />)
