/**
 * 导航站生成与公开渲染（F4：4 套模板 + 页脚水印 + 密码访问）。
 * D164 改版（参考主流导航站的版式语法，见 docs/功能设计文档/导航站改版设计.md）：
 * 两档卡片粒度（常用行）/ 锚点导航条 / 排序配置 / 开关全模板生效 + 📸 真值 /
 * 递归发布在 store.navSiteItems / 多引擎外搜 + 客户端即时过滤 / 语义融合（路由层）/
 * 点击上报脚本 / 主题三态 + themeColor 白名单收口。
 */
import { isHttpUrl, compareFolderNames } from '@mf/shared'
import type { NavScope, Store } from '../db/store'

export interface NavItem {
    /** D164：书签 id（点击上报 data-bid 与语义融合回查用；customCards 无 id） */
    id?: string
    title: string
    url: string
    favicon: string | null
    dead?: boolean
    summary?: string | null
    /** D30 站点化三类（投影标注；null = 未分析） */
    siteType?: string | null
    /** 失效≠丢失：公开/私有导航卡上仅显示「📸 有快照」状态标识（红线④） */
    hasSnapshot?: boolean
    /** D136：应用内点击数与添加时间（常用/最近添加诚实标签的数据源；不渲染进 HTML） */
    clicks?: number
    addedAt?: string
}

export type NavTemplate = 'grid' | 'list' | 'cards' | 'home'
export const NAV_TEMPLATES: NavTemplate[] = ['grid', 'list', 'cards', 'home']

// ---------- D164 常数（常数即决策） ----------

/** 常用行条数：与 home 模板现状一致；可配不在范围（导航站改版设计 §6） */
export const NAV_TOP_N = 8
/** 区块数达到该值才渲染锚点条：少于 6 组的页面锚点是噪音 */
export const NAV_ANCHOR_MIN_GROUPS = 6
/** 站内搜索结果上限（页面可读性；由 routes 内联 50 收口命名） */
export const NAV_SEARCH_RESULT_MAX = 50
/** 公开语义搜索的查询词上限（导航查询词不需要长文；限制出网载荷） */
export const NAV_SEMANTIC_QUERY_MAX = 120
/** 主题色白名单：esc() 只转义字符不过滤 CSS 结构，任意字串注入 <style> 是注入面 */
export const NAV_THEME_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** 外搜引擎清单（iTab 式切换但不贪多：4 引擎；清单是产品决策，命名可审计） */
export const NAV_SEARCH_ENGINES = {
    bing: { name: '必应', url: 'https://www.bing.com/search?q=' },
    baidu: { name: '百度', url: 'https://www.baidu.com/s?wd=' },
    google: { name: 'Google', url: 'https://www.google.com/search?q=' },
    duckduckgo: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/?q=' },
} as const
export type NavSearchEngine = keyof typeof NAV_SEARCH_ENGINES

export type NavThemeMode = 'system' | 'light' | 'dark'
export type NavGroupSort = 'natural' | 'alpha' | 'click'
export type NavItemSort = 'alpha' | 'click' | 'added'

/** nav_site.config（D164 扩展键见 导航站改版设计 §2；PATCH 侧按枚举校验，未知键忽略向前兼容 F4.9） */
export interface NavSiteConfig {
    themeColor?: string
    themeMode?: NavThemeMode
    showSummary?: boolean
    snapshotBadge?: boolean
    watermark?: boolean
    customCards?: Array<{ title: string; url: string; desc?: string; favicon?: string }>
    groupSort?: NavGroupSort
    itemSort?: NavItemSort
    showTopCards?: boolean
    searchEngine?: NavSearchEngine
    semanticSearch?: boolean
    showClock?: boolean
}

export interface NavData {
    title: string
    slug?: string
    groups: Array<{ name: string; items: NavItem[] }>
}

// ---------- 排序（D164 A3：组序/组内序配置化，装配层统一应用，模板零改动） ----------

/** alpha 口径：拼音字典序（不带 numeric——「按名称排」的朴素语义，与 natural 的数值序区分） */
const ALPHA_COLLATOR = new Intl.Collator('zh', { sensitivity: 'base' })

