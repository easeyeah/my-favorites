/**
 * 导航站管理（navsite 模块，单站点心智）：
 * 顶部站点状态条和双栏设置。各栏目共用一份草稿。
 * 全页一个保存按钮：公开范围变了（或站点未发布）走发布，否则走配置更新——不重新发布，
 * 已通过密码进入的访客凭证不失效。无改动时按钮置灰显示「已保存」。
 * 公开页仅元数据 + 摘要，快照内容永不可见（红线④）；不点发布不公开。
 * D170：公开范围默认「全部目录」（只挑不公开的目录），可切「指定目录」；「将公开 N 项」由服务端
 * 按真实发布口径现算（lib/nav-scope-preview.ts：/nav/scope/preview + 防抖）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Copy, ExternalLink, FolderOpen, Globe, Lock, Network, Palette, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { PRIVATE_FOLDER_NAME } from '@mf/shared'
import { Badge } from '@/components/ui/badge'
import { NavSiteForm, type NavSiteSection } from '@/components/nav-site-form'
import { PageHeader, PageScroll, toast } from '@/components/shared'
import { useRoute, useShell } from '@/components/layout'
import {
    ApiError,
    apiCall,
    apiPreviewHtml,
    fetchers,
    apiUrl,
    type FolderTreeNode,
    type NavSite,
    type NavSiteDetail,
} from '@/lib/api'
import {
    DEFAULT_NAV_CONFIG,
    defaultNavConfig,
    defaultNavScope,
    navConfigDiffers,
    normalizeNavConfig,
    sameScope,
    scopeBody,
    scopeKey,
    scopeOf,
    type NavConfigForm,
    type NavScopeForm,
} from '@/lib/nav-config'
import { useNavScopePreview } from '@/lib/nav-scope-preview'

const SECTIONS = [
    { id: 'content', title: '内容', icon: FolderOpen },
    { id: 'appearance', title: '外观', icon: Palette },
    { id: 'access', title: '访问', icon: Lock },
    { id: 'advanced', title: '高级设置', icon: SlidersHorizontal },
    { id: 'projection', title: '站点化投影', icon: Network },
] as const satisfies readonly { id: NavSiteSection; title: string; icon: typeof Globe }[]

/** 「已保存」基线：详情加载与每次保存成功后更新，脏判定逐项比较 */
interface SiteSnapshot {
    slug: string | null
    title: string
    template: string
    scope: NavScopeForm
    config: NavConfigForm
}

interface FormValues {
    title: string
    template: string
    scope: NavScopeForm
    password: string
    config: NavConfigForm
}

const EMPTY_SNAPSHOT: SiteSnapshot = {
    slug: null,
    title: '我的导航站',
    template: 'grid',
    scope: defaultNavScope(),
    config: DEFAULT_NAV_CONFIG,
}

function snapshotOf(d: NavSiteDetail): SiteSnapshot {
    return {
        slug: d.slug,
        title: d.title,
        template: d.template,
        scope: scopeOf(d.scope),
        config: normalizeNavConfig(d.config),
    }
}

/** 表单当前值相对基线是否有改动（范围集合顺序无关） */
function isDirty(v: FormValues, base: SiteSnapshot): boolean {
    return (
        v.title !== base.title ||
        v.template !== base.template ||
        v.password !== '' ||
        !sameScope(v.scope, base.scope) ||
        navConfigDiffers(v.config, base.config)
    )
}

const cloneScope = (s: NavScopeForm): NavScopeForm => ({
    mode: s.mode,
    folderIds: new Set(s.folderIds),
    excludeFolderIds: new Set(s.excludeFolderIds),
})

/** 目录树里这些根的子树闭包（收纳盒 / 私人收藏及其后代） */
function subtreeOfRoots(tree: FolderTreeNode[], isRoot: (f: FolderTreeNode) => boolean): Set<string> {
    const ids = new Set<string>()
    for (const root of tree.filter(isRoot)) {
        const set = new Set<string>([root.id])
        let grew = true
        while (grew) {
            grew = false
            for (const x of tree) {
                if (x.parent_id && set.has(x.parent_id) && !set.has(x.id)) {
                    set.add(x.id)
                    grew = true
                }
            }
        }
        for (const id of set) ids.add(id)
    }
    return ids
}

