/**
 * 书签 / 收纳盒（树形管理器）：左目录树 + 右书签列表 + 右侧详情抽屉。
 * 比浏览器默认书签管理更好用的点：目录计数与失效状态一目了然、
 * 行内新建/重命名目录、书签行直接拖到目录树归位、全文搜索、收纳盒 AI 归位。
 * 隐私条目显示「🛡 仅元数据」徽章（红线②）；删除永不自动执行（红线③）。
 */
import {
    Fragment,
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react'
import {
    Inbox,
    Search,
    CircleCheck,
    Library as LibraryIcon,
    Archive,
    ArchiveRestore,
    BookMarked,
    Check,
    ChevronRight,
    Eye,
    Folder,
    FolderOpen,
    FolderInput,
    FolderPlus,
    Loader2,
    Merge,
    Pencil,
    Plus,
    ShieldCheck,
    Sparkles,
    Trash2,
    X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
    Btn,
    EmptyState,
    NumberedPagination,
    PageScroll,
    SiteIcon,
    StatusBadge,
    fmtDate,
    hostOf,
    libraryAge,
    RowsSkeleton,
    toast,
} from '@/components/shared'
import { CheckupSection, DupSection, HistorySection, HistoryTrigger, OrganizeAllButton } from '@/components/TidyPanel'
import { OrganizeTaskDialog, OrganizeTaskEntry, type OrganizeTaskTarget } from '@/components/OrganizeTaskDialog'
import { OrganizePreview } from '@/components/OrganizePreview'
import { ReclassifyDialog } from '@/components/ReclassifyDialog'
import { useRoute, useShell } from '@/components/layout'
import { subscribeMockTask, subscribeTasks, useServerChanges } from '@/lib/events'
import { useLiveRefresh } from '@/lib/live-refresh'
import { isTaskActive } from '@/lib/organize-task'
import { isMock } from '@/lib/mock'
import { consumeSse } from '@/lib/sse'
import {
    ApiError,
    apiCall,
    fetchers,
    privateHeaders,
    type Bookmark,
    type BookmarkDetail,
    type FolderTreeNode,
    type LinkCheckReport,
    type LinkSummary,
    type InboxPlaced,
    type OrganizeTask,
    apiDownloadBlob,
} from '@/lib/api'
import { cn } from '@/lib/utils'
import { scanReasonLabel, convertFailText } from '@/lib/material-labels'
import { AddBookmarkDialog, MaterialScanDialog } from '@/components/library-dialogs'
import { InlineInput, MobileChip, MoveButton, FolderMoveDialog, FolderMoveIcon } from '@/components/library-controls'
import { BookmarkContextMenu, FolderContextMenu, type MenuAction } from '@/components/library-menus'
import { InboxPlacedHistory } from '@/components/library-inbox-history'
import { LibraryHeader, LibrarySearchToolbar } from '@/components/library-page-controls'
import { LibraryDetailPanel } from '@/components/library-detail-panel'
import { FolderTreeRow, type FolderTreeCtx } from '@/components/library-folder-tree'
import { SynonymPanel } from '@/components/library-synonym-panel'
import { BookmarkRow, type BookmarkRowCtx } from '@/components/library-bookmark-row'
import { LibraryConfirmDialogs, type LibraryDialogsCtx } from '@/components/library-confirm-dialogs'
import { useLibraryMarquee } from '@/lib/use-library-marquee'
import {
    inboxLabel,
    type LibraryStatusFilter,
} from '@/lib/library-view'
import { useBookmarkList, PAGE } from '@/lib/use-bookmark-list'
import { useInboxPlaced, PLACED_PAGE_SIZE } from '@/lib/use-inbox-placed'
import { useDetailPanel } from '@/lib/use-detail-panel'

type StatusFilter = LibraryStatusFilter
/** 右键菜单动作项（书签行/目录树共用形状） */

// 「正常」不设筛选：全部 vs 正常 只差那几条坏链接，而坏链接正是需要看见的（有圆点标记 + 自动化动态播报），
// 藏起来是负价值；要清理走「失效」。normal 保留在类型里（API 兼容），仅不出现筛选入口。
const STATUS_CHIPS: Array<[StatusFilter, string]> = [
    ['all', '全部'],
    ['dead', '失效'],
    ['duplicate', '重复'],
    ['archived', '已归档'],
]

/** G：搜索视图命中上限（服务端 GET /search limit 50）——达到上限时在计数旁如实标注，不冒充全量 */
const SEARCH_RESULT_CAP = 50

export function Library() {
    const { cfg, refreshBadges, modules } = useShell()
    const { go } = useRoute()
    const routeQ = useRoute().params.get('q') ?? ''
    // D175：统一检索定位目录（按 ID 展开祖先并选中，避免同名误跳）
    const folderRoute = useRoute().params
    const routeFolderId = folderRoute.get('folderId') ?? ''
    const consumedRoute = useRef<typeof folderRoute | null>(null)
    // D143：bookmarklet / PWA 分享落在 #bookmarks?add=<url>&title=<t>（与 ?mock/?q 同一 hash query 口径）
    const addParam = useRoute().params.get('add') ?? ''
    const addTitleParam = useRoute().params.get('title') ?? ''
    // D52：编辑草稿保护。D82 后台冲突校验由本页编排。
    const detailPanel = useDetailPanel(cfg, {
        onSaved: () => {
            reloadView()
        },
    })
    const {
        detail,
        setDetail,
        detailId,
        setDetailId,
        detailSnaps,
        detailLoading,
        editing,
        setEditing,
        editForm,
        setEditForm,
        savingEdit,
        editBaseRef,
        editConflict,
        setEditConflict,
        externalDetail,
        setExternalDetail,
        closeDetail,
        openDetail,
        startEdit,
        copyDraft,
        saveEdit,
    } = detailPanel
    const [tree, setTree] = useState<FolderTreeNode[]>([])
    const [selected, setSelected] = useState<string | 'all'>('all')
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
    // 版本历史：激活时右栏列表区切换为历史面板（D110 起整理全部书签走任务弹窗，不再占用右栏）
    const [historyActive, setHistoryActive] = useState(false)
    // D156：疑似重复分类面板（互斥右栏，与版本历史同一机制）；建议条数来自体检端点
    const [synonymActive, setSynonymActive] = useState(false)
    const [synonymCount, setSynonymCount] = useState(0)
    // 合并/体检后刷新安静行计数（面板内动作不经过本组件 state，用 tick 触发重拉）
    const [synonymTick, setSynonymTick] = useState(0)
    useEffect(() => {
        fetchers
            .folderSynonymSuggestions(cfg)
            .then(r => setSynonymCount(r.suggestions.length))
            .catch(() => setSynonymCount(0))
    }, [cfg, historyActive, synonymActive, synonymTick])
    const activateHistory = () => {
        setSynonymActive(false)
        setHistoryActive(v => !v)
    }
    const activateSynonym = () => {
        setHistoryActive(false)
        setSynonymActive(v => !v)
    }
    const [expanded, setExpanded] = useState<Set<string>>(new Set())
    // 展开态写 localStorage 记忆（刷新/重进恢复，见下方默认展开 effect）
    const updateExpanded = (next: Set<string>) => {
        setExpanded(next)
        localStorage.setItem('mf-tree-expanded', JSON.stringify([...next]))
    }
    const [q, setQ] = useState('')
    // q 是输入草稿，只有提交后的 searchTerm 参与取数。
    const [searchTerm, setSearchTerm] = useState('')
    const searching = searchTerm !== ''
    // D108：「失效」页实时摘要（数字与列表同口径）——头部计数 / 分组计数 / 空态文案都取自它
    const [invalidSummary, setInvalidSummary] = useState<LinkSummary | null>(null)
    const [linkCheckActive, setLinkCheckActive] = useState(false)
    const [pendingDelete, setPendingDelete] = useState<Bookmark | null>(null)
    // ---- 多选批量（框选 / 复选框 / 目录多选）----
    const [checked, setChecked] = useState<Set<string>>(new Set())
    const [multiFolders, setMultiFolders] = useState<Set<string>>(new Set())
    const { items, total, page, listError, privateVisible, togglePrivate, loadPage, query, verifySelection } =
        useBookmarkList(cfg, { selected, folders: multiFolders, status: statusFilter, term: searchTerm })
    const [batchMoveOpen, setBatchMoveOpen] = useState(false)
    const [batchDeleteOpen, setBatchDeleteOpen] = useState(false)
    const [batchTarget, setBatchTarget] = useState('')
    const listWrapRef = useRef<HTMLDivElement | null>(null)
    const { suppressRowClick, startMarquee } = useLibraryMarquee(listWrapRef, checked, setChecked)
    const anchorFolder = useRef<string | null>(null)
    const [saved, setSaved] = useState<Bookmark | null>(null)
    const [inspectSaved, setInspectSaved] = useState(false)
    const lastSaved = useRef(saved)
    lastSaved.current = saved
    useEffect(() => {
        setSaved(null)
        setInspectSaved(false)
    }, [privateVisible, cfg.serverUrl, cfg.token])
    const [addOpen, setAddOpen] = useState(false)
    const [addPrefill, setAddPrefill] = useState<{ url?: string; title?: string } | undefined>(undefined)
    // D143 / 任务书 E：?add 落地——`add=1` 打开空表单；否则预填 URL（bookmarklet / PWA）；消费后清 query
    useEffect(() => {
        if (!addParam) return
        const openEmpty = addParam === '1' || addParam === 'true'
        setAddPrefill(
            openEmpty
                ? undefined
                : { url: addParam, ...(addTitleParam ? { title: addTitleParam } : {}) },
        )
        setAddOpen(true)
        const raw = location.hash.replace(/^#/, '')
        const [path, query = ''] = raw.split('?')
        const params = new URLSearchParams(query)
        params.delete('add')
        params.delete('title')
        const next = params.toString()
        history.replaceState(null, '', `#${path}${next ? `?${next}` : ''}`)
    }, [addParam, addTitleParam])
    // D100 显式转资料在途态（跳过判定直接入库，meta.user_forced，可从资料页移出撤销）；
    // D101 反馈三件套：带 id 供行内定位，ref 防同帧连击（最长 45s 显式预算，必须可见且防狂点）
    const [convertingId, setConvertingId] = useState<string | null>(null)
    const convertingRef = useRef<string | null>(null)
    const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; b: Bookmark } | null>(null)
    // ---- D89 目录右键菜单（与书签行右键同款轻量浮层；收纳盒行另有专属菜单）----
    const [folderCtx, setFolderCtx] = useState<{ x: number; y: number; folder: FolderTreeNode } | null>(null)
    const [folderMoveTarget, setFolderMoveTarget] = useState<FolderTreeNode | null>(null)
    const [folderDeleteTarget, setFolderDeleteTarget] = useState<FolderTreeNode | null>(null)
    const [scanTarget, setScanTarget] = useState<FolderTreeNode | null>(null)
    // ---- D92 目录整理任务：持久任务（收起/刷新不中断），可从目录树底部「整理记录」找回 ----
    const [organizeTarget, setOrganizeTarget] = useState<OrganizeTaskTarget>(null)
    // 进行中的任务（含撤销）：入口按钮变为「查看整理进度」，不再并行创建
    const [activeTaskId, setActiveTaskId] = useState<string | null>(null)
    const organizeSettledAt = useRef(0)
    const [undoingConvert, setUndoingConvert] = useState(false)
    const undoConvertBusy = useRef(false)

    // ---- D82 实时更新：视图竞态防护 + 编辑冲突 + 滚动锚点 ----
    // epoch：视图/账号/服务端身份变化即递增并作废旧请求——旧响应无权写入新视图
    const epochRef = useRef(0)
    const abortRef = useRef<AbortController | null>(null)
    // 刷新批次读最新状态镜像（避免闭包过期与依赖抖动）
    const live = useRef({
        tree,
        selected,
        multiFolders,
        statusFilter,
        searching,
        historyActive,
        detailId,
        editing,
    })
    live.current = {
        tree,
        selected,
        multiFolders,
        statusFilter,
        searching,
        historyActive,
        detailId,
        editing,
    }
    // 详情内「移动到…」/ 树行「目录搬家」弹窗的开合计数（子组件局部态，上报供阻塞判定）
    const [moveDialogs, setMoveDialogs] = useState(0)
    // 后台刷新滚动锚点：可见首行 ID + 视口偏移；锚点被删时恢复邻近仍存在的行
    const pendingAnchorRef = useRef<{ id: string; top: number; ids: string[] } | null>(null)

    useEffect(() => {
        if (!ctxMenu) return
        const close = () => setCtxMenu(null)
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setCtxMenu(null)
        }
        window.addEventListener('mousedown', close)
        window.addEventListener('resize', close)
        window.addEventListener('keydown', onKey)
        return () => {
            window.removeEventListener('mousedown', close)
            window.removeEventListener('resize', close)
            window.removeEventListener('keydown', onKey)
        }
    }, [ctxMenu])

    // 目录右键菜单同款关闭行为（开合计入 D82 blocked，后台刷新不替换树）
    useEffect(() => {
        if (!folderCtx) return
        const close = () => setFolderCtx(null)
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setFolderCtx(null)
        }
        window.addEventListener('mousedown', close)
        window.addEventListener('resize', close)
        window.addEventListener('keydown', onKey)
        return () => {
            window.removeEventListener('mousedown', close)
            window.removeEventListener('resize', close)
            window.removeEventListener('keydown', onKey)
        }
    }, [folderCtx])

    // 树的行内编辑状态
    const [creating, setCreating] = useState<{ parentId: string | null } | null>(null)
    const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null)
    const [dragId, setDragId] = useState<string | null>(null)
    const [dropId, setDropId] = useState<string | null>(null)
    const [processing, setProcessing] = useState(false)

    // ⌘K 落地：#bookmarks?q=xxx 预填关键词并直接搜索（结果留在列表里可批量管理）
    useEffect(() => {
        if (!routeQ) return
        setQ(routeQ)
        void doSearch(routeQ)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeQ])

    const inboxNode = tree.find(f => f.is_system_inbox === 1)

    const treeGen = useRef(0)
    const loadTree = useCallback(() => {
        const gen = ++treeGen.current
        fetchers.folderTree(cfg).then(next => {
            if (gen === treeGen.current) setTree(next)
        }).catch(() => {
            if (gen === treeGen.current) toast.err('目录加载失败，请刷新重试')
        })
    }, [cfg])
    useLayoutEffect(() => {
        // 隐藏私密后不能在新树返回前继续展示含私密计数的旧树。
        setTree([])
        loadTree()
        return () => { treeGen.current++ }
    }, [loadTree, privateVisible])

    // 失效/疑似检测结果（列表行直接显示失败原因）
    const [linkReport, setLinkReport] = useState<LinkCheckReport | null>(null)
    const reloadFindings = useCallback(() => {
        fetchers
            .linkReport(cfg)
            .then(setLinkReport)
            .catch(() => setLinkReport(null))
    }, [cfg])
    useEffect(reloadFindings, [reloadFindings])

    /** 查看快照：拉净化视图 → blob 新标签打开（走统一下载层：鉴权头 / 失败原因 / ?mock 演示分支） */
    const openSnapshot = async (snapshotId: string) => {
        try {
            const blob = await apiDownloadBlob(cfg, `/snapshots/${snapshotId}/view`)
            const html = await blob.text()
            const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }))
            window.open(url, '_blank')
            setTimeout(() => URL.revokeObjectURL(url), 60_000)
        } catch (e) {
            toast.err(`快照打开失败：${e instanceof Error ? e.message : String(e)}`)
        }
    }

    const failById = useMemo(() => {
        const m = new Map<string, { verdict: string; detail: string }>()
        for (const r of linkReport?.findings.results ?? []) m.set(r.id, { verdict: r.verdict, detail: r.detail })
        return m
    }, [linkReport])

    const archiveBookmark = async (b: Bookmark) => {
        try {
            await apiCall(cfg, `/bookmarks/${b.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'archived' }) })
            toast.ok(`已归档「${b.title}」（软归档可恢复）`)
            reloadView()
        } catch (e) {
            toast.err(`归档失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    // 展开态：有记忆按记忆恢复；无记忆时 ≤30 个目录全展开，更多只展开第一级
    // （防真实浏览器导入的大目录树铺满整棵树——布局上树已独立滚动，这里解决"找"的成本）
    useEffect(() => {
        if (tree.length === 0) return
        const saved = localStorage.getItem('mf-tree-expanded')
        if (saved) {
            try {
                setExpanded(new Set(JSON.parse(saved) as string[]))
            } catch {
                localStorage.removeItem('mf-tree-expanded')
            }
            return
        }
        const withKids = tree.filter(f => tree.some(x => x.parent_id === f.id))
        const ids = (tree.length > 30 ? withKids.filter(f => f.parent_id === null) : withKids).map(f => f.id)
        setExpanded(new Set(ids))
        localStorage.setItem('mf-tree-expanded', JSON.stringify(ids))
    }, [tree])

    // 查询决定数据范围，面板决定是否可操作。页码不参与，允许在同一查询内跨页勾选。
    const scope = useMemo(() => ({ query, historyActive, synonymActive }), [query, historyActive, synonymActive])
    const activeScope = useRef(scope)
    const eligible = useRef(new Map<string, number>())
    useLayoutEffect(() => {
        activeScope.current = scope
        epochRef.current++
        abortRef.current?.abort()
        abortRef.current = new AbortController()
        pendingAnchorRef.current = null
        eligible.current.clear()
        setChecked(new Set())
        setBatchMoveOpen(false)
        setBatchDeleteOpen(false)
        setInvalidSummary(null)
        return () => abortRef.current?.abort()
    }, [scope])

    // 仅登记此范围实际展示过的 ID。刷新替换当前页时淘汰旧行，保留其余已选页。
    useLayoutEffect(() => {
        if (!items || historyActive || synonymActive) return
        const ids = eligible.current
        for (const [id, source] of ids) {
            if (source === page || source > Math.ceil(total / PAGE) || !checked.has(id)) ids.delete(id)
        }
        for (const row of items) {
            if (privateVisible || !row.is_private) ids.set(row.id, page)
        }
        if ([...checked].some(id => !ids.has(id))) setChecked(new Set([...checked].filter(id => ids.has(id))))
    }, [items, page, total, scope, checked])

    const reloadView = () => {
        epochRef.current++
        void loadPage()
        loadTree()
    }
    const selectFolder = (id: string | 'all') => {
        setSelected(id)
        setMultiFolders(new Set())
        setSearchTerm('')
        setQ('')
        setHistoryActive(false)
        setSynonymActive(false)
        // 收纳盒视图没有失效/重复/已归档语义，进入时清掉残留状态筛选，防右上按钮被收起后无处取消
        if (inboxNode && id === inboxNode.id) setStatusFilter('all')
    }

    /** 提交搜索（W 复审）：只写已提交词——真正取数由视图加载 effect 统一执行（含私密开关重跑同一入口） */
    const doSearch = (kw?: string) => {
        const v = (kw ?? q).trim()
        if (!v) {
            selectFolder('all')
            return
        }
        // 全局搜索不继承目录并集或筛选。重复提交同一词也可重试。
        if (v === searchTerm) void loadPage(1)
        setSearchTerm(v)
        setStatusFilter('all')
        setSelected('all')
        if (multiFolders.size) setMultiFolders(new Set())
        setHistoryActive(false)
        setSynonymActive(false)
    }

    const folderMap = useMemo(() => new Map(tree.map(f => [f.id, f])), [tree])
    const folderPath = (id: string): string => {
        const parts: string[] = []
        let cur = folderMap.get(id)
        while (cur) {
            parts.unshift(cur.name)
            cur = cur.parent_id ? folderMap.get(cur.parent_id) : undefined
        }
        return parts.join(' / ') || '未整理'
    }
    const folderName = (id: string) => folderMap.get(id)?.name ?? '未整理'
    // 收纳盒节点单独置顶渲染，树里不再重复出现。
    // G（信息一致性）：悬空父（parent_id 指向已删除的目录）视同根级——与服务端 ensurePath /
    // findFolderUnder「悬空父 = 根级」同口径；此前这些目录连及其子树书签从树和「全部书签」求和中双双消失。
    const childrenOf = (parentId: string | null) =>
        parentId === null
            ? tree.filter(f => f.is_system_inbox !== 1 && (f.parent_id === null || !folderMap.has(f.parent_id)))
            : tree.filter(f => f.parent_id === parentId && f.is_system_inbox !== 1)

    // ---- 目录树多选（Ctrl/Cmd 切换、Shift 区间）----
    const flatFolderIds = useMemo(() => tree.filter(f => f.is_system_inbox !== 1).map(f => f.id), [tree])
    const applyMulti = (cur: Set<string>) => {
        if (cur.size <= 1) {
            setMultiFolders(new Set())
            selectFolder(cur.size === 1 ? [...cur][0]! : 'all')
        } else {
            setSelected([...cur][0]!) // selected 保持为第一个目录（兼容单选语义），查询按目录顺序分页
            setMultiFolders(cur)
        }
    }
    const toggleFolderMulti = (id: string, range: boolean) => {
        setSearchTerm('')
        setHistoryActive(false)
        setSynonymActive(false)
        if (range && anchorFolder.current && flatFolderIds.includes(anchorFolder.current)) {
            const cur =
                multiFolders.size > 0
                    ? new Set(multiFolders)
                    : selected !== 'all'
                      ? new Set([selected])
                      : new Set<string>()
            const from = flatFolderIds.indexOf(anchorFolder.current)
            const to = flatFolderIds.indexOf(id)
            if (from >= 0 && to >= 0) {
                for (let k = Math.min(from, to); k <= Math.max(from, to); k++) cur.add(flatFolderIds[k]!)
                applyMulti(cur)
                return
            }
        }
        anchorFolder.current = id
        const cur =
            multiFolders.size > 0 ? new Set(multiFolders) : selected !== 'all' ? new Set([selected]) : new Set<string>()
        if (cur.has(id)) cur.delete(id)
        else cur.add(id)
        applyMulti(cur)
    }

    // ---- 书签多选：复选框 / 全选本页 / 批量操作（移动 / 归档 / 删除）----
    const toggleChecked = (id: string) => {
        setChecked(prev => {
            const n = new Set(prev)
            if (n.has(id)) n.delete(id)
            else n.add(id)
            return n
        })
    }
    const allPageChecked = items !== null && items.length > 0 && items.every(b => checked.has(b.id))
    const toggleAllPage = () => {
        setChecked(prev => {
            if (items && items.length > 0 && items.every(b => prev.has(b.id))) {
                const n = new Set(prev)
                for (const b of items) n.delete(b.id)
                return n
            }
            return new Set([...prev, ...(items ?? []).map(b => b.id)])
        })
    }
    // 批量写入只接收复核通过的整批 ID。复核期间切换视图、选择变化或读取失败都不得写入。
    const currentSelection = useRef(checked)
    useLayoutEffect(() => { currentSelection.current = checked }, [checked])
    const effectiveCheckedIds = async (): Promise<string[]> => {
        const signal = abortRef.current?.signal
        const pages = new Map<string, number>()
        for (const id of checked) {
            const source = eligible.current.get(id)
            if (source !== undefined) pages.set(id, source)
        }
        if (!signal || !items || listError || activeScope.current !== scope || !checked.size) return []
        try {
            const valid = pages.size === checked.size && await verifySelection(pages, signal)
            if (signal.aborted || currentSelection.current !== checked) return []
            if (valid) return [...pages.keys()]
            setChecked(new Set())
            toast.info('列表已变化，未执行批量操作，请重新选择')
            reloadView()
        } catch (error) {
            if (!signal.aborted) toast.err('无法核对选中的书签，请重试：' + String(error))
        }
        return []
    }
    // 写入前复核是异步的，避免连续点击产生重复写入。
    const batchBusy = useRef(false)
    const runBatch = async (write: (ids: string[]) => Promise<void>) => {
        if (batchBusy.current) return
        batchBusy.current = true
        try {
            const ids = await effectiveCheckedIds()
            if (ids.length) await write(ids)
        } finally {
            batchBusy.current = false
        }
    }
    const batchPatch = (body: Record<string, unknown>, okLabel: (n: number) => string) => runBatch(async ids => {
        // D127：移动走一次事务 + 一条版本（可整批撤销），不再逐条 PATCH。
        if (Object.keys(body).length === 1 && typeof body.folderId === 'string') {
            try {
                const r = await apiCall<{ moved: number; versionId: string | null }>(cfg, '/bookmarks/batch-move', {
                    method: 'POST',
                    body: JSON.stringify({ ids, folderId: body.folderId }),
                })
                if (currentSelection.current === checked) setChecked(new Set())
                reloadView()
                toast.ok(r.versionId ? `${okLabel(r.moved)}（已记入版本历史，可整批撤销）` : `没有需要移动的书签`)
            } catch (e) {
                toast.err(`移动失败：${e instanceof ApiError ? e.message : String(e)}`)
            }
            return
        }
        let ok = 0
        for (const id of ids) {
            try {
                await apiCall(cfg, `/bookmarks/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
                ok++
            } catch {
                /* 单条失败不中断批量，最后统一汇报 */
            }
        }
        if (currentSelection.current === checked) setChecked(new Set())
        reloadView()
        if (ok === ids.length) toast.ok(okLabel(ok))
        else toast.err(okLabel(ok) + '，另有 ' + (ids.length - ok) + ' 条失败，请刷新后重试')
    })
    /** D108 追加：清空全部已归档书签（用户显式发起 + 强二次确认；红线③不冲突——自动/AI 永不调用） */
    const [purgeArchivedOpen, setPurgeArchivedOpen] = useState(false)
    const [purgingArchived, setPurgingArchived] = useState(false)
    const purgeArchived = async () => {
        setPurgingArchived(true)
        try {
            // 服务端要求显式 confirm（D108：一次被当作「验证」的裸调用清空过 63 条归档）
            const r = await apiCall<{ deleted: number; freedSnapshots: number }>(cfg, '/bookmarks/purge-archived', {
                method: 'POST',
                body: JSON.stringify({ confirm: true }),
            })
            toast.ok(
                `已彻底删除 ${r.deleted} 条归档书签${r.freedSnapshots > 0 ? `（含 ${r.freedSnapshots} 份快照）` : ''}`,
            )
            reloadView()
            refreshBadges()
        } catch (e) {
            toast.err(`清空失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setPurgingArchived(false)
            setPurgeArchivedOpen(false)
        }
    }

    const batchDelete = () => runBatch(async ids => {
        let ok = 0
        for (const id of ids) {
            try {
                await apiCall(cfg, `/bookmarks/${id}`, { method: 'DELETE' })
                ok++
            } catch {
                /* 同上 */
            }
        }
        if (currentSelection.current === checked) setChecked(new Set())
        reloadView()
        refreshBadges()
        if (ok === ids.length) toast.ok(`已删除 ${ok} 条书签`)
        else toast.err(`已删除 ${ok} 条，另有 ${ids.length - ok} 条失败，请刷新后重试`)
    }).finally(() => setBatchDeleteOpen(false))

    /** 右键菜单动作（全部复用现有单点动作，不新增状态机） */
    const ctxActions = (b: Bookmark) => [
        {
            label: '编辑',
            icon: <Pencil className="size-3.5" />,
            run: () => {
                if (detailId !== b.id) void openDetail(b)
                startEdit(b)
            },
        },
        {
            label: '移动到…',
            icon: <FolderInput className="size-3.5" />,
            run: () => {
                setChecked(new Set([b.id]))
                setBatchTarget('')
                setBatchMoveOpen(true)
            },
        },
        ...(modules.ai && b.status !== 'archived'
            ? [
                  {
                      label: 'AI 重新归类',
                      icon: <Sparkles className="size-3.5" />,
                      run: () => startSelectionOrganize([b.id]),
                  },
              ]
            : []),
        {
            label: b.pinned === 1 ? '取消置顶' : '置顶',
            icon: <Sparkles className="size-3.5" />,
            run: () => void patch(b.id, { pinned: b.pinned !== 1 }, b.pinned === 1 ? '已取消置顶' : '已置顶'),
        },
        b.status === 'archived'
            ? {
                  label: '取消归档',
                  icon: <ArchiveRestore className="size-3.5" />,
                  run: () => void patch(b.id, { status: 'normal' }, '已取消归档'),
              }
            : {
                  label: '归档',
                  icon: <Archive className="size-3.5" />,
                  run: () => void patch(b.id, { status: 'archived' }, '已归档（可恢复）'),
              },
        convertingId === b.id
            ? {
                  label: '转资料中…',
                  icon: <Loader2 className="size-3.5 animate-spin" />,
                  run: () => undefined,
              }
            : {
                  label: '转资料',
                  icon: <BookMarked className="size-3.5" />,
                  run: () => void convertMaterial(b),
              },
        {
            label: '复制链接',
            icon: <Check className="size-3.5" />,
            run: () => {
                void navigator.clipboard?.writeText(b.url_canonical)
                toast.ok('已复制 URL')
            },
        },
    ]

    const patch = async (id: string, body: Record<string, unknown>, okText: string) => {
        try {
            await apiCall(cfg, `/bookmarks/${id}`, { method: 'PATCH', body: JSON.stringify(body) })
            toast.ok(okText)
            closeDetail()
            reloadView()
            refreshBadges()
        } catch (e) {
            toast.err(`操作失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const remove = async (b: Bookmark) => {
        try {
            await apiCall(cfg, `/bookmarks/${b.id}`, { method: 'DELETE' })
            setPendingDelete(null)
            closeDetail()
            toast.ok(`已删除「${b.title}」`)
            reloadView()
            refreshBadges()
        } catch (e) {
            toast.err(`删除失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    /** D100 显式即入库：跳过内容判定直接转资料；失败原因如实提示，绝不凭空造资料 */
    const convertMaterial = async (b: Bookmark) => {
        if (convertingRef.current) return // 在途防重：转资料最长 45s（显式放宽预算），狂点只会重复排队
        convertingRef.current = b.id
        setConvertingId(b.id)
        toast.info('正在转资料，正在读取页面正文…大页面可能需要几秒')
        try {
            const r = await apiCall<{ status: 'created' | 'already'; type: string; bookmark: 'removed' | 'kept' }>(
                cfg,
                '/materials/convert',
                {
                    method: 'POST',
                    body: JSON.stringify({ bookmarkId: b.id }),
                },
            )
            if (r.status === 'already') {
                toast.ok(
                    r.bookmark === 'removed'
                        ? '这条已在资料库中（原书签已移出）'
                        : '这条已在资料库中（书签仍在原目录）',
                )
            } else {
                toast.ok(
                    r.bookmark === 'removed'
                        ? '已转入资料库——原书签已按设置移出，可在资料页「恢复书签」找回'
                        : `已转入资料库（${r.type === 'article' ? '文章' : r.type === 'video' ? '视频' : '图片'}），书签保留在原目录`,
                )
            }
            reloadView()
        } catch (e) {
            const reason = e instanceof ApiError ? e.message : String(e)
            toast.err(`转资料失败：${convertFailText(reason)}`)
        } finally {
            convertingRef.current = null
            setConvertingId(null)
        }
    }

    /** 收纳盒：一键 AI 整理（只移动，不删除——红线③） */
    // ---------- 目录树操作 ----------
    const createFolder = async (name: string, parentId: string | null) => {
        if (!name.trim()) return
        try {
            await apiCall(cfg, '/folders', {
                method: 'POST',
                body: JSON.stringify({ name: name.trim(), parentId: parentId ?? undefined }),
            })
            toast.ok(`已创建目录「${name.trim()}」`)
            setCreating(null)
            loadTree()
            if (parentId) updateExpanded(new Set([...expanded, parentId]))
        } catch (e) {
            toast.err(`创建失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const renameFolder = async (id: string, name: string) => {
        if (!name.trim()) {
            setRenaming(null)
            return
        }
        try {
            const r = await apiCall<FolderTreeNode & { error?: string }>(cfg, `/folders/${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ name: name.trim() }),
            })
            if (r?.error) {
                toast.err('该目录不可改名')
            } else {
                toast.ok('已重命名')
                loadTree()
            }
        } catch (e) {
            toast.err(`重命名失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setRenaming(null)
        }
    }

    const deleteFolder = async (folder: FolderTreeNode) => {
        try {
            const r = await apiCall<{ ok?: boolean; error?: string }>(cfg, `/folders/${folder.id}`, {
                method: 'DELETE',
            })
            if (r?.error) {
                toast.err('删除失败：系统目录不可删除')
                return
            }
            setFolderDeleteTarget(null)
            toast.ok(
                folder.totalCount > 0
                    ? `已删除「${folder.name}」及其 ${folder.totalCount} 条书签`
                    : `已删除目录「${folder.name}」`,
            )
            // 当前视图在被删子树内（含多选）→ 回全部；否则原位刷新
            const removed = (id: string) => {
                let cur = folderMap.get(id)
                while (cur) {
                    if (cur.id === folder.id) return true
                    cur = cur.parent_id ? folderMap.get(cur.parent_id) : undefined
                }
                return false
            }
            const inside = (selected !== 'all' && removed(selected)) || [...multiFolders].some(id => removed(id))
            if (inside) {
                setMultiFolders(new Set())
                setSelected('all')
                loadTree()
            } else {
                reloadView()
            }
            refreshBadges()
        } catch (e) {
            toast.err(`删除失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    const moveBookmark = async (id: string, folderId: string) => {
        try {
            await apiCall(cfg, `/bookmarks/${id}`, { method: 'PATCH', body: JSON.stringify({ folderId }) })
            toast.ok(`已移动到「${folderName(folderId)}」`)
            loadTree()
            void loadPage()
            refreshBadges()
        } catch (e) {
            toast.err(`移动失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    // D81 §3-A：目录搬家（reparent）——PATCH parentId，服务端校验父存在+禁止成环，
    // 变更经同步引擎收敛到浏览器（folder.move 事件 → 节点搬运）
    const moveFolderTo = async (id: string, parentId: string | null) => {
        try {
            // 真机非法搬家（父不存在/成环/系统目录）服务端回 400 抛 ApiError；mock 以 200+{error} 表达，两路都要拦
            const r = await apiCall<{ error?: string; hint?: string }>(cfg, `/folders/${id}`, {
                method: 'PATCH',
                body: JSON.stringify({ parentId }),
            })
            if (r?.error) {
                toast.err(`目录移动失败：${r.hint ?? r.error}`)
                return
            }
            toast.ok(parentId ? `目录已移到「${folderName(parentId)}」下` : '目录已移到根级')
            loadTree()
            refreshBadges()
        } catch (e) {
            toast.err(`目录移动失败：${e instanceof ApiError ? e.message : String(e)}`)
        }
    }

    /**
     * D92 目录整理：一次整理 = 一个持久任务（来源=目录及全部子目录；去向=库内任意目录或资料分类，D94）。
     * 点击即创建并打开任务详情，不设确认流；关闭对话框任务继续，停止/撤销在详情里。
     * requestId 由本次点击生成——创建请求失败重试时复用同一个，服务端按它幂等。
     */
    const startOrganize = (folderId: string, name: string) => {
        setOrganizeTarget({
            mode: 'start',
            scope: 'folder',
            folderId,
            folderName: name,
            requestId: crypto.randomUUID(),
        })
    }
    /** D110 整理全部书签：与目录整理同一任务流程，范围换成全库（收纳盒与「私人收藏」除外） */
    const startLibraryOrganize = () => {
        setOrganizeTarget({ mode: 'start', scope: 'library', requestId: crypto.randomUUID() })
    }

    // ---------- 整理预览（《整理预览与准确率评估》v3）：只出方案、不改动书签；应用走既有提交阶段 ----------
    const startPreviewOrganize = (folderId: string, name: string) => {
        setOrganizeTarget({
            mode: 'start',
            scope: 'folder',
            folderId,
            folderName: name,
            requestId: crypto.randomUUID(),
            preview: true,
        })
    }
    const startPreviewLibrary = () => {
        setOrganizeTarget({ mode: 'start', scope: 'library', requestId: crypto.randomUUID(), preview: true })
    }
    /** D230：对点名的书签重新归类；先出建议，确认后才改库 */
    const startSelectionOrganize = (bookmarkIds: string[]) => {
        if (!modules.ai) {
            toast.info('请先在能力页启用 AI，才能重新归类书签')
            return
        }
        if (activeTaskId) {
            openTaskSurface(activeTaskId)
            return
        }
        const ids = [...new Set(bookmarkIds.filter(Boolean))]
        if (ids.length === 0) {
            toast.info('请先选择要重新归类的书签')
            return
        }
        void fetchers
            .organizeTaskCreate(cfg, { scope: 'selection', bookmarkIds: ids }, crypto.randomUUID(), { preview: true })
            .then(r => openTaskSurface(r.task.id, r.task))
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
    }
    const restartOrganize = (task: { scope: string; id: string; folder_id: string; folder_name: string }) => {
        if (task.scope === 'library') {
            startLibraryOrganize()
            return
        }
        if (task.scope === 'selection') {
            void fetchers
                .organizeTaskItems(cfg, task.id, { limit: 10_000 })
                .then(page => {
                    const ids = page.items.map(item => item.bookmark_id)
                    if (ids.length === 0) {
                        toast.err('这次重新归类的明细已过期，请重新选择书签')
                        return
                    }
                    startSelectionOrganize(ids)
                })
                .catch(() => toast.err('无法读取上次选择的书签，请重新选择'))
            return
        }
        startOrganize(task.folder_id, task.folder_name)
    }
    /** D125：预览里调整顶层大类数量 → 用新数量重新预览（主题走缓存，只重跑合并+大类+映射） */
    const repreviewLibrary = (categoryCount: number) => {
        setOrganizeTarget({
            mode: 'start',
            scope: 'library',
            requestId: crypto.randomUUID(),
            preview: true,
            categoryCount,
        })
    }
    /** 直接整理的误触确认（§3.2）：同范围已有待评估预览时，第一次点击先要求确认 */
    const startLibraryOrganizeConfirmed = () => {
        if (reviewLibrary && confirmDirect !== 'library') {
            setConfirmDirect('library')
            window.setTimeout(() => setConfirmDirect(null), 4000)
            return
        }
        setConfirmDirect(null)
        startLibraryOrganize()
    }
    /** 地址即状态：进行中的预览任务 id 写在地址里，刷新回到同一份预览（§3.8） */
    const previewTaskId = useRoute().params.get('preview') ?? ''
    const reclassifyTaskId = useRoute().params.get('reclassify') ?? ''
    /** 待评估预览（树底状态行 / 入口合并指向 / 直接整理误触确认的数据源）；不同范围可并存，树底只露最近一份 */
    const [organizeReviews, setOrganizeReviews] = useState<OrganizeTask[]>([])
    const [confirmDirect, setConfirmDirect] = useState<'folder' | 'library' | null>(null)
    const loadOrganizeReviews = useCallback(() => {
        fetchers
            .organizeTasks(cfg, 0)
            .then(r => setOrganizeReviews(r.tasks.filter(t => t.status === 'review')))
            .catch(() => undefined)
    }, [cfg])
    useEffect(() => {
        loadOrganizeReviews()
        const unsub = isMock() ? subscribeMockTask(loadOrganizeReviews) : subscribeTasks(loadOrganizeReviews)
        return unsub
    }, [loadOrganizeReviews])
    const reviewFolder = (folderId: string): OrganizeTask | null =>
        organizeReviews.find(t => t.scope === 'folder' && t.folder_id === folderId) ?? null
    const reviewLibrary = organizeReviews.find(t => t.scope === 'library') ?? null
    const latestReview = organizeReviews[0] ?? null
    const openTaskSurface = (taskId: string, known?: OrganizeTask) => {
        const route = (task: OrganizeTask) => {
            if (task.scope === 'selection') {
                go('bookmarks', { reclassify: task.id })
                return
            }
            if (task.status === 'review') {
                go('bookmarks', { preview: task.id })
                return
            }
            setOrganizeTarget({ mode: 'task', taskId: task.id })
        }
        if (known) {
            route(known)
            return
        }
        const review = organizeReviews.find(t => t.id === taskId)
        if (review) {
            route(review)
            return
        }
        void fetchers
            .organizeTask(cfg, taskId)
            .then(r => route(r.task))
            .catch(e => toast.err(e instanceof Error ? e.message : String(e)))
    }
    const openPreview = (taskId: string) => openTaskSurface(taskId)
    const exitPreview = () => go('bookmarks')
    const closeReclassify = () => go('bookmarks')
    const [previewGate, setPreviewGate] = useState<'idle' | 'checking' | 'ok'>('idle')
    useEffect(() => {
        if (!previewTaskId) {
            setPreviewGate('idle')
            return
        }
        const controller = new AbortController()
        setPreviewGate('checking')
        fetchers
            .organizeTask(cfg, previewTaskId, controller.signal)
            .then(r => {
                if (controller.signal.aborted) return
                if (r.task.scope === 'selection') {
                    go('bookmarks', { reclassify: previewTaskId })
                    return
                }
                setPreviewGate('ok')
            })
            .catch(() => {
                if (!controller.signal.aborted) setPreviewGate('ok')
            })
        return () => controller.abort()
    }, [cfg, previewTaskId, go])
    const activeOrganize = activeTaskId !== null || organizeTarget?.mode === 'start'
    const clearActiveTask = useCallback(() => setActiveTaskId(null), [])

    /** 任务落定（完成/停止/失败/撤销完成）后刷新目录树、当前列表与角标 */
    const onOrganizeChanged = useCallback(() => {
        // 对话框与树底入口各自观察到同一次落定：短时间内只刷一遍
        const now = Date.now()
        if (now - organizeSettledAt.current < 800) return
        organizeSettledAt.current = now
        reloadView()
        refreshBadges()
        loadOrganizeReviews()
    }, [reloadView, refreshBadges, loadOrganizeReviews])

    // 页面加载/刷新时找回仍在进行的任务（任务真相在服务端，刷新不打断）
    useEffect(() => {
        const controller = new AbortController()
        fetchers
            .organizeTasks(cfg, 0, controller.signal)
            .then(r => {
                if (!controller.signal.aborted) setActiveTaskId(r.active?.id ?? null)
            })
            .catch(() => undefined)
        return () => controller.abort()
    }, [cfg])

    /** 打开某个目录并展开其祖先（任务结果里的「打开」直达目标） */
    const revealFolder = (id: string) => {
        const ancestors: string[] = []
        let cur = folderMap.get(id)
        while (cur?.parent_id) {
            ancestors.push(cur.parent_id)
            cur = folderMap.get(cur.parent_id)
        }
        if (ancestors.length > 0) updateExpanded(new Set([...expanded, ...ancestors]))
        selectFolder(id)
    }

    // D175：#bookmarks?folderId= 按 ID 展开祖先并选中（树加载后生效）
    useEffect(() => {
        if (!routeFolderId || tree.length === 0 || consumedRoute.current === folderRoute) return
        consumedRoute.current = folderRoute
        setStatusFilter('all')
        if (!tree.some(f => f.id === routeFolderId)) {
            toast.err('目录不存在或无权查看——请重新搜索')
            return
        }
        revealFolder(routeFolderId)
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [folderRoute, routeFolderId, tree])

    // D137③：归位记录簇抽 hook（D54 去向可见 + 可撤销；独立分页/加载/错误态）
    const { placedRows, placedPage, setPlacedPage, placedTotal, placedLoading, placedError, loadPlaced } =
        useInboxPlaced({ cfg, selected, searching, inboxNode })

    // ---- D82 实时更新（《管理台书签实时更新》§4–§6）：通知后重新查询，SSE 只做门铃 ----

    /** 记录可见首行锚点（背景刷新替换列表前调用；视图切换/首次加载不记） */
    const captureAnchor = () => {
        const wrap = listWrapRef.current
        if (!wrap) {
            pendingAnchorRef.current = null
            return
        }
        const rows = [...wrap.querySelectorAll<HTMLElement>('[data-bid]')]
        // 首条可见行 = 底边越过吸顶导航（约 120px）的第一行
        const first = rows.find(el => el.getBoundingClientRect().bottom > 130)
        if (!first) {
            pendingAnchorRef.current = null
            return
        }
        pendingAnchorRef.current = {
            id: first.dataset.bid!,
            top: first.getBoundingClientRect().top,
            ids: rows.map(el => el.dataset.bid!),
        }
    }

    // 列表替换后恢复锚点：锚点行仍在 → 保持视口偏移；被删 → 邻近仍存在的行（先下后上）
    useLayoutEffect(() => {
        const a = pendingAnchorRef.current
        if (!a) return
        pendingAnchorRef.current = null
        const wrap = listWrapRef.current
        if (!wrap) return
        const find = (id: string) => wrap.querySelector<HTMLElement>(`[data-bid="${CSS.escape(id)}"]`)
        let el = find(a.id)
        if (!el) {
            const idx = a.ids.indexOf(a.id)
            for (let d = 1; d < a.ids.length && !el; d++) {
                if (idx + d < a.ids.length) el = find(a.ids[idx + d]!)
                if (!el && idx - d >= 0) el = find(a.ids[idx - d]!)
            }
        }
        if (!el) return
        const delta = el.getBoundingClientRect().top - a.top
        if (Math.abs(delta) > 1) window.scrollBy({ top: delta })
    }, [items])

    /** 一次刷新批次：树 → 选中回退 → 列表/搜索 → 失效标注 → 归位历史 → 详情存在性校验 */
    const refreshBatch = async () => {
        const epoch = epochRef.current
        const signal = abortRef.current?.signal ?? undefined
        const stale = () => epoch !== epochRef.current || Boolean(signal?.aborted)
        const s = live.current

        // ① 目录树：失败保留旧树、跳过回退（不得当作「全部目录已删除」）
        let newTree: FolderTreeNode[] | null = null
        try {
            const gen = ++treeGen.current
            const next = await fetchers.folderTree(cfg, signal)
            if (gen === treeGen.current) newTree = next
        } catch {
            if (stale()) return
        }
        if (stale()) return
        let viewChanged = false
        if (newTree) {
            const ids = new Set(newTree.map(f => f.id))
            if (s.multiFolders.size >= 2) {
                // 联合视图优先剔除不存在目录：≥2 保持联合 / 1 切单目录 / 0 回全部
                const remain = [...s.multiFolders].filter(id => ids.has(id))
                if (remain.length < s.multiFolders.size) {
                    if (remain.length >= 2) {
                        setMultiFolders(new Set(remain))
                        if (!remain.includes(s.selected)) setSelected(remain[0]!)
                    } else {
                        setSelected(remain[0] ?? 'all')
                        setMultiFolders(new Set())
                    }
                    viewChanged = true
                }
            } else if (s.selected !== 'all' && !ids.has(s.selected)) {
                // 当前目录被删：用刷新前的树记录祖先链，在新树中找最近仍存在的祖先；全不存在回「全部」
                const chain: string[] = []
                let cur = s.tree.find(f => f.id === s.selected)
                while (cur?.parent_id) {
                    chain.push(cur.parent_id)
                    const pid = cur.parent_id
                    cur = s.tree.find(f => f.id === pid)
                }
                setSelected(chain.find(id => ids.has(id)) ?? 'all')
                viewChanged = true
            }
            setTree(newTree)
        }

        // ② 列表校准：回退改变了查询范围 → 旧范围响应作废，交给视图加载 effect（新视图允许重置位置）
        if (!viewChanged) {
            if (!s.historyActive) await loadPage(undefined, { signal, beforeApply: captureAnchor })
            if (stale()) return
            // 失效标注（行内失败原因）随批校准；失败保留旧标注
            fetchers
                .linkReport(cfg, signal)
                .then(r => {
                    if (!stale()) setLinkReport(r)
                })
                .catch(() => {})
        }

        // ③ 收纳盒归位历史（盒视图且非搜索）
        const inbox = (newTree ?? s.tree).find(f => f.is_system_inbox === 1)
        if (inbox && s.selected === inbox.id && !s.searching && !viewChanged) {
            loadPlaced()
        }

        // ④ 非编辑态详情：安静跟随外部更新；已被删除 → 关闭失效详情 + 轻提示一次
        if (s.detailId && !s.editing) {
            try {
                const d = await fetchers.bookmarkDetail(cfg, s.detailId, signal)
                if (stale()) return
                setDetail(d)
            } catch (e) {
                if (stale()) return
                if (e instanceof ApiError && e.status === 404) {
                    setDetailId(null)
                    setDetail(null)
                    toast.err('该书签已被外部删除')
                }
                // 其他失败保留旧详情
            }
        }
    }

    // 编辑中的实体单独做存在性/版本校验（设计 §4.1）：不受阻塞暂停影响，
    // 只更新冲突提示，绝不修改草稿/列表——否则冲突要等编辑结束才可见，保护形同虚设
    useServerChanges(() => {
        const s = live.current
        if (!s.editing || !s.detailId) return
        const id = s.detailId
        fetchers
            .bookmarkDetail(cfg, id)
            .then(d => {
                if (live.current.detailId !== id || !live.current.editing) return
                const base = editBaseRef.current
                if (
                    base &&
                    (d.title !== base.title || d.url_raw !== base.url || (d.description ?? '') !== base.description)
                ) {
                    setExternalDetail(d)
                    setEditConflict('modified')
                } else if (base) {
                    setEditConflict(c => (c === 'modified' ? null : c)) // 外部改动回退到基线 → 冲突自愈
                }
            })
            .catch(e => {
                if (live.current.detailId !== id || !live.current.editing) return
                if (e instanceof ApiError && e.status === 404) setEditConflict('deleted')
            })
    })

    // 阻塞判定：编辑/新建/改名/右键菜单/各弹窗打开时暂停数据替换（dirty 保留，关闭后立即补刷）
    const blocked =
        editing ||
        creating !== null ||
        renaming !== null ||
        ctxMenu !== null ||
        folderCtx !== null ||
        folderMoveTarget !== null ||
        folderDeleteTarget !== null ||
        scanTarget !== null ||
        organizeTarget !== null ||
        addOpen ||
        batchMoveOpen ||
        batchDeleteOpen ||
        pendingDelete !== null ||
        moveDialogs > 0 ||
        processing
    const { error: refreshError, retry: retryRefresh } = useLiveRefresh({ refresh: refreshBatch, blocked })

    // D91：转换版本撤销只恢复仍属该版本的条目；已有手动改动的条目不覆盖、不虚报成功。
    const undoConvert = async (versionId: string) => {
        if (undoConvertBusy.current) return
        undoConvertBusy.current = true
        setUndoingConvert(true)
        try {
            const result = await apiCall<{ reversed: number }>(cfg, `/organize/rollback/${versionId}`, {
                method: 'POST',
                headers: privateHeaders(),
            })
            if (result.reversed > 0) toast.ok(`已恢复 ${result.reversed} 条书签（启用同步的设备随后恢复收藏夹节点）`)
            else toast.info('条目已有其他改动，本次没有覆盖；可在资料页恢复为书签')
            window.dispatchEvent(new Event('mf:versions-changed'))
            loadPlaced()
            reloadView()
            refreshBadges()
        } catch (e) {
            toast.err(`撤销失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            undoConvertBusy.current = false
            setUndoingConvert(false)
        }
    }

    const processInbox = async (folderId: string) => {
        setProcessing(true)
        try {
            const r = await apiCall<{ moved: unknown[]; queued?: string[]; left: unknown[] }>(cfg, '/inbox/process', {
                method: 'POST',
                body: '{}',
            })
            const moved = r.moved.length
            const queued = r.queued?.length ?? 0
            if (queued > 0) toast.info(`已归位 ${moved} 条，另有 ${queued} 条正在识别资料；结果将在下方显示`)
            else if (moved > 0) toast.ok(`已归位 ${moved} 条（记入版本历史，可撤销）`)
            else toast.info(r.left.length > 0 ? '暂未能确定去向，条目仍保留在收纳盒' : '当前没有需要归位的条目')
            window.dispatchEvent(new Event('mf:versions-changed'))
            loadPlaced()
            loadTree()
            void loadPage()
            refreshBadges()
        } catch (e) {
            toast.err(`归位失败：${e instanceof ApiError ? e.message : String(e)}`)
        } finally {
            setProcessing(false)
        }
    }

    /** D89 目录右键动作：收纳盒行只保留「打开 / AI 归位」；真实目录给全量管理动作 */
    const folderCtxActions = (folder: FolderTreeNode): MenuAction[] => {
        if (folder.is_system_inbox === 1) {
            return [
                {
                    label: '打开收纳盒',
                    icon: <ChevronRight className="size-3.5" />,
                    run: () => selectFolder(folder.id),
                },
                {
                    label: 'AI 归位',
                    icon: <Sparkles className="size-3.5" />,
                    disabled: processing,
                    run: () => void processInbox(folder.id),
                },
            ]
        }
        return [
            { label: '打开目录', icon: <ChevronRight className="size-3.5" />, run: () => selectFolder(folder.id) },
            {
                label: '新建子目录',
                icon: <FolderPlus className="size-3.5" />,
                run: () => {
                    setCreating({ parentId: folder.id })
                    updateExpanded(new Set([...expanded, folder.id]))
                },
            },
            {
                label: '重命名',
                icon: <Pencil className="size-3.5" />,
                run: () => setRenaming({ id: folder.id, name: folder.name }),
            },
            { label: '移动到…', icon: <FolderInput className="size-3.5" />, run: () => setFolderMoveTarget(folder) },
            {
                // D92：与目录标题旁的主入口同一任务——内容页会收入资料分类，均可撤销
                label: activeTaskId ? '查看整理进度' : '整理此目录',
                icon: activeTaskId ? <Loader2 className="size-3.5 animate-spin" /> : <Sparkles className="size-3.5" />,
                disabled: processing,
                run: () =>
                    activeTaskId
                        ? openTaskSurface(activeTaskId)
                        : startOrganize(folder.id, folder.name),
            },
            {
                // 整理预览（§3.2）：右键菜单在「整理此目录」之后；只出方案，应用走既有提交阶段
                label: reviewFolder(folder.id) ? '查看预览' : '预览整理方案',
                icon: <Eye className="size-3.5" />,
                disabled: processing || Boolean(activeTaskId),
                run: () =>
                    reviewFolder(folder.id)
                        ? openPreview(reviewFolder(folder.id)!.id)
                        : startPreviewOrganize(folder.id, folder.name),
            },
            {
                label: '提取资料',
                icon: <BookMarked className="size-3.5" />,
                disabled: folder.totalCount === 0,
                run: () => setScanTarget(folder),
            },
        ]
    }

    const statusLabel = statusFilter === 'all' ? '' : ` · ${STATUS_CHIPS.find(([v]) => v === statusFilter)?.[1] ?? ''}`
    const viewLabel = historyActive
        ? '版本历史'
        : synonymActive
          ? '疑似重复分类'
          : searching
          ? `「${searchTerm}」的搜索结果`
          : multiFolders.size >= 2
            ? `${multiFolders.size} 个目录${statusLabel}`
            : `${selected === 'all' ? '全部书签' : folderName(selected)}${statusLabel}`
    // G（信息一致性）：「全部书签」= 全部根级目录（含悬空父）子树求和 + 收纳盒——
    // 与树面可见范围严格一致（排除私密与已转资料的口径由服务端计数保证），不再有树外漏计
    const totalCount =
        childrenOf(null).reduce((s, f) => s + f.totalCount, 0) +
        tree.filter(f => f.is_system_inbox).reduce((s, f) => s + f.totalCount, 0)
    // 选中单个目录时，树行 totalCount 是子树聚合、列表只有直属——范围不同就明说，不并成同一个数字。
    // 这里只产出「数字文案」，不带分隔符；「 · 」在 countLabel 拼接点统一加（R4 复审：双分隔符根因
    // 是外层模板与分支文案各加了一次「 · 」）
    const selectedNode =
        selected !== 'all' && !searching && !historyActive && multiFolders.size === 0
            ? (tree.find(f => f.id === selected) ?? null)
            : null
    const scopeCountText = (n: number) =>
        statusFilter === 'all' && selectedNode && selectedNode.totalCount > n
            ? `共 ${selectedNode.totalCount} 条（含子目录），当前显示直属 ${n} 条`
            : `${n} 条`
    // 收纳盒视图：失效/重复/已归档筛选无意义，右上角换成「说明 + AI 归位」操作区
    // V1 复审：互斥面板（历史 / 疑似重复分类）激活时不套收纳盒操作区——面板盖住列表时按钮语义不成立
    const inboxView =
        !!inboxNode && selected === inboxNode.id && !searching && !historyActive && !synonymActive
    // D92：可整理的目录 = 当前选中的单个真实目录（「全部」/收纳盒/搜索/多选/互斥面板下不给入口，避免范围含糊）
    const organizable =
        selected !== 'all' && !searching && !historyActive && !synonymActive && multiFolders.size <= 1
            ? (tree.find(f => f.id === selected && !f.is_system_inbox) ?? null)
            : null

    // ---------- 目录树渲染 ----------
    const toggle = (id: string) => {
        setExpanded(prev => {
            const next = new Set(prev)
            if (next.has(id)) next.delete(id)
            else next.add(id)
            updateExpanded(next)
            return next
        })
    }

    // D137③：树行渲染抽 FolderTreeRow，状态/handler 经 ctx 单 bundle 传入（D82 阻塞判定仍读这里的态）
    const treeCtx: FolderTreeCtx = {
        tree,
        expanded,
        selected,
        multiFolders,
        searching,
        creating,
        renaming,
        dragId,
        dropId,
        activeTaskId,
        childrenOf,
        toggle,
        selectFolder,
        toggleFolderMulti,
        updateExpanded,
        setFolderCtx,
        setRenaming,
        setCreating,
        setDropId,
        setDragId,
        setMoveDialogs,
        moveBookmark,
        renameFolder,
        createFolder,
        moveFolderTo,
        deleteFolder,
    }

    // D137③：列表行渲染抽 BookmarkRow；失效/疑似分组计数与 rowCtx 在此组装（原 IIFE 内计算提升）
    const rowItems = items ?? []
    const isSuspectRow = (b: Bookmark) => b.status !== 'dead'
    const firstSuspect = statusFilter === 'dead' ? rowItems.findIndex(isSuspectRow) : -1
    const firstDead = statusFilter === 'dead' ? rowItems.findIndex(b => !isSuspectRow(b)) : -1
    const suspectCount =
        statusFilter === 'dead'
            ? ((multiFolders.size < 2 ? invalidSummary?.suspect : undefined) ?? (firstSuspect >= 0 ? rowItems.length - firstSuspect : 0))
            : 0
    const deadCount =
        statusFilter === 'dead'
            ? ((multiFolders.size < 2 ? invalidSummary?.dead : undefined) ??
              (firstDead >= 0 ? (firstSuspect >= 0 ? firstSuspect : rowItems.length) - firstDead : 0))
            : 0
    const rowCtx: BookmarkRowCtx = {
        cfg,
        failById,
        firstDead,
        deadCount,
        firstSuspect,
        suspectCount,
        itemsLength: rowItems.length,
        checked,
        detailId,
        detailPanel,
        tree,
        convertingId,
        suppressRowClick,
        setDragId,
        setCtxMenu,
        setPendingDelete,
        setMoveDialogs,
        toggleChecked,
        openDetail,
        archiveBookmark,
        convertMaterial,
        reclassifyBookmark: modules.ai
            ? (b: Bookmark) => startSelectionOrganize([b.id])
            : undefined,
        patch,
        openSnapshot,
        folderPath,
        folderName,
    }

    // D137③：内联确认弹窗群抽 LibraryConfirmDialogs
    const dialogsCtx: LibraryDialogsCtx = {
        pendingDelete,
        setPendingDelete,
        remove,
        purgeArchivedOpen,
        setPurgeArchivedOpen,
        purgingArchived,
        purgeArchived,
        batchMoveOpen,
        setBatchMoveOpen,
        batchDeleteOpen,
        setBatchDeleteOpen,
        checked,
        batchTarget,
        setBatchTarget,
        tree,
        batchPatch,
        batchDelete,
    }


    // 整理预览模式（§3.4）：替换书签库的表头和正文（左树 + 右列表），顶部导航不变；
    // 刷新回到同一份预览（地址参数）；退出（Esc 同义）回正常视图，预览保留为待评估
    if (previewTaskId) {
        if (previewGate !== 'ok') {
            return (
                <PageScroll data-page="library-preview">
                    <p className="text-muted-foreground py-8 text-center text-[13px]">正在打开整理方案…</p>
                </PageScroll>
            )
        }
        return (
            <PageScroll data-page="library-preview">
                <OrganizePreview
                    cfg={cfg}
                    taskId={previewTaskId}
                    onExit={exitPreview}
                    onRepreview={repreviewLibrary}
                    onApplied={taskId => {
                        // 应用 = 走既有提交阶段：退出预览模式，打开任务对话框看进度（§3.8）
                        exitPreview()
                        setOrganizeTarget({ mode: 'task', taskId })
                    }}
                    onChanged={() => {
                        onOrganizeChanged()
                        loadOrganizeReviews()
                    }}
                />
                <OrganizeTaskDialog
                    target={organizeTarget}
                    onOpenChange={setOrganizeTarget}
                    onTask={task => setActiveTaskId(isTaskActive(task) ? task.id : null)}
                    onChanged={onOrganizeChanged}
                    onOpenFolder={id => {
                        setOrganizeTarget(null)
                        revealFolder(id)
                    }}
                    onOpenCategory={path => {
                        setOrganizeTarget(null)
                        go('materials', { category: path })
                    }}
                    onShowHistory={() => {
                        setOrganizeTarget(null)
                        activateHistory()
                    }}
                    onRestart={restartOrganize}
                    onEnterPreview={taskId => {
                        setOrganizeTarget(null)
                        openPreview(taskId)
                    }}
                />
            </PageScroll>
        )
    }

    return (
        <PageScroll>
            {folderRoute.get('from') === 'organize-rules' && modules.ai && (
                <section className="bg-muted/60 mb-4 space-y-2 rounded-xl p-4 text-[13px]">
                    <h2 className="font-semibold">用新偏好预览全部书签</h2>
                    <p>先找几条熟悉的书签，看看建议目录是否合适。应用前不会移动书签。</p>
                    <p className="text-muted-foreground text-xs">
                        {isMock() ? '演示预览使用示例数据。' : '生成方案可能消耗模型额度。'}
                        新预览会替换旧的整库预览及其评估记录。
                    </p>
                    <div className="flex flex-wrap gap-2">
                        <Button size="sm" disabled={activeOrganize} onClick={startPreviewLibrary}>
                            {activeOrganize ? '整理任务进行中' : '生成新预览'}
                        </Button>
                        {reviewLibrary && <Button size="sm" variant="outline" onClick={() => openPreview(reviewLibrary.id)}>查看旧预览</Button>}
                        <Button size="sm" variant="ghost" onClick={() => go('settings', undefined, 'organize-rules')}>返回整理偏好</Button>
                    </div>
                </section>
            )}
            <LibraryHeader
                viewLabel={viewLabel}
                // 头部计数的唯一拼接点：分支只产文字，「 · 」在这里加一次（R4 复审）。
                // 搜索视图优先于状态筛选——搜索时列表是搜索结果，不再显示「按重复分组 / 失效计数」旧口径；
                // 疑似重复分类面板 = 建议组数（体检端点），绝不用书签列表总数冒充（V1 复审）
                countLabel={
                    historyActive
                        ? ''
                        : ` · ${
                              synonymActive
                                  ? `${synonymCount} 组`
                                  : items && searching
                                    ? `${total} 条${total >= SEARCH_RESULT_CAP ? `（仅显示前 ${SEARCH_RESULT_CAP} 条）` : ''}`
                                    : statusFilter === 'duplicate'
                                      ? '按重复分组'
                                      : items
                                        ? scopeCountText(total)
                                        : '…'
                          }`
                }
                refreshError={refreshError}
                onRetryRefresh={retryRefresh}
                hasOrganizable={organizable !== null}
                libraryOrganizable={
                    selected === 'all' && !searching && !historyActive && !synonymActive
                }
                aiEnabled={modules.ai}
                activeTaskId={activeTaskId}
                reviewActive={organizable ? Boolean(reviewFolder(organizable.id)) : false}
                libraryReviewActive={Boolean(reviewLibrary)}
                confirmDirect={confirmDirect === 'folder'}
                confirmLibraryDirect={confirmDirect === 'library'}
                processing={processing}
                organizableId={organizable?.id ?? null}
                organizableCount={organizable?.totalCount ?? 0}
                onOpenPreview={() => organizable && openPreview(reviewFolder(organizable.id)!.id)}
                onStartPreview={() => organizable && startPreviewOrganize(organizable.id, organizable.name)}
                onOpenLibraryPreview={() => reviewLibrary && openPreview(reviewLibrary.id)}
                onStartLibraryPreview={startPreviewLibrary}
                onStartLibraryOrganize={startLibraryOrganizeConfirmed}
                onOpenTask={() => activeTaskId && openTaskSurface(activeTaskId)}
                onStartOrganize={() => {
                    if (!organizable) return
                    if (reviewFolder(organizable.id) && confirmDirect !== 'folder') {
                        setConfirmDirect('folder')
                        window.setTimeout(() => setConfirmDirect(null), 4000)
                        return
                    }
                    setConfirmDirect(null)
                    startOrganize(organizable.id, organizable.name)
                }}
                onAdd={() => setAddOpen(true)}
            />

            <LibrarySearchToolbar
                q={q}
                onQueryChange={setQ}
                onSearch={() => void doSearch()}
                checkedCount={checked.size}
                allPageChecked={allPageChecked}
                statusFilter={statusFilter}
                inboxView={inboxView}
                inboxNode={inboxNode}
                processing={processing}
                itemsCount={items?.length ?? 0}
                onToggleAll={toggleAllPage}
                onClearChecked={() => setChecked(new Set())}
                onBatchMove={() => {
                    setBatchTarget('')
                    setBatchMoveOpen(true)
                }}
                onBatchReclassify={
                    modules.ai
                        ? () =>
                              void runBatch(async ids => {
                                  startSelectionOrganize(ids)
                              })
                        : undefined
                }
                onBatchArchive={() => void batchPatch({ status: 'archived' }, n => `已归档 ${n} 条（软归档可恢复）`)}
                onBatchDelete={() => setBatchDeleteOpen(true)}
                onStatusChange={value => {
                    setStatusFilter(value)
                    setSearchTerm('')
                    setHistoryActive(false)
                    setSynonymActive(false)
                }}
                onPurgeArchived={() => setPurgeArchivedOpen(true)}
                onProcessInbox={() => inboxNode && void processInbox(inboxNode.id)}
                privateVisible={privateVisible}
                onTogglePrivate={togglePrivate}
            />

            {/* 移动端目录 chips（桌面端用左侧树）。V2 复审：专用搜索框已删——
                顶部工具栏的搜索框在移动端全宽，全断点只有一个搜索框 */}
            <div className="mb-2 flex flex-wrap items-center gap-1.5 md:hidden">
                <MobileChip
                    active={selected === 'all' && !searching}
                    label={<><LibraryIcon aria-hidden className="inline-block size-4" /> 全部书签</>}
                    onClick={() => selectFolder('all')}
                />
                {inboxNode && (
                    <MobileChip
                        active={selected === inboxNode.id && !searching}
                        label={<><Inbox aria-hidden className="inline-block size-4" /> {inboxLabel(inboxNode.name)}</>}
                        onClick={() => selectFolder(inboxNode.id)}
                    />
                )}
                {childrenOf(null).map(f => (
                    <MobileChip
                        key={f.id}
                        active={selected === f.id && !searching}
                        label={f.name}
                        onClick={() => selectFolder(f.id)}
                    />
                ))}
                <OrganizeAllButton
                    mobile
                    onClick={startLibraryOrganizeConfirmed}
                    confirmLabel={confirmDirect === 'library' ? '已有预览，仍要整理？' : undefined}
                />
                {/* R5 复审：移动端与桌面同权——整库预览与整理记录入口不再因窄屏丢失 */}
                <MobileChip
                    active={false}
                    label={reviewLibrary ? '查看整库预览' : '预览整理方案'}
                    disabled={Boolean(activeTaskId)}
                    title={
                        activeTaskId
                            ? '有整理任务进行中，结束后再来生成预览'
                            : '预览整理方案（只出方案）：先看整理后的目录树，再决定应用或放弃——这期间不移动任何书签；应用后在整理记录里可整次撤销'
                    }
                    onClick={() => (reviewLibrary ? openPreview(reviewLibrary.id) : startPreviewLibrary())}
                />
                <MobileChip
                    active={false}
                    label="整理记录"
                    title="查看整理任务进度与结果（整次撤销在这里的任务详情里）"
                    onClick={() => setOrganizeTarget({ mode: 'list' })}
                />
                <HistoryTrigger mobile active={historyActive} onClick={activateHistory} />
            </div>

            <div className="grid grid-cols-1 gap-5 md:grid-cols-[230px_1fr]">
                {/* 左：目录树 */}
                <div role="region" aria-label="书签目录" className="hidden md:block">
                    <div className="scroll-slim md:sticky md:top-32 max-h-[calc(100vh-11rem)] overflow-y-auto pr-1">
                        <button
                            className={cn(
                                'mb-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors',
                                selected === 'all' && !searching
                                    ? 'bg-accent font-semibold'
                                    : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground',
                            )}
                            onClick={() => selectFolder('all')}
                        >
                            <span className="truncate"><LibraryIcon aria-hidden size={16} strokeWidth={1.8} className="inline-block shrink-0 align-[-0.16em]" /> 全部书签</span>
                            <span className="tabular ml-auto text-[11px] text-muted-foreground/60">{totalCount}</span>
                        </button>
                        {inboxNode && (
                            <button
                                className={cn(
                                    'mb-1 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors',
                                    'text-primary hover:bg-primary/5',
                                    selected === inboxNode.id && !searching && 'bg-primary/10 font-semibold',
                                )}
                                onClick={() => selectFolder(inboxNode.id)}
                                onContextMenu={e => {
                                    if (e.ctrlKey) return
                                    e.preventDefault()
                                    setFolderCtx({ x: e.clientX, y: e.clientY, folder: inboxNode })
                                }}
                                onDragOver={e => {
                                    if (!dragId) return
                                    e.preventDefault()
                                    setDropId(inboxNode.id)
                                }}
                                onDragLeave={() => setDropId(t => (t === inboxNode.id ? null : t))}
                                onDrop={e => {
                                    e.preventDefault()
                                    const id = dragId
                                    setDropId(null)
                                    setDragId(null)
                                    if (id) void moveBookmark(id, inboxNode.id)
                                }}
                            >
                                <span className="truncate"><Inbox aria-hidden className="inline-block size-4" /> {inboxLabel(inboxNode.name)}</span>
                                <span className="tabular ml-auto text-[11px] opacity-70">{inboxNode.totalCount}</span>
                            </button>
                        )}
                        {childrenOf(null).map(r => (
                            <FolderTreeRow key={r.id} folder={r} depth={0} ctx={treeCtx} />
                        ))}

                        {/* 根级新建目录 + 直接整理全部书签：目录树底部的两个结构操作（手动 / AI） */}
                        {creating?.parentId === null ? (
                            <InlineInput
                                depth={0}
                                onCommit={name => void createFolder(name, null)}
                                onCancel={() => setCreating(null)}
                            />
                        ) : (
                            <button
                                className="text-muted-foreground hover:bg-accent/50 hover:text-foreground mt-1 flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors"
                                onClick={() => setCreating({ parentId: null })}
                            >
                                <FolderPlus className="size-3.5" /> 新建目录
                            </button>
                        )}
                        <OrganizeAllButton
                            onClick={startLibraryOrganizeConfirmed}
                            confirmLabel={confirmDirect === 'library' ? '已有预览，仍要整理？' : undefined}
                        />
                        {/* 整库预览入口（§3.2 复审 R2：可见文字与目录右键同词「预览整理方案」）；已有待评估预览时指向它 */}
                        <button
                            className="text-muted-foreground hover:bg-accent/50 hover:text-foreground flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors"
                            onClick={() => (reviewLibrary ? openPreview(reviewLibrary.id) : startPreviewLibrary())}
                            disabled={Boolean(activeTaskId)}
                            data-preview-library-start
                            title="预览整理方案（只出方案）：先看整理后的目录树，逐条认可或否决，再决定应用或放弃——这期间不移动任何书签；应用后在整理记录里可整次撤销，版本历史可撤销单个批次"
                        >
                            <Eye className="size-3.5" /> {reviewLibrary ? '查看整库预览' : '预览整理方案'}
                        </button>
                        <HistoryTrigger active={historyActive} onClick={activateHistory} />
                        {/* D156：疑似重复分类的安静事实行——无建议时不渲染（D59：控件只在语义成立的上下文出现） */}
                        {synonymCount > 0 && (
                            <button
                                className={cn(
                                    'text-muted-foreground hover:bg-accent/50 hover:text-foreground flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs transition-colors',
                                    synonymActive && 'bg-accent/60 font-semibold text-foreground',
                                )}
                                data-synonym-trigger
                                onClick={activateSynonym}
                            >
                                <Merge className="size-3.5" /> 发现 {synonymCount} 组疑似重复分类
                            </button>
                        )}
                        {/* D92：活动整理任务状态行 + 待评估预览状态行 + 常驻「整理记录」入口 */}
                        <OrganizeTaskEntry
                            activeTaskId={activeTaskId}
                            reviewPreview={
                                latestReview
                                    ? {
                                          id: latestReview.id,
                                          label:
                                              latestReview.scope === 'library'
                                                  ? '全部书签'
                                                  : latestReview.scope === 'selection'
                                                    ? latestReview.folder_name
                                                    : `「${latestReview.folder_name}」`,
                                      }
                                    : null
                            }
                            onView={() => activeTaskId && openTaskSurface(activeTaskId)}
                            onOpenPreview={openPreview}
                            onList={() => setOrganizeTarget({ mode: 'list' })}
                            onChanged={onOrganizeChanged}
                            onSettled={clearActiveTask}
                        />
                        <p className="text-muted-foreground/50 mt-2 px-2 text-[10.5px] leading-relaxed">
                            书签行可以直接拖到目录上归位；双击目录名重命名。
                        </p>
                    </div>
                </div>

                {/* 右：书签列表（行卡，拖拽归位）；「重复」标签→重复组视图；版本历史激活→右栏整区切换为对应面板 */}
                <div className="min-w-0">
                    {saved && (!saved.is_private || privateVisible) && (
                        <div
                            data-saved-id={saved.id}
                            className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-xs"
                        >
                            <span className="min-w-0 basis-full break-words sm:flex-1">
                                {saved.title} ·{' '}
                                {saved.folder_id === inboxNode?.id ? '收纳盒，等待归位' : folderPath(saved.folder_id)}
                            </span>
                            <Button
                                size="xs"
                                variant="ghost"
                                onClick={async () => {
                                    try {
                                        const latest = await fetchers.bookmarkDetail(cfg, saved.id)
                                        if (lastSaved.current !== saved) return
                                        setSaved(latest)
                                        setInspectSaved(true)
                                    } catch {
                                        toast.err('书签已不可见，请重新搜索')
                                    }
                                }}
                            >
                                在书签库查看
                            </Button>
                            <Button
                                size="xs"
                                onClick={async () => {
                                    const tab = window.open('', '_blank')
                                    if (!tab) return toast.err('请允许打开新标签页')
                                    tab.opener = null
                                    try {
                                        const { url } = await fetchers.searchBookmarkUrl(cfg, saved.id)
                                        if (
                                            lastSaved.current !== saved ||
                                            url !== saved.url_raw ||
                                            !/^https?:\/\//i.test(url)
                                        )
                                            throw Error()
                                        tab.location.replace(url)
                                        void fetchers.recordBookmarkClick(cfg, saved.id)
                                    } catch {
                                        tab.close()
                                        toast.err('书签已变化，请重新查看')
                                    }
                                }}
                            >
                                打开
                            </Button>
                            <Button size="xs" variant="ghost" aria-label="关闭收藏结果" onClick={() => setSaved(null)}>
                                <X />
                            </Button>
                            <Dialog open={inspectSaved} onOpenChange={setInspectSaved}>
                                <DialogContent>
                                    <DialogHeader>
                                        <DialogTitle>{saved.title}</DialogTitle>
                                        <DialogDescription className="break-all">{saved.url_raw}</DialogDescription>
                                    </DialogHeader>
                                    <p className="text-sm">{folderPath(saved.folder_id)}</p>
                                </DialogContent>
                            </Dialog>
                        </div>
                    )}
                    {historyActive ? (
                        <HistorySection
                            key={String(privateVisible)}
                            onClose={() => setHistoryActive(false)}
                            onApplied={() => {
                                loadTree()
                                void loadPage()
                            }}
                            // R1 复审：版本历史撤销单批，整次撤销指向「整理记录」的任务详情
                            onShowTaskRecords={() => {
                                setHistoryActive(false)
                                setOrganizeTarget({ mode: 'list' })
                            }}
                        />
                    ) : synonymActive ? (
                        <SynonymPanel
                            onClose={() => {
                                setSynonymActive(false)
                                setSynonymCount(0)
                            }}
                            onMerged={() => {
                                loadTree()
                                void loadPage()
                                setSynonymTick(t => t + 1)
                            }}
                        />
                    ) : statusFilter === 'duplicate' && !searching ? (
                        <DupSection />
                    ) : (
                        <>
                            {statusFilter === 'dead' && multiFolders.size < 2 && (
                                <CheckupSection
                                    scopeFolderId={selected}
                                    scopeFolderName={tree.find(f => f.id === selected)?.name ?? '所选目录'}
                                    // D108：摘要数字取实时、与列表同口径——回传给本页做头部计数 / 分组计数 / 空态文案
                                    onSummary={setInvalidSummary}
                                    onActive={setLinkCheckActive}
                                    onChecked={() => {
                                        void loadPage(undefined, { beforeApply: () => undefined })
                                        reloadFindings()
                                    }}
                                />
                            )}
                            {items === null ? (
                                <div className="py-2">
                                    <RowsSkeleton rows={6} />
                                </div>
                            ) : listError ? (
                                <div className="py-6 text-center">
                                    <p className="text-sm text-red-600">列表加载失败：{listError}</p>
                                    <p className="text-muted-foreground mt-1 text-xs">
                                        书签还在，请稍后重试
                                    </p>
                                    <Button
                                        size="xs"
                                        variant="outline"
                                        className="mt-3"
                                        onClick={() => void loadPage(page)}
                                    >
                                        重试
                                    </Button>
                                </div>
                            ) : items.length === 0 ? (
                                <div>
                                    <EmptyState
                                        icon={
                                            searching ? <Search /> : statusFilter === 'dead' ? <CircleCheck /> : inboxView ? <Inbox /> : <LibraryIcon />
                                        }
                                        title={
                                            searching
                                                ? '没有找到匹配的书签'
                                                : statusFilter === 'dead'
                                                  ? linkCheckActive
                                                      ? '正在检测'
                                                      : '没有失效链接'
                                                  : inboxView
                                                    ? '收纳盒是空的'
                                                    : '这里还没有书签'
                                        }
                                        hint={
                                            searching
                                                ? '换个关键词试试，或检查一下目录 / 状态筛选'
                                                : statusFilter === 'dead'
                                                  ? linkCheckActive
                                                      ? '已发现的失效会列在这里'
                                                      : (invalidSummary?.scopeChecked ?? Boolean(invalidSummary?.lastCheck))
                                                        ? invalidSummary?.lastCheck
                                                            ? `最近一次检测 ${fmtDate(invalidSummary.lastCheck.at)}，共检 ${invalidSummary.lastCheck.checked} 条——当前没有失效或疑似的书签`
                                                            : '当前没有失效或疑似的书签'
                                                        : '还没检测过——点上方「检测」跑一遍'
                                                  : inboxView
                                                    ? '丢进来的增量已全部自动归位——最近的归位记录见下方，可随时撤销'
                                                    : '点右上角「添加书签」，或在浏览器里随手收藏'
                                        }
                                    />
                                </div>
                            ) : (
                                <div ref={listWrapRef} className="relative cursor-crosshair" onMouseDown={startMarquee}>
                                    <div
                                        data-marquee-overlay
                                        className="border-primary/60 bg-primary/10 pointer-events-none absolute z-10 hidden rounded border"
                                        style={{ display: 'none' }}
                                    />
                                    <ul>
                                        {items.map((b, i) => (
                                            <BookmarkRow key={b.id} b={b} i={i} ctx={rowCtx} />
                                        ))}
                                    </ul>
                                    {total > 0 && (
                                        <NumberedPagination
                                            className="mx-1"
                                            page={page}
                                            total={total}
                                            pageSize={PAGE}
                                            onPageChange={p => void loadPage(p)}
                                            label="书签列表分页"
                                        />
                                    )}
                                </div>
                            )}

                            {/* D54 最近自动归位：与列表容器平级——旧实现嵌在容器内，盒空（待处理全部归位完）
                        时 items=0 走 EmptyState 分支，历史区整块跟着消失（用户反馈「历史记录又看不到了」的根因）。
                        mx-2 = 对齐行盒缩进（与行 hover 背景左右缘齐平）；data-marquee-skip 防框选误伤 */}
                            {inboxNode &&
                                selected === inboxNode.id &&
                                !searching &&
                                placedRows &&
                                (placedRows.length > 0 || placedError) && (
                                    <InboxPlacedHistory
                                        rows={placedRows}
                                        error={placedError}
                                        loading={placedLoading}
                                        undoing={undoingConvert}
                                        page={placedPage}
                                        total={placedTotal}
                                        pageSize={PLACED_PAGE_SIZE}
                                        onUndoConvert={v => void undoConvert(v)}
                                        onActivateHistory={activateHistory}
                                        onPageChange={setPlacedPage}
                                    />
                                )}
                        </>
                    )}
                </div>
            </div>

            {/* 详情抽屉 */}
            {/* D52 行右键菜单：轻量浮层（shadow 分层，动作全部复用现有 handler） */}
            {ctxMenu && (
                <BookmarkContextMenu
                    menu={ctxMenu}
                    actions={ctxActions(ctxMenu.b)}
                    onClose={() => setCtxMenu(null)}
                    onDelete={b => setPendingDelete(b)}
                />
            )}

            {/* D89 目录右键菜单：与书签行同款轻量浮层；收纳盒行仅「打开 / AI 归位」 */}
            {folderCtx && (
                <FolderContextMenu
                    menu={folderCtx}
                    actions={folderCtxActions(folderCtx.folder)}
                    onClose={() => setFolderCtx(null)}
                    onDelete={f => setFolderDeleteTarget(f)}
                />
            )}

            <LibraryConfirmDialogs ctx={dialogsCtx} />

            {/* D81 目录搬家（右键菜单入口；与树行 hover 图标共用同一弹窗） */}
            <FolderMoveDialog
                tree={tree}
                folder={folderMoveTarget}
                open={folderMoveTarget !== null}
                onOpenChange={open => {
                    if (!open) setFolderMoveTarget(null)
                }}
                onMove={parentId => {
                    const target = folderMoveTarget
                    setFolderMoveTarget(null)
                    if (target) void moveFolderTo(target.id, parentId)
                }}
            />

            {/* D89 删除目录（二次确认；服务端为树删 D73） */}
            <Dialog open={folderDeleteTarget !== null} onOpenChange={open => !open && setFolderDeleteTarget(null)}>
                <DialogContent className="sm:max-w-md">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <Trash2 className="text-destructive size-5" />
                            删除目录
                        </DialogTitle>
                        <DialogDescription>
                            确定删除「{folderDeleteTarget?.name}」？
                            {folderDeleteTarget && folderDeleteTarget.totalCount > 0
                                ? `该目录及其子目录下的 ${folderDeleteTarget.totalCount} 条书签会一并删除，`
                                : '该目录当前为空，'}
                            操作不可恢复；若已开启双向同步，浏览器侧也会同步删除。
                        </DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <DialogClose asChild>
                            <Btn>取消</Btn>
                        </DialogClose>
                        <Button
                            variant="destructive"
                            size="sm"
                            onClick={() => folderDeleteTarget && void deleteFolder(folderDeleteTarget)}
                        >
                            <Trash2 /> 删除
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* D89 内容页转资料（SSE 进度 + 抓取失败的建议丢弃清单） */}
            <MaterialScanDialog
                folder={scanTarget}
                open={scanTarget !== null}
                onOpenChange={open => {
                    if (!open) setScanTarget(null)
                }}
                onChanged={() => {
                    loadTree()
                    refreshBadges()
                    void loadPage()
                }}
            />

            {/* D92 目录整理任务：进度/结果/停止/继续/撤销；关闭即收起，任务继续 */}
            <ReclassifyDialog
                cfg={cfg}
                taskId={reclassifyTaskId || null}
                onClose={closeReclassify}
                onChanged={() => {
                    onOrganizeChanged()
                    loadOrganizeReviews()
                    loadTree()
                    void loadPage()
                }}
            />

            <OrganizeTaskDialog
                target={organizeTarget}
                onOpenChange={setOrganizeTarget}
                onTask={task => setActiveTaskId(isTaskActive(task) ? task.id : null)}
                onChanged={onOrganizeChanged}
                onOpenFolder={id => {
                    setOrganizeTarget(null)
                    revealFolder(id)
                }}
                onOpenCategory={path => {
                    setOrganizeTarget(null)
                    go('materials', { category: path })
                }}
                onShowHistory={() => {
                    setOrganizeTarget(null)
                    activateHistory()
                }}
                onRestart={restartOrganize}
                onEnterPreview={taskId => {
                    // 预览任务规划完成：对话框移交预览模式（§3.3）；从整理记录打开待评估同样走这里
                    setOrganizeTarget(null)
                    openPreview(taskId)
                }}
            />

            <AddBookmarkDialog
                open={addOpen}
                onOpenChange={v => {
                    setAddOpen(v)
                    if (!v) setAddPrefill(undefined)
                }}
                tree={tree}
                defaultFolder={selected === 'all' ? undefined : selected}
                initial={addPrefill}
                onDone={({ text, bookmark }) => {
                    toast.ok(text)
                    loadTree()
                    refreshBadges()
                    void loadPage()
                    setInspectSaved(false)
                    setSaved(bookmark.id && !bookmark.materialized ? bookmark : null)
                }}
            />
        </PageScroll>
    )
}