function sortItems(items: NavItem[], itemSort: NavItemSort): NavItem[] {
    const arr = [...items]
    if (itemSort === 'click') {
        arr.sort((a, b) => (b.clicks ?? 0) - (a.clicks ?? 0) || (b.addedAt ?? '').localeCompare(a.addedAt ?? ''))
    } else if (itemSort === 'added') {
        arr.sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? ''))
    } else {
        arr.sort((a, b) => ALPHA_COLLATOR.compare(a.title, b.title))
    }
    return arr
}

function sortGroups(
    groups: NavData['groups'],
    groupSort: NavGroupSort,
    itemSort: NavItemSort,
): NavData['groups'] {
    const groupClicks = (g: { items: NavItem[] }): number => g.items.reduce((s, it) => s + (it.clicks ?? 0), 0)
    const sorted = groups.map(g => ({ name: g.name, items: sortItems(g.items, itemSort) }))
    if (groupSort === 'click') {
        // 点击求和降序；并列（含全零）落 D111 自然序
        sorted.sort((a, b) => groupClicks(b) - groupClicks(a) || compareFolderNames(a, b))
    } else if (groupSort === 'alpha') {
        sorted.sort((a, b) => ALPHA_COLLATOR.compare(a.name, b.name))
    } else {
        sorted.sort(compareFolderNames)
    }
    return sorted
}

/** 范围求值条目的公共形状（store.navSiteItems / store.navItemsInScope；公开装配与 D171 预览共用） */
export interface NavSourceItem {
    id: string
    folder_id: string
    title: string
    url_raw: string
    favicon_url: string | null
    dead: boolean
    summary: string | null
    site_type: string | null
    has_snapshot: boolean
    added_at: string
}

/**
 * 公开数据的装配（分组 / 点击计数 / 排序）——navData（已发布站点）与 navDataInScope（D171 预览）
 * 共用这一份，预览和发布才不会长成两套口径。
 */
function assembleNavData(store: Store, items: readonly NavSourceItem[], title: string, cfg: NavSiteConfig): NavData {
    const folders = new Map(store.listFolders().map(f => [f.id, f]))
    // D136：接真实点击计数（D132 跨面计数同源）——「常用」不再拿前 8 条冒充
    const clicks = items.length > 0 ? store.bookmarkClickCounts(items.map(i => i.id)) : new Map<string, number>()
    const groups = new Map<string, NavItem[]>()
    for (const it of items) {
        const name = folders.get(it.folder_id)?.name ?? '未整理'
        const arr = groups.get(name) ?? []
        arr.push({
            id: it.id,
            title: it.title,
            url: it.url_raw,
            favicon: it.favicon_url,
            dead: it.dead,
            summary: it.summary,
            siteType: it.site_type,
            hasSnapshot: it.has_snapshot,
            clicks: clicks.get(it.id) ?? 0,
            addedAt: it.added_at,
        })
        groups.set(name, arr)
    }
    return {
        title,
        groups: sortGroups(
            [...groups.entries()].filter(([, items]) => items.length > 0).map(([name, items]) => ({ name, items })),
            cfg.groupSort ?? 'natural',
            cfg.itemSort ?? 'alpha',
        ),
    }
}

/**
 * DEV-01：公开导航数据只来自该站点已发布的范围（store.navSiteItems 已过滤
 * 私密/软归档/归档态，仅元数据 + L1 摘要；D164 起目录选择递归子树；
 * D170 起范围可为「全部目录减去不公开的目录」，收纳盒与「私人收藏」固定不公开）。
 * 不提供绕过站点范围的渲染入口。排序消费站点 config（缺省 natural/alpha）。
 */
export function navData(store: Store, slug: string, titleOverride?: string, cfg: NavSiteConfig = {}): NavData {
    return { ...assembleNavData(store, store.navSiteItems(slug), titleOverride ?? '我的导航', cfg), slug }
}

/**
 * D171：发布前预览的数据装配——与 navData 同一份分组 / 排序 / 点击计数实现，条目来自范围求值
 * （表单现值）而非已存发布集合。slug 仅作渲染上下文（搜索框、锚点条与发布页同形）。
 */
export function navDataInScope(
    store: Store,
    scope: NavScope,
    slug: string,
    title: string,
    cfg: NavSiteConfig = {},
): NavData {
    return { ...assembleNavData(store, store.navItemsInScope(scope), title, cfg), slug }
}

const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function safeHost(url: string): string {
    try {
        return new URL(url).host
    } catch {
        return ''
    }
}