export function NavSites() {
    const { sub, go } = useRoute()
    const active = SECTIONS.find(section => section.id === sub) ?? SECTIONS[0]

    useEffect(() => {
        window.scrollTo(0, 0)
    }, [active.id])

    const { cfg, refreshBadges } = useShell()
    const [sites, setSites] = useState<NavSite[]>([])
    const [ready, setReady] = useState(false)
    const [detail, setDetail] = useState<NavSiteDetail | null>(null)
    const [tree, setTree] = useState<FolderTreeNode[]>([])
    const [title, setTitle] = useState(EMPTY_SNAPSHOT.title)
    const [template, setTemplate] = useState(EMPTY_SNAPSHOT.template)
    const [password, setPassword] = useState('')
    const [scope, setScope] = useState<NavScopeForm>(() => defaultNavScope())
    const [config, setConfig] = useState<NavConfigForm>(() => defaultNavConfig())
    const [saved, setSaved] = useState<SiteSnapshot>(EMPTY_SNAPSHOT)
    const [busy, setBusy] = useState(false)
    const [confirmDelete, setConfirmDelete] = useState(false)

    const load = useCallback(() => {
        fetchers
            .navSites(cfg)
            .then(setSites)
            .catch(() => setSites([]))
            .finally(() => setReady(true))
        fetchers
            .folderTree(cfg)
            .then(setTree)
            .catch(() => setTree([]))
    }, [cfg])
    useEffect(load, [load])

    /** 工作站点 = 最新一条（navSites 按 created_at 倒序），不论是否发布——撤销发布后原链接可恢复 */
    const site = sites[0] ?? null
    const slug = site?.slug ?? null
    const published = site?.published === 1

    const applySnapshot = useCallback((snap: SiteSnapshot) => {
        setSaved(snap)
        setTitle(snap.title)
        setTemplate(snap.template)
        setScope(cloneScope(snap.scope))
        setConfig(snap.config)
        setPassword('')
    }, [])

    /** 详情到达：基线总是对齐服务端；表单只在 resetForm 时对齐（避免覆盖用户紧接着的新输入，见 save） */
    const applyDetail = useCallback(
        (d: NavSiteDetail, resetForm: boolean) => {
            const snap = snapshotOf(d)
            setDetail(d)
            if (resetForm) applySnapshot(snap)
            else setSaved(snap)
        },
        [applySnapshot],
    )

    // 站点详情 → 表单对齐到已保存状态。slug 变化（首次进入 / 新建）无条件对齐；
    // slug 消失（删除站点）→ 表单清空；保存后的刷新走 applyDetail(d, 表单是否仍等于服务端)。
    const prevSlugRef = useRef<string | null>(null)
    useEffect(() => {
        const changed = prevSlugRef.current !== slug
        prevSlugRef.current = slug
        setDetail(null)
        if (!slug) {
            if (changed) applySnapshot(EMPTY_SNAPSHOT)
            return
        }
        fetchers
            .navSiteDetail(cfg, slug)
            .then(d => applyDetail(d, true))
            .catch(() => {})
    }, [slug, cfg, applyDetail, applySnapshot])

    /** 可选目录 = 收纳盒以外的全部目录（含空目录：以后才会填内容的目录也能提前排除） */
    const candidates = useMemo(() => tree.filter(f => f.is_system_inbox !== 1), [tree])
    /** 全部目录模式下固定不公开的子树：收纳盒 + 「私人收藏」（与服务端读侧同一规则） */
    const lockedIds = useMemo(
        () => subtreeOfRoots(tree, f => f.is_system_inbox === 1 || f.name === PRIVATE_FOLDER_NAME),
        [tree],
    )

    // 「将公开 N 项」：与发布同一口径现算，范围变化后防抖刷新（防抖 / 重取 / 过期丢弃见 hook）
    const preview = useNavScopePreview(scope, cfg)

    // 脏判定与「保存后刷新是否可对齐表单」共用同一比较、读同一份最新表单值
    const formRef = useRef<FormValues>({ title, template, scope, password, config })
    formRef.current = { title, template, scope, password, config }
    const dirty = isDirty(formRef.current, saved)
    const scopeChanged = !site || !sameScope(scope, saved.scope)
    const usePublish = scopeChanged || !published
    // 指定目录模式一个都没选 = 没有范围；全部目录模式由服务端现算说了算（库里没有可公开的书签 / 都被排除）
    const emptyScope =
        scope.mode === 'custom' ? scope.folderIds.size === 0 : typeof preview === 'object' && preview.itemCount === 0
    const noScope = usePublish && emptyScope
    const canSave = ready && (dirty || !published) && !noScope
    const saveLabel = !site ? '发布导航站' : !published ? '发布' : dirty ? '保存' : '已保存'
    const noScopeHint =
        ready && noScope && (dirty || !published)
            ? scope.mode === 'custom'
                ? '至少选择一个目录'
                : '没有可公开的书签'
            : null

    const save = async () => {
        if (busy || !canSave) return
        setBusy(true)
        try {
            if (site && !usePublish) {
                await apiCall(cfg, `/nav/sites/${site.slug}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ title, template, config, ...(password ? { password } : {}) }),
                })
                toast.ok('已保存，公开页即时生效')
            } else {
                const r = await apiCall<{ itemCount: number }>(cfg, '/nav/publish', {
                    method: 'POST',
                    body: JSON.stringify({
                        slug: site?.slug,
                        title,
                        template,
                        password: password || undefined,
                        config,
                        ...scopeBody(scope),
                    }),
                })
                toast.ok(`${published ? '已保存' : '已发布'}：公开 ${r.itemCount} 项`)
            }
            setPassword('')
            load()
            if (slug) {
                fetchers
                    .navSiteDetail(cfg, slug)
                    .then(d => applyDetail(d, !isDirty(formRef.current, snapshotOf(d))))
                    .catch(() => {})
            }
        } catch (e) {
            toast.err(`保存失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setBusy(false)
        }
    }

    const [previewBusy, setPreviewBusy] = useState(false)
    /** D171：发布前预览——当前表单值按公开页同一渲染器出 HTML，blob 新标签打开（不落库、不记点击） */
    const openPreview = useCallback(async () => {
        if (previewBusy) return
        setPreviewBusy(true)
        try {
            const html = await apiPreviewHtml(cfg, '/nav/preview', {
                slug: site?.slug,
                title,
                template,
                config,
                ...scopeBody(scope),
            })
            const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
            window.open(url, '_blank', 'noopener')
            setTimeout(() => URL.revokeObjectURL(url), 60_000)
        } catch (e) {
            toast.err(`预览失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setPreviewBusy(false)
        }
    }, [cfg, site?.slug, title, template, config, scope, previewBusy])

    const unpublish = async (target: string) => {
        try {
            await apiCall(cfg, `/nav/sites/${target}/unpublish`, { method: 'POST' })
            toast.ok('已撤销发布（旧链接立即失效）')
            load()
            refreshBadges()
        } catch (e) {
            toast.err(`撤销失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    // 删除站点（站点行 + 发布范围清除，公开链接立即失效；两步确认）。slug 消失后表单由上面的 effect 清空
    const deleteSite = async (target: string) => {
        try {
            await apiCall(cfg, `/nav/sites/${target}`, { method: 'DELETE' })
            toast.ok('站点已删除（公开链接立即失效）')
            setConfirmDelete(false)
            load()
            refreshBadges()
        } catch (e) {
            toast.err(`删除失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const copyUrl = async (target: string) => {
        await navigator.clipboard.writeText(apiUrl(cfg, `/s/${target}`)).catch(() => {})
        toast.ok('链接已复制')
    }

    return (
        <PageScroll>
            <PageHeader
                title="导航站"
                icon={<Globe className="size-4" />}
                sub="把书签目录生成一个可以发给朋友的导航主页。公开页仅元数据 + 摘要。"
            />

            {ready && site && (
                <div className="bg-muted/40 mb-4 rounded-xl p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-0">
                            <p className="flex items-center gap-2 text-sm font-semibold">
                                <span className="truncate">{site.title}</span>
                                <Badge variant={published ? 'success' : 'secondary'}>
                                    {published ? '已发布' : '未发布'}
                                </Badge>
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-3">
                                <code className="text-muted-foreground font-mono text-xs">
                                    {cfg.serverUrl.replace(/^https?:\/\//, '')}/s/{site.slug}
                                </code>
                                {published ? (
                                    <>
                                        <button
                                            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline"
                                            onClick={() => void copyUrl(site.slug)}
                                        >
                                            <Copy className="size-3" /> 复制
                                        </button>
                                        <a
                                            className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-xs hover:underline"
                                            href={apiUrl(cfg, `/s/${site.slug}`)}
                                            target="_blank"
                                            rel="noreferrer"
                                        >
                                            预览 <ExternalLink size={13} aria-hidden />
                                        </a>
                                        {detail && (
                                            <span className="text-muted-foreground text-xs">
                                                公开 {detail.itemCount} 项
                                                {detail.clicks ? ` · 点击 ${detail.clicks}` : ''}
                                            </span>
                                        )}
                                    </>
                                ) : (
                                    <span className="text-muted-foreground text-xs">
                                        链接已失效，点下方「发布」恢复
                                    </span>
                                )}
                            </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-3">
                            {published && (
                                <button
                                    className="text-destructive inline-flex items-center gap-1 text-xs hover:underline"
                                    onClick={() => void unpublish(site.slug)}
                                >
                                    <RotateCcw className="size-3" /> 撤销发布
                                </button>
                            )}
                            {confirmDelete ? (
                                <>
                                    <button
                                        className="text-destructive inline-flex items-center gap-1 text-xs font-semibold hover:underline"
                                        onClick={() => void deleteSite(site.slug)}
                                    >
                                        确认删除（不可恢复）
                                    </button>
                                    <button
                                        className="text-muted-foreground text-xs hover:underline"
                                        onClick={() => setConfirmDelete(false)}
                                    >
                                        取消
                                    </button>
                                </>
                            ) : (
                                <button
                                    className="text-destructive inline-flex items-center gap-1 text-xs hover:underline"
                                    onClick={() => setConfirmDelete(true)}
                                    title="删除站点与公开范围，公开链接立即失效"
                                >
                                    删除站点
                                </button>
                            )}
                        </div>
                    </div>
                    {/* D143：设为浏览器主页指引（web 无法程序化修改主页设置，只做指引；压成一行） */}
                    {published && (
                        <>
                            <div className="border-border/40 mt-3.5 border-t" />
                            <p className="text-muted-foreground mt-2.5 text-[11px]">
                                设为浏览器主页：复制上方地址，填到浏览器设置的启动页 / 主页。
                            </p>
                        </>
                    )}
                </div>
            )}
            {ready && !site && (
                <p className="text-muted-foreground mb-3 text-xs">
                    还没有发布站点——默认公开全部目录（私密内容除外），点「发布导航站」；只想公开部分目录，在「内容」里把公开范围切到「指定目录」。
                </p>
            )}

            <div className="settings-layout">
                <aside>
                    <nav aria-label="导航站设置分类" className="settings-nav">
                        {SECTIONS.map(({ id, title, icon: Icon }) => (
                            <button
                                key={id}
                                type="button"
                                className="settings-nav-item"
                                aria-current={active.id === id ? 'page' : undefined}
                                onClick={() => go('nav', undefined, id === 'content' ? undefined : id)}
                            >
                                <Icon aria-hidden className="hidden size-4 shrink-0 md:inline-flex" />
                                {title}
                            </button>
                        ))}
                    </nav>
                </aside>
                <section aria-labelledby="nav-settings-title" className="settings-panel min-w-0 text-sm">
                    <h3 id="nav-settings-title" className="settings-page-title">{active.title}</h3>
                    <NavSiteForm
                        section={active.id}
                        candidates={candidates}
                        scope={scope}
                        onScope={setScope}
                        lockedIds={lockedIds}
                        preview={preview}
                        title={title}
                        onTitle={setTitle}
                        hasPassword={detail?.hasPassword ?? false}
                        password={password}
                        onPassword={setPassword}
                        template={template}
                        onTemplate={setTemplate}
                        config={config}
                        onConfig={setConfig}
                        saveLabel={saveLabel}
                        saveDisabled={busy || !canSave}
                        busy={busy}
                        onSave={() => void save()}
                        onPreview={() => void openPreview()}
                        previewBusy={previewBusy}
                        noScopeHint={noScopeHint}
                    />
                </section>
            </div>
        </PageScroll>
    )
}
