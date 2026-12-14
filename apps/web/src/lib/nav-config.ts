/**
 * D169：导航站外观配置的单一口径——表单缺省值、缺省补齐、脏判定共用这一份
 * （预填 / 「已保存」置灰 / 请求体三处同一次求值，不再各写一遍缺省）。
 * 服务端渲染缺省（views/nav.ts：`!== false` 默认开、枚举 `??` 缺省）与此保持一致。
 */
import { type NavScopeMode, type NavSiteConfig, type NavSiteScope } from './api'

export type NavCard = { title: string; url: string; desc?: string; favicon?: string }

export interface NavConfigForm {
    themeColor: string
    themeMode: 'system' | 'light' | 'dark'
    showSummary: boolean
    snapshotBadge: boolean
    watermark: boolean
    customCards: NavCard[]
    groupSort: 'natural' | 'alpha' | 'click'
    itemSort: 'alpha' | 'click' | 'added'
    showTopCards: boolean
    searchEngine: 'bing' | 'baidu' | 'google' | 'duckduckgo'
    semanticSearch: boolean
    showClock: boolean
}

export const DEFAULT_NAV_CONFIG: Readonly<NavConfigForm> = {
    themeColor: '#4f46e5',
    themeMode: 'system',
    showSummary: true,
    snapshotBadge: true,
    watermark: true,
    customCards: [],
    groupSort: 'natural',
    itemSort: 'alpha',
    showTopCards: true,
    searchEngine: 'bing',
    semanticSearch: false,
    showClock: true,
}

/** 缺省配置的新副本（作 state 初值；不共享同一个对象/数组） */
export function defaultNavConfig(): NavConfigForm {
    return normalizeNavConfig()
}

/** 站点已存配置 → 表单值（缺键补缺省） */
export function normalizeNavConfig(cfg?: NavSiteConfig | null): NavConfigForm {
    return {
        themeColor: cfg?.themeColor ?? DEFAULT_NAV_CONFIG.themeColor,
        themeMode: cfg?.themeMode ?? 'system',
        showSummary: cfg?.showSummary !== false,
        snapshotBadge: cfg?.snapshotBadge !== false,
        watermark: cfg?.watermark !== false,
        customCards: cfg?.customCards ?? [],
        groupSort: cfg?.groupSort ?? 'natural',
        itemSort: cfg?.itemSort ?? 'alpha',
        showTopCards: cfg?.showTopCards !== false,
        searchEngine: cfg?.searchEngine ?? 'bing',
        semanticSearch: cfg?.semanticSearch === true,
        showClock: cfg?.showClock !== false,
    }
}

/** 两份表单值是否有差异（自定义卡片按内容比较） */
export function navConfigDiffers(a: NavConfigForm, b: NavConfigForm): boolean {
    return (Object.keys(DEFAULT_NAV_CONFIG) as Array<keyof NavConfigForm>).some(k =>
        k === 'customCards' ? JSON.stringify(a.customCards) !== JSON.stringify(b.customCards) : a[k] !== b[k],
    )
}

/** 「高级设置」折叠区里的键（主题色 / 明暗在基础区，不计入） */
const ADVANCED_KEYS: ReadonlyArray<keyof NavConfigForm> = [
    'showSummary',
    'snapshotBadge',
    'watermark',
    'customCards',
    'groupSort',
    'itemSort',
    'showTopCards',
    'searchEngine',
    'semanticSearch',
    'showClock',
]

/** 高级区里偏离缺省的项数——折叠标题上的「已调整 N 项」，回答「里面有没有我改过的东西」 */
export function countNonDefault(cfg: NavConfigForm): number {
    return ADVANCED_KEYS.filter(k =>
        k === 'customCards' ? cfg.customCards.length > 0 : cfg[k] !== DEFAULT_NAV_CONFIG[k],
    ).length
}

// ---------- D170：公开范围 ----------

/** 表单里的公开范围：folderIds 只在指定目录模式有意义，excludeFolderIds 只在全部目录模式有意义 */
export interface NavScopeForm {
    mode: NavScopeMode
    folderIds: Set<string>
    excludeFolderIds: Set<string>
}

/** 没有站点时的范围：全部目录（D170 默认——不再让用户在上百个目录里逐个挑） */
export function defaultNavScope(): NavScopeForm {
    return { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set() }
}

/**
 * 站点已存范围 → 表单值。指定目录但一个都没选 = 从没定过范围 → 按「全部目录」呈现（D170 默认）；
 * 指定目录且有选择 = 存量站点的原范围，原样保留。每个模式只带回自己那一份集合。
 */
export function scopeOf(scope: NavSiteScope | undefined): NavScopeForm {
    const excludeFolderIds = new Set(scope?.excludeFolderIds ?? [])
    if (scope?.mode === 'all') return { mode: 'all', folderIds: new Set(), excludeFolderIds }
    const folderIds = new Set(scope?.folderIds ?? [])
    if (folderIds.size === 0 && (scope?.bookmarkIds?.length ?? 0) === 0) {
        return { mode: 'all', folderIds: new Set(), excludeFolderIds: new Set() }
    }
    return { mode: 'custom', folderIds, excludeFolderIds: new Set() }
}

function sameIdSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
    return a.size === b.size && [...a].every(id => b.has(id))
}

/**
 * 两份范围是否相同（集合顺序无关）——脏判定与「是否走发布」共用。
 * 每个模式只看自己在用的那份集合：切换模式时另一份集合保留在表单里（方便切回来），不参与比较。
 */
export function sameScope(a: NavScopeForm, b: NavScopeForm): boolean {
    if (a.mode !== b.mode) return false
    return a.mode === 'all'
        ? sameIdSet(a.excludeFolderIds, b.excludeFolderIds)
        : sameIdSet(a.folderIds, b.folderIds)
}

/** 发布 / 预览请求体里的范围字段（两处共用，预览的数才对得上发布结果） */
export function scopeBody(scope: NavScopeForm): { scopeMode: NavScopeMode; folderIds?: string[]; excludeFolderIds?: string[] } {
    return scope.mode === 'all'
        ? { scopeMode: 'all', excludeFolderIds: [...scope.excludeFolderIds] }
        : { scopeMode: 'custom', folderIds: [...scope.folderIds] }
}

/** 范围的稳定键（只含当前模式在用的集合，顺序无关）——预览防抖的依赖 */
export function scopeKey(scope: NavScopeForm): string {
    const ids = scope.mode === 'all' ? scope.excludeFolderIds : scope.folderIds
    return `${scope.mode}|${[...ids].sort().join(',')}`
}