const BASE_CSS = `
  :root { --bg: #f7f7f8; --card: #fff; --text: #222; --muted: #888; --border: #e5e5e8; --accent: #4f6ef7; }
  :root[data-theme="dark"] { --bg: #161618; --card: #222225; --text: #eee; --muted: #999; --border: #333; }
  @media (prefers-color-scheme: dark) {
    :root[data-theme="system"] { --bg: #161618; --card: #222225; --text: #eee; --muted: #999; --border: #333; }
  }
  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body { margin: 0 auto; max-width: 1080px; padding: 24px; background: var(--bg); color: var(--text);
         font: 14px/1.5 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; }
  header form { display: flex; gap: 8px; margin-bottom: 20px; }
  header input { flex: 1; padding: 12px 16px; border-radius: 12px; border: 1px solid var(--border);
                 background: var(--card); color: var(--text); font-size: 15px; outline: none; }
  header select { padding: 0 6px; border-radius: 12px; border: 1px solid var(--border);
                  background: var(--card); color: var(--text); outline: none; }
  header button { padding: 0 20px; border-radius: 12px; border: none; background: var(--accent); color: #fff; cursor: pointer; }
  /* D164 A2 锚点导航条（sticky；无 JS 降级为纯锚点跳转） */
  .anchors { position: sticky; top: 0; z-index: 10; display: flex; gap: 6px; overflow-x: auto;
             padding: 8px 2px; margin: -6px 0 10px; background: var(--bg); }
  .anchors a { flex: 0 0 auto; padding: 3px 10px; border-radius: 999px; background: var(--card);
               border: 1px solid var(--border); color: var(--muted); font-size: 12px;
               text-decoration: none; white-space: nowrap; }
  .anchors a.on { background: var(--accent); border-color: var(--accent); color: #fff; }
  section.group { scroll-margin-top: 52px; }
  .group h2 { font-size: 15px; color: var(--muted); margin: 20px 0 10px; }
  footer { margin-top: 32px; text-align: center; color: var(--muted); font-size: 12px; }
  footer a { color: var(--muted); }
  #noresult { display: none; text-align: center; color: var(--muted); padding: 24px 0; }
  /* D164 A4 共享渲染层：失效态与 📸 徽章样式跨模板一份实现 */
  .card.dead { opacity: .55; border-style: dashed; }
  .snapflag { font-size: 10px; color: var(--accent); border: 1px solid var(--accent);
              border-radius: 4px; padding: 0 4px; margin-right: 4px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(120px, 1fr)); gap: 10px; }
  .tiles.wide { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); }
  .tiles .card { display: flex; align-items: center; gap: 8px; padding: 12px; background: var(--card);
                 border: 1px solid var(--border); border-radius: 12px; text-decoration: none;
                 color: var(--text); transition: transform .1s; overflow: hidden; }
  .tiles .card:hover { transform: translateY(-2px); }
  .tiles .card > span:last-child { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .favicon img { width: 18px; height: 18px; border-radius: 4px; }
`

/** 📸 徽章（A4 真值：dead && hasSnapshot && snapshotBadge；此前只看 dead 是假徽章） */
function snapBadge(it: NavItem, cfg: NavSiteConfig): string {
    return it.dead && it.hasSnapshot === true && cfg.snapshotBadge !== false
        ? '<span class="snapflag">📸 有快照</span>'
        : ''
}

function faviconImg(it: NavItem): string {
    return it.favicon ? `<img src="${esc(it.favicon)}" alt="" onerror="this.remove()">` : ''
}

/** D164 A1 两档粒度：常用行（真实点击 Top N；零点击诚实标「最近添加」，D136 语义推广到全部卡片模板） */
function topRow(allItems: NavItem[], cfg: NavSiteConfig): { label: string; items: NavItem[] } | null {
    if (cfg.showTopCards === false) return null
    const clicked = allItems.filter(it => (it.clicks ?? 0) > 0)
    const basis: 'clicks' | 'recent' = clicked.length > 0 ? 'clicks' : 'recent'
    const items =
        basis === 'clicks'
            ? [...clicked].sort((a, b) => (b.clicks ?? 0) - (a.clicks ?? 0)).slice(0, NAV_TOP_N)
            : [...allItems].sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? '')).slice(0, NAV_TOP_N)
    return { label: basis === 'clicks' ? '常用' : '最近添加', items }
}

