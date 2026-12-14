/**
 * D169：导航站外观配置的单一口径——表单缺省值、缺省补齐、脏判定共用这一份
 * （预填 / 「已保存」置灰 / 请求体三处同一次求值，不再各写一遍缺省）。
 * 服务端渲染缺省（views/nav.ts：`!== false` 默认开、枚举 `??` 缺省）与此保持一致。
 */
import type { NavSiteConfig } from './api'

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

/** 公开目录集合比较（顺序无关） */
export function sameFolderIds(selected: ReadonlySet<string>, saved: readonly string[]): boolean {
    return selected.size === saved.length && saved.every(id => selected.has(id))
}