/** 常用行 / home 分组共用的小磁贴区块（id 供锚点条跳转；seq 从 0 起与锚点 chip 对应） */
function tilesSection(seq: number, label: string, items: NavItem[], cfg: NavSiteConfig, wide = false): string {
    return `
    <section class="group" id="g${seq}"><h2>${esc(label)}</h2>
      <div class="tiles${wide ? ' wide' : ''}">${items
          .map(
              it => `
        <a class="card${it.dead ? ' dead' : ''}" href="${esc(it.url)}" ${
              it.dead ? 'data-dead="1" title="原页已失效"' : ''
          }${it.id ? ` data-bid="${esc(it.id)}"` : ''}>
          <span class="favicon">${faviconImg(it)}</span>
          <span>${snapBadge(it, cfg)}${esc(it.title)}</span></a>`,
          )
          .join('')}
      </div>
    </section>`
}

/** 模板主体（F4.2：grid 经典宫格 / list 极简清单 / cards 卡片瀑布流 / home 个人主页） */
function templateBody(
    data: { title: string; groups: Array<{ name: string; items: NavItem[] }> },
    template: NavTemplate,
    config?: NavSiteConfig,
): string {
    const cfg: NavSiteConfig = config ?? {}
    const allItems = data.groups.flatMap(g => g.items)
    const top = topRow(allItems, cfg)
    // 锚点序号：常用行占 g0（存在时），分组从 g1 起
    let seq = 0

    if (template === 'list') {
        return `<main id="main">${data.groups
            .map(g => {
                const id = `g${seq++}`
                return `
    <section class="group" id="${id}"><h2>${esc(g.name)}</h2>
      <ul style="list-style:none;padding:0;margin:0">
        ${g.items
            .map(
                it =>
                    `<li style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding:8px 4px">
               <a href="${esc(it.url)}" ${it.id ? `data-bid="${esc(it.id)}"` : ''} style="color:var(--text);text-decoration:none">${
                        it.dead ? '☠ ' : ''
                    }${esc(it.title)}${it.dead && it.hasSnapshot && cfg.snapshotBadge !== false ? ' <span class="snapflag">📸</span>' : ''}</a>
               <span style="color:var(--muted);font-size:12px">${esc(safeHost(it.url))}</span></li>`,
            )
            .join('')}
      </ul>
    </section>`
            })
            .join('\n')}</main>`
    }

    if (template === 'cards') {
        return `<main id="main">${data.groups
            .map(g => {
                const id = `g${seq++}`
                const showSummary = cfg.showSummary !== false
                return `
    <section class="group" id="${id}"><h2>${esc(g.name)}</h2>
      <div class="cards">
        ${g.items
            .map(
                it => `
        <a class="card${it.dead ? ' dead' : ''}" href="${esc(it.url)}" ${
                    it.dead ? 'data-dead="1" title="原页已失效"' : ''
                }${it.id ? ` data-bid="${esc(it.id)}"` : ''}>
          <div style="display:flex;align-items:center;gap:8px"><span class="favicon">${faviconImg(it)}</span>
          <span class="label" style="font-weight:600">${snapBadge(it, cfg)}${esc(it.title)}</span></div>
          <div style="margin-top:6px;color:var(--muted);font-size:12px;min-height:16px">${esc(
              showSummary ? (it.summary ?? safeHost(it.url)) : safeHost(it.url),
          )}</div>
        </a>`,
            )
            .join('')}
      </div>
    </section>`
            })
            .join('\n')}</main>
    <style>
      .cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
      .cards .card { display: block; background: var(--card); border: 1px solid var(--border); border-radius: 12px;
                     padding: 14px; text-decoration: none; color: var(--text); height: 86px; overflow: hidden; transition: transform .1s; }
      .cards .card:hover { transform: translateY(-2px); }
      .cards .favicon img { width: 16px; height: 16px; border-radius: 4px; }
    </style>`
    }

    if (template === 'home') {
        const topBlock = top ? tilesSection(seq++, top.label, top.items, cfg) : ''
        // D164 D2：日期时钟（纯客户端零出网）；关闭时连脚本一起不渲染
        const clockScript =
            cfg.showClock !== false
                ? `
      const clockEl = document.getElementById('navclock');
      if (clockEl) {
        const tick = () => {
          const d = new Date();
          const week = '日一二三四五六'[d.getDay()];
          const pad = n => String(n).padStart(2, '0');
          clockEl.textContent = d.getMonth() + 1 + '月' + d.getDate() + '日 星期' + week + ' · ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
        };
        tick();
        setInterval(tick, 30000);
      }`
                : ''
        return `<main id="main">
    <div style="text-align:center;margin:8px 0 24px">
      <div id="greet" style="font-size:22px;font-weight:600"></div>
      ${cfg.showClock !== false ? '<div id="navclock" style="color:var(--muted);margin-top:4px"></div>' : ''}
      <div style="color:var(--muted);margin-top:4px">今天也始于你的收藏 ✦</div>
    </div>
    ${topBlock}
    ${data.groups.map(g => tilesSection(seq++, g.name, g.items, cfg, true)).join('\n')}
    </main>
    <script>
      const h = new Date().getHours();
      document.getElementById('greet').textContent =
        h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';${clockScript}
    </script>`
    }

    // grid（经典宫格，默认；站点卡 = 图标 + 标题 + 两行 L1 摘要 + 📸 有快照标识）
    const showSummary = cfg.showSummary !== false
    const topBlock = top ? tilesSection(seq++, top.label, top.items, cfg) : ''
    return `<main id="main">${topBlock}${data.groups
        .map(g => {
            const id = `g${seq++}`
            return `
    <section class="group" id="${id}">
      <h2>${esc(g.name)}</h2>
      <div class="grid">
        ${g.items
            .map(
                it => `
        <a class="card${it.dead ? ' dead' : ''}" href="${esc(it.url)}" ${
                    it.dead ? 'data-dead="1" title="原页已失效"' : ''
                }${it.id ? ` data-bid="${esc(it.id)}"` : ''}>
          <span class="favicon">${faviconImg(it)}</span>
          <span class="meta"><span class="label">${snapBadge(it, cfg)}${esc(it.title)}</span>${
                    showSummary && it.summary
                        ? `<span class="desc">${esc(it.summary)}</span>`
                        : `<span class="desc dim">${esc(safeHost(it.url))}</span>`
                }</span>
        </a>`,
            )
            .join('')}
      </div>
    </section>`
        })
        .join('\n')}</main>
    <style>
      .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; }
      .card { display: flex; align-items: flex-start; gap: 8px; padding: 12px; background: var(--card);
              border: 1px solid var(--border); border-radius: 12px; text-decoration: none; color: var(--text);
              transition: transform .1s; overflow: hidden; }
      .card:hover { transform: translateY(-2px); }
      .card .favicon img { margin-top: 2px; }
      .card .meta { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
      .card .label { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .card .desc { color: var(--muted); font-size: 11.5px; line-height: 1.45; display: -webkit-box;
                    -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .card .desc.dim { opacity: .7; }
    </style>`
}

/** D164 A2：锚点导航条（区块数达阈值才渲染；sticky chips + 滚动高亮脚本在页尾统一注入） */
function anchorBar(names: string[], startIndex: number): string {
    return `<nav class="anchors" aria-label="分组导航">${names
        .map((n, i) => `<a href="#g${startIndex + i}">${esc(n)}</a>`)
        .join('')}</nav>`
}

export function renderNavHtml(
    data: NavData,
    opts: {
        watermark: boolean
        template?: NavTemplate
        /** 原型 13 + D164：主题色/明暗三态/显示选项/排序/搜索/自定义卡（store.getNavSiteConfig） */
        config?: NavSiteConfig
    },
): string {
    const template = opts.template ?? 'grid'
    const cfg: NavSiteConfig = opts.config ?? {}
    const themeColor = cfg.themeColor && NAV_THEME_COLOR_RE.test(cfg.themeColor) ? cfg.themeColor : null
    const themeMode = cfg.themeMode ?? 'system'
    // D134：公开渲染只允许 http(s) 链接（纵深防御：存量 config / 导入带入的非 http URL；
    // esc() 只转义字符不过滤 scheme，javascript: href 会原样进公开页）
    data = {
        ...data,
        groups: data.groups
            .map(g => ({ ...g, items: g.items.filter(it => isHttpUrl(it.url)) }))
            .filter(g => g.items.length > 0),
    }
    // 原型 13：自定义卡片（📌 常用组置顶）——唯一允许任意 URL 的手动例外（仍限 http(s)）；恒排第一不参与排序
    const custom = (cfg.customCards ?? []).filter(c => isHttpUrl(c.url))
    if (custom.length > 0) {
        data = {
            ...data,
            groups: [
                {
                    name: '📌 常用',
                    items: custom.map(c => ({
                        title: c.title,
                        url: c.url,
                        favicon: c.favicon ?? null,
                        summary: c.desc ?? null,
                    })),
                },
                ...data.groups,
            ],
        }
    }
    const allItems = data.groups.flatMap(g => g.items)
    const top = topRow(allItems, cfg)
    const anchorStart = top ? 1 : 0
    const sectionCount = (top ? 1 : 0) + data.groups.length
    const anchorsHtml =
        data.slug && sectionCount >= NAV_ANCHOR_MIN_GROUPS
            ? anchorBar(data.groups.map(g => g.name), anchorStart)
            : ''

    // DEV-01：搜索必须携带站点标识，只搜该站显式发布集合；无站点上下文不渲染搜索入口。
    // D164：form GET 无 JS 降级到服务端搜索页；引擎选择 + 即时过滤见页尾脚本
    const searchUi = data.slug
        ? `<header>
    <form id="navsearch" action="/s/${esc(data.slug)}/search" method="get" role="search">
      <input id="q" type="search" placeholder="过滤本站书签，或输入网址…" autocomplete="off" autofocus>
      <select id="engine" title="外部搜索引擎" aria-label="外部搜索引擎">${Object.entries(NAV_SEARCH_ENGINES)
          .map(
              ([key, e]) =>
                  `<option value="${key}"${key === (cfg.searchEngine ?? 'bing') ? ' selected' : ''}>${e.name}</option>`,
          )
          .join('')}</select>
      <button type="submit">搜索</button>
    </form>
  </header>`
        : ''
    const pageScripts = data.slug ? navPageScript(data.slug, cfg) : ''
    const emptyNote = data.slug ? '<div id="noresult">本站没有匹配的书签——回车用上方所选引擎搜索</div>' : ''
    return `<!doctype html>
<html lang="zh-CN" data-theme="${themeMode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(data.title)}</title>
<style>${themeColor ? BASE_CSS.replace('--accent: #4f6ef7', `--accent: ${themeColor}`) : BASE_CSS}</style>
</head>
<body>
  ${searchUi}
  ${anchorsHtml}
  ${templateBody(data, template, cfg)}
  ${emptyNote}
  ${opts.watermark ? '<footer>⚡ 由 <a href="https://github.com/easeyeah/my-favorites">my-favorites</a> 生成</footer>' : ''}
  ${pageScripts}
</body>
</html>`
}

/**
 * D164 页面脚本（单段内联，CSP unsafe-inline 现状）：
 * 即时过滤（零请求）/ Enter 语义（URL 跳转 → 有命中留页 → 零命中跳外搜引擎）/
 * 锚点滚动高亮 / 点击上报（sendBeacon，匿名只计数）。
 */
function navPageScript(slug: string, cfg: NavSiteConfig): string {
    const engines = JSON.stringify(Object.fromEntries(Object.entries(NAV_SEARCH_ENGINES).map(([k, e]) => [k, e.url])))
    return `<script>
  (function () {
    var q = document.getElementById('q');
    var form = document.getElementById('navsearch');
    var engineSel = document.getElementById('engine');
    var ENGINE_URLS = ${engines};
    if (!q || !form) return;
    var cards = Array.prototype.slice.call(document.querySelectorAll('main a[data-bid], main a.card, main .group li a'));
    cards.forEach(function (a) {
      a.setAttribute('data-key', ((a.textContent || '') + ' ' + (a.getAttribute('href') || '')).toLowerCase());
    });
    var groups = Array.prototype.slice.call(document.querySelectorAll('main .group'));
    var chips = Array.prototype.slice.call(document.querySelectorAll('.anchors a'));
    var emptyEl = document.getElementById('noresult');
    var visibleCount = cards.length;
    function filter() {
      var v = q.value.trim().toLowerCase();
      visibleCount = 0;
      groups.forEach(function (g) {
        var n = 0;
        g.querySelectorAll('a[data-key]').forEach(function (a) {
          var hit = !v || a.getAttribute('data-key').indexOf(v) !== -1;
          a.style.display = hit ? '' : 'none';
          if (hit) n++;
        });
        g.style.display = n ? '' : 'none';
        visibleCount += n;
      });
      var si = v ? 0 : -1;
      chips.forEach(function (chip) {
        var sec = document.getElementById(chip.getAttribute('href').slice(1));
        chip.style.display = sec && sec.style.display !== 'none' ? '' : 'none';
      });
      if (emptyEl) emptyEl.style.display = v && visibleCount === 0 ? '' : 'none';
    }
    q.addEventListener('input', filter);
    q.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { q.value = ''; filter(); }
    });
    form.addEventListener('submit', function (e) {
      var v = q.value.trim();
      if (!v) { e.preventDefault(); return; }
      if (/^https?:\\/\\//.test(v)) { e.preventDefault(); location.href = v; return; }
      filter();
      if (visibleCount > 0) { e.preventDefault(); return; } // 即时过滤即结果，留在本页
      e.preventDefault();
      var eng = ENGINE_URLS[engineSel.value] || ENGINE_URLS.bing;
      location.href = eng + encodeURIComponent(v);
    });
    {
      // 「当前组」= 顶栏下第一个越线（top ≤ 阈值）的区块；已滚到底则高亮最后一组
      // （页底最后一组永远到不了顶带，IO 中带判定会丢高亮——scroll 确定性计算无此边缘）
      var SECTOR_TOP = 90;
      var updateActive = function () {
        var active = null;
        groups.forEach(function (g) {
          if (g.getBoundingClientRect().top <= SECTOR_TOP) active = g;
        });
        if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2 && groups.length) {
          active = groups[groups.length - 1];
        }
        chips.forEach(function (chip) {
          chip.classList.toggle('on', !!active && chip.getAttribute('href') === '#' + active.id);
        });
      };
      window.addEventListener('scroll', updateActive, { passive: true });
      updateActive();
      chips.forEach(function (chip) {
        chip.addEventListener('click', function () {
          chips.forEach(function (c) { c.classList.toggle('on', c === chip); });
        });
      });
    }
    document.querySelectorAll('a[data-bid]').forEach(function (a) {
      a.addEventListener('click', function () {
        try {
          var payload = JSON.stringify({ bookmarkId: a.getAttribute('data-bid') });
          if (navigator.sendBeacon) {
            navigator.sendBeacon('/s/${esc(slug)}/click', new Blob([payload], { type: 'text/plain' }));
          } else {
            fetch('/s/${esc(slug)}/click', { method: 'POST', body: payload, keepalive: true });
          }
        } catch (e) { /* 点击上报是增强，失败不打扰导航 */ }
      });
    });
  })();
</script>`
}

/** 密码访问页（F4.4；DEV-01：改为 POST 验证，密码不进查询参数） */
export function renderPasswordPage(title: string, slug: string, error = false): string {
    return `<!doctype html>
<html lang="zh-CN" data-theme="system"><head><meta charset="utf-8"><title>${esc(title)} · 访问验证</title>
<style>${BASE_CSS}
  .box { max-width: 360px; margin: 15vh auto; background: var(--card); border: 1px solid var(--border);
         border-radius: 16px; padding: 32px; text-align: center; }
  input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid var(--border);
          background: var(--bg); color: var(--text); margin: 16px 0; outline: none; }
  button { padding: 10px 24px; border-radius: 10px; border: none; background: var(--accent); color: #fff; cursor: pointer; }
  .err { color: #e5484d; font-size: 13px; }
</style></head>
<body><div class="box"><h2 style="margin:0">${esc(title)}</h2><p style="color:var(--muted)">此导航站已开启访问验证</p>
<form method="post" action="/s/${esc(slug)}/auth">
<input name="password" type="password" placeholder="访问密码" autofocus required>
${error ? '<p class="err">密码不正确，或尝试过于频繁，请稍后再试</p>' : ''}
<button>进入</button></form>
</div><footer>⚡ 由 my-favorites 生成</footer></body></html>`
}

/** DEV-01：未发布站点占位页（存量站点升级后待管理员确认发布范围） */
export function renderUnpublishedPage(title: string): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(title)}</title></head>
<body style="font:15px/1.6 -apple-system,sans-serif;max-width:480px;margin:20vh auto;padding:0 24px;color:#333">
<h2>该站点暂未发布</h2><p>导航站升级后需要在管理台重新确认发布范围（书签/目录选择）后才会对外可见。这是 v0.4 的安全变更：公开内容不再默认全库。</p>
</body></html>`
}
