/**
 * 导航站生成与公开渲染（F4：8 套模板 + 页脚水印 + 密码访问）。
 * D164 改版（参考主流导航站的版式语法，见 docs/功能设计文档/导航站改版设计.md）：
 * 两档卡片粒度（常用行）/ 锚点导航条 / 排序配置 / 开关全模板生效 + 📸 真值 /
 * 递归发布在 store.navSiteItems / 多引擎外搜 + 客户端即时过滤 / 语义融合（路由层）/
 * 点击上报脚本 / 主题三态 + themeColor 白名单收口。
 */
import { PRODUCT_NAME, navTemplates, type NavTemplate, inlineIcon, isHttpUrl, navFolders, compareFolderNames } from '@mf/shared'
import { coast, journal, orbit, meadow } from './nav-art'
import { layoutStyles } from './nav-layouts'
import { landscape } from './nav-landscape'
import { directoryScript, directoryStyle, NAV_ROOT_LIMIT } from './nav-directory'
import { frontStyle } from './nav-front-style'
import { navStyle } from './nav-style'
import type { NavScope, Store, NavItem as NavSourceItem } from '../db/store'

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

export type { NavTemplate }
export const NAV_TEMPLATES: NavTemplate[] = navTemplates.map(t => t.id)

// ---------- D164 常数（常数即决策） ----------

/** 常用行条数：与 home 模板现状一致；可配不在范围（导航站改版设计 §6） */
export const NAV_TOP_N = 8
/** 看板并排展示多个分类，首屏限制每组高度，展开或搜索时展示其余内容。 */
export const NAV_BOARD_VISIBLE = 6
/** D62 与管理台一致，装饰图片最多占两个并发请求。 */
export const NAV_ICON_CONCURRENCY = 2
/** 慢图标不长期占用队列，沿用 favicon 的 12 秒整体预算。 */
export const NAV_ICON_TIMEOUT_MS = 12_000
/** 经典宫格达到该区块数才为侧栏预留空间 */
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
    groups: Array<{ name: string; items: NavItem[]; folderId?: string; parentId?: string | null; total?: number }>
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

/**
 * 公开数据的装配（分组 / 点击计数 / 排序）——navData（已发布站点）与 navDataInScope（D171 预览）
 * 共用这一份，预览和发布才不会长成两套口径。
 */
function assembleNavData(store: Store, scope: NavScope, title: string, cfg: NavSiteConfig): NavData {
    const items: NavSourceItem[] = store.navItemsInScope(scope).filter(it => isHttpUrl(it.url_raw))
    const clicks = items.length ? store.bookmarkClickCounts(items.map(i => i.id)) : new Map<string, number>()
    const groups = navFolders(store.listFolders(), items, scope, (a, b) => {
        if (cfg.groupSort === 'click') return b.clicks - a.clicks || compareFolderNames(a, b)
        return cfg.groupSort === 'alpha' ? ALPHA_COLLATOR.compare(a.name, b.name) : compareFolderNames(a, b)
    }, it => clicks.get(it.id) ?? 0)
    return {
        title,
        groups: groups.map(({ folderId, parentId, name, total, items }) => ({
            folderId, parentId, name, total,
            items: sortItems(items.map(it => ({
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
            })), cfg.itemSort ?? 'alpha'),
        })),
    }
}

/**
 * DEV-01：公开导航数据只来自该站点已发布的范围（store.navItemsInScope 已过滤
 * 私密/软归档/归档态，仅元数据 + L1 摘要；D164 起目录选择递归子树；
 * D170 起范围可为「全部目录减去不公开的目录」，收纳盒与「私人收藏」固定不公开）。
 * 不提供绕过站点范围的渲染入口。排序消费站点 config（缺省 natural/alpha）。
 */
export function navData(store: Store, slug: string, titleOverride?: string, cfg: NavSiteConfig = {}): NavData {
    return { ...assembleNavData(store, store.navSiteScope(slug), titleOverride ?? '我的导航', cfg), slug }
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
    return { ...assembleNavData(store, scope, title, cfg), slug }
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

/** 📸 徽章（A4 真值：dead && hasSnapshot && snapshotBadge；此前只看 dead 是假徽章） */
function snapBadge(it: NavItem, cfg: NavSiteConfig): string {
    return it.dead && it.hasSnapshot === true && cfg.snapshotBadge !== false
        ? `<span class="snapflag">${inlineIcon('camera')} 有快照</span>`
        : ''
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

/** 同域名共用底色。图片加载失败或缺失时仍有稳定的首字标记。 */
function iconFor(it: NavItem, host: string): string {
    let hue = 0
    for (const ch of host) hue = (hue * 31 + ch.charCodeAt(0)) % 360
    const letter = Array.from(host.replace(/^www\./, '') || it.title)[0] ?? ''
    const img = it.favicon && (isHttpUrl(it.favicon) || /^data:image\//i.test(it.favicon))
        ? `<img hidden decoding="async" referrerpolicy="no-referrer" data-src="${esc(it.favicon)}" alt="">`
        : ''
    return `<span class="favicon" aria-hidden="true" style="--h:${hue}" data-letter="${esc(letter.toUpperCase())}">${img}</span>`
}

function card(it: NavItem, layout: NavTemplate | 'tiles', cfg: NavSiteConfig): string {
    const host = safeHost(it.url)
    const title = esc(it.title || host)
    const label = snapBadge(it, cfg) + title
    const summary = layout !== 'list' && cfg.showSummary !== false && typeof it.summary === 'string' && it.summary.trim()
    const tooltip = layout === 'cards' ? title + ' · ' + esc(summary || host) : title
    const body = layout === 'tiles' || layout === 'home' || layout === 'orbit'
        ? `<span>${label}</span>`
        : `<span class="meta"><span class="label">${label}</span><span class="desc${summary ? '' : ' dim'}">${esc(summary || host)}</span></span>`
    return `<a class="card${it.dead ? ' dead' : ''}" href="${esc(it.url)}" ${it.dead ? 'data-dead="1" title="原页已失效"' : `title="${tooltip}"`}${it.id ? ` data-bid="${esc(it.id)}"` : ''}>${iconFor(it, host)}${body}</a>`
}

function categoryIcon(name: string) {
    if (/智能|模型|\bai\b/i.test(name)) return inlineIcon('spark')
    if (/学习|阅读|书|文档|教程/.test(name)) return inlineIcon('library')
    if (/效率|办公|工具/.test(name)) return inlineIcon('bolt')
    if (/摄影|图片|图库/.test(name)) return inlineIcon('camera')
    if (/开发|编程|技术/.test(name)) return inlineIcon('settings')
    if (/云|网络/.test(name)) return inlineIcon('cloud')
    if (/设计|灵感|创意/.test(name)) return inlineIcon('edit')
    return inlineIcon('folder')
}

function section(id: string, name: string, items: NavItem[], layout: NavTemplate | 'tiles', cfg: NavSiteConfig) {
    const list = layout === 'list'
    const tag = list ? 'ul' : 'div'
    const tiles = layout === 'tiles'
    const contents = items.map(item => {
        const link = card(item, layout, cfg)
        return list ? `<li>${link}</li>` : link
    }).join('')
    return `<section class="group" id="${id}"${tiles ? ' data-top' : ''}>
      <div class="heading">${tiles ? inlineIcon('bolt') : categoryIcon(name)}<h2>${esc(name)}</h2>${tiles ? '' : `<span class="count">${items.length}</span>`}</div>
      <${tag} class="${layout === 'home' ? 'tiles wide' : layout}">${contents}</${tag}>
    </section>`
}

function hero(slug: string, template: NavTemplate, cfg: NavSiteConfig, title: string) {
    const artwork = {
        coast, journal: journal + '<h1>' + esc(title) + '</h1>', orbit, board: '',
        grid: landscape, list: '', cards: '', home: '',
    }[template]
    const clock = cfg.showClock !== false
    const greeting = template === 'home'
        ? `<div id="greeting">${clock ? '<time id="navclock"></time>' : ''}<strong id="greet"></strong>${clock ? '<small id="navdate"></small>' : ''}</div>`
        : ''
    return `<div class="hero">${artwork}${greeting}
    <div class="switches" role="group" aria-label="搜索范围" hidden>
      <button data-mode="site" aria-pressed="true">站内搜索</button>
      <button data-mode="category" aria-pressed="false">找分类</button>
      <button data-mode="web" aria-pressed="false">搜网页</button>
    </div>
    <form id="navsearch" action="/s/${esc(slug)}/search" method="get" role="search">
      ${inlineIcon('search')}<input id="q" name="q" aria-label="搜索" type="search" placeholder="搜索站点或输入网址" autocomplete="off">
      <kbd>/</kbd>
      <select id="engine" title="外部搜索引擎" aria-label="外部搜索引擎">${Object.entries(NAV_SEARCH_ENGINES)
          .map(([key, e]) => `<option value="${key}"${key === (cfg.searchEngine ?? 'bing') ? ' selected' : ''}>${e.name}</option>`).join('')}</select>
      <button type="submit">搜索</button>
    </form>
  </div>`
}

const compass = `<svg aria-hidden="true" width="35" height="35" viewBox="0 0 36 36">
 <rect width="36" height="36" rx="11" fill="var(--accent)"/>
 <circle cx="18" cy="18" r="12" fill="none" stroke="white" stroke-width="1.5"/>
 <path d="M26 10l-5 11-11 5 5-11Z" fill="white"/><circle cx="18" cy="18" r="2" fill="var(--ink)"/></svg>`

export function renderNavHtml(
    data: NavData,
    opts: {
        watermark: boolean
        template?: NavTemplate
        /** 原型 13 + D164：主题色/明暗三态/显示选项/排序/搜索/自定义卡（store.getNavSiteConfig） */
        config?: NavSiteConfig
    },
): string {
    const template = opts.template && NAV_TEMPLATES.includes(opts.template) ? opts.template : 'grid'
    const cfg: NavSiteConfig = opts.config ?? {}
    const themeColor = cfg.themeColor && NAV_THEME_COLOR_RE.test(cfg.themeColor) ? cfg.themeColor : null
    const themeMode = cfg.themeMode === 'light' || cfg.themeMode === 'dark' ? cfg.themeMode : 'system'
    // D134：公开渲染只允许 http(s) 链接（纵深防御：存量 config / 导入带入的非 http URL；
    // esc() 只转义字符不过滤 scheme，javascript: href 会原样进公开页）
    data = {
        ...data,
        groups: data.groups
            .map(g => ({ ...g, items: g.items.filter(it => isHttpUrl(it.url)) }))
            .filter(g => g.items.length > 0 || !!g.total),
    }
    const grouped = !!data.slug && (data.groups.some(g => g.parentId) || data.groups.length > NAV_ROOT_LIMIT)
    const categoryCount = data.groups.length
    // 原型 13：自定义卡片（📌 常用组置顶）——唯一允许任意 URL 的手动例外（仍限 http(s)）；恒排第一不参与排序
    const custom = (cfg.customCards ?? []).filter(c => isHttpUrl(c.url))
    if (custom.length > 0) {
        data = {
            ...data,
            groups: [
                {
                    name: '常用',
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
    const top = template !== 'list' && allItems.length ? topRow(allItems, cfg) : null
    // 分组编号只生成一次，导航和内容共享，清单没有常用行。
    const groups = data.groups.map((g, i) => ({ ...g, id: 'g' + (i + Number(!!top)) }))
    const personal = template === 'home'
    const fullWidth = template === 'coast' || template === 'journal' || template === 'board'
    const split = template === 'orbit'
    const search = data.slug ? hero(data.slug, template, cfg, data.title) : ''
    // 宫格沿用侧栏阈值，其他版式从两个分类起显示索引。
    const showCategories = template !== 'grid' ? groups.length > 1 : groups.length + Number(!!top) >= NAV_ANCHOR_MIN_GROUPS
    const anchors = !grouped && data.slug && showCategories
        ? `<nav class="anchors" aria-label="分组导航"><b>分类浏览</b>${groups.map(g =>
            `<a href="#${g.id}">${categoryIcon(g.name)}<span>${esc(g.name)}</span><small>${g.items.length}</small></a>`
        ).join('')}</nav>` : ''
    const paths = new Map<string, string>()
    const categories = groups.map(g => {
        const path = g.parentId ? paths.get(g.parentId) + ' / ' + g.name : g.name
        if (g.folderId) paths.set(g.folderId, path)
        return section(g.id, path, g.items, template, cfg)
    }).join('')
    // 无脚本仍能按完整路径浏览各组。启用脚本时仅显示当前层，目录只引用已有区块。
    const browser = grouped ? `<div id="directory" tabindex="-1" hidden>
      <nav id="crumbs" aria-label="当前位置"></nav>
      <div class="dir-title"><h2 id="dir-title"></h2><a id="all-folders" href="#folders"></a></div>
      <nav class="folders" aria-label="分类浏览">${groups.map(g => {
          if (!g.folderId) return ''
          const id = encodeURIComponent(g.folderId)
          return `<a class="folder" href="#folder/${id}" data-section="${g.id}" data-parent="${encodeURIComponent(g.parentId ?? '')}">
            <i>${categoryIcon(g.name)}</i><span><strong>${esc(g.name)}</strong><small></small></span>
            <span class="amount">${g.total}</span><span aria-hidden="true">›</span></a>`
      }).join('')}</nav>
      <nav id="folder-pages" aria-label="分类分页"></nav>
    </div>` : ''
    const directory = personal && categories ? `<div class="shelf">${anchors}${browser}${categories}</div>` : browser + categories
    const navigation = split ? `<div class="console">${search}${anchors}</div>` : personal ? '' : anchors
    return `<!doctype html>
<html lang="zh-CN" data-theme="${esc(themeMode)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(data.title)}</title>
<style>${themeColor ? navStyle.replace('--accent: #4f6ef7', `--accent: ${themeColor}`) : navStyle}${layoutStyles[template] ?? ''}${grouped ? directoryStyle + frontStyle(template) : ''}</style>
</head>
<body id="top" data-template="${template}">
${personal ? meadow : ''}
<header><div class="bar">
  <a class="brand" href="#top">${compass}<span>${esc(data.title)}</span></a>
  <div class="tools"><span class="stats">${categoryCount} 个分类　·　${allItems.length} 个站点</span>
    ${data.slug ? `<button id="find" title="搜索 (/)" aria-label="聚焦搜索框" hidden>${inlineIcon('search')}</button>
    <button id="theme" title="切换明暗模式" aria-label="切换明暗模式" hidden>${inlineIcon('sun')}</button>` : ''}
  </div>
</div></header>
${fullWidth ? search : ''}
<div class="layout">
  ${navigation}
  <div class="content">
  ${fullWidth || split ? '' : search}
  <div id="status" role="status"></div>
  <main id="main">
  ${top ? section('g0', top.label, top.items, 'tiles', cfg) : ''}
  ${directory}
  ${allItems.length ? '' : '<div id="noresult">暂无可展示的站点</div>'}
  </main>
  ${opts.watermark ? `<footer>由 <a href="https://github.com/easeyeah/my-favorites">${PRODUCT_NAME}</a> 生成</footer>` : ''}
</div></div>
${data.slug ? navPageScript(data.slug, cfg, grouped, template) : ''}
</body></html>`
}

function navPageScript(slug: string, cfg: NavSiteConfig, grouped: boolean, template: NavTemplate): string {
    const engines = JSON.stringify(Object.fromEntries(Object.entries(NAV_SEARCH_ENGINES).map(([k, e]) => [k, e.url])))
    return `<script>
(() => {
  const byId = id => document.getElementById(id);
  const q = byId('q'), engine = byId('engine'), status = byId('status');
  const engines = ${engines};
  // 只排队可见图片。失败时保留域名首字，释放并发位。
  if ('IntersectionObserver' in window) {
    const pending = new Set();
    let running = 0;
    const pump = () => {
      while (running < ${NAV_ICON_CONCURRENCY} && pending.size) {
        const img = pending.values().next().value;
        pending.delete(img);
        observer.unobserve(img.parentElement);
        running++;
        const timer = setTimeout(() => finish('timeout'), ${NAV_ICON_TIMEOUT_MS});
        function finish(reason) {
          clearTimeout(timer);
          img.onload = img.onerror = null;
          if (reason) {
            img.parentElement.dataset.iconError = reason;
            img.removeAttribute('src');
          } else img.hidden = false;
          running--;
          pump();
        }
        img.onload = () => finish();
        img.onerror = () => finish('unavailable');
        img.src = img.dataset.src;
        img.removeAttribute('data-src');
      }
    };
    const observer = new IntersectionObserver(entries => {
      for (const item of entries) {
        const icon = item.target.firstElementChild;
        if (item.isIntersecting) pending.add(icon);
        else pending.delete(icon);
      }
      pump();
    });
    document.querySelectorAll('.favicon img').forEach(img => observer.observe(img.parentElement));
  }
  const tabs = document.querySelector('.switches');
  const rail = document.querySelector('.anchors');
  const shelf = rail?.closest('.shelf');
  let currentShelf;
  // 无脚本时所有分组照常展示。搜索跨组进行，清空后回到原先的分类。
  function showShelf(section) {
    currentShelf = section;
    shelf.dataset.paged = '';
    for (const s of sections) s.node.hidden = s !== section;
    highlight(section.chip);
  }
  const shortcuts = document.querySelector('[data-top]');
  const sections = Array.from(document.querySelectorAll('.group:not([data-top])'), node => ({
    node, chip: rail?.querySelector('a[href="#' + node.id + '"]'),
    name: node.querySelector('h2').textContent.toLowerCase(),
    count: node.querySelector('.count'),
    links: Array.from(node.querySelectorAll('.card'), a => ({
      row: a.closest('li') || a, key: (a.textContent + ' ' + a.getAttribute('href')).toLowerCase()
    }))
  }));
  let mode = 'site';
  let active;
  let selected;
  // 无脚本时完整展示。搜索期间不截断命中项，清空后恢复手动展开状态。
  const boardLimit = ${NAV_BOARD_VISIBLE};
  const board = document.body.dataset.template === 'board';
  if (board) {
    for (const s of sections) {
      if (s.links.length <= boardLimit) continue;
      const more = document.createElement('button');
      more.className = 'more';
      s.node.append(more);
      let expanded = false;
      s.fold = searching => {
        more.hidden = searching;
        if (searching) return;
        for (const link of s.links.slice(boardLimit)) link.row.hidden = !expanded;
        more.setAttribute('aria-expanded',String(expanded));
        more.textContent = expanded ? '收起' : '展开剩余 ' + (s.links.length - boardLimit) + ' 项';
      };
      more.onclick = () => {
        expanded = !expanded;
        s.fold(false);
        if (!expanded) s.node.scrollIntoView({block:'nearest'});
        track();
      };
      s.fold(false);
    }
  }
  function highlight(next) {
    if (!rail || next === active) return;
    active?.classList.remove('on');
    active?.removeAttribute('aria-current');
    active = next;
    if (!active) return;
    active.classList.add('on');
    active.setAttribute('aria-current','location');
    const box = active.getBoundingClientRect(), frame = rail.getBoundingClientRect();
    if (box.top < frame.top || box.bottom > frame.bottom || box.left < frame.left || box.right > frame.right) {
      rail.scrollBy(box.left-frame.left-12,box.top-frame.top-12);
    }
  }
  function track() {
    if (!rail) return;
    const visible = sections.filter(s => !s.node.hidden);
    const atEnd = scrollY > 0 && innerHeight + scrollY >= document.documentElement.scrollHeight - 2;
    // 并排分组以及页尾无法贴顶的分组，以访客刚选中的可见目标为准。
    if (selected && !selected.node.hidden) {
      const rect = selected.node.getBoundingClientRect();
      const edge = parseFloat(getComputedStyle(selected.node).scrollMarginTop);
      if (rect.top >= edge - 2 && rect.top < innerHeight) return highlight(selected.chip);
    }
    selected = undefined;
    const current = atEnd ? visible.at(-1) : visible.findLast(s =>
      s.node.getBoundingClientRect().top <= parseFloat(getComputedStyle(s.node).scrollMarginTop) + 2);
    const firstInRow = board && current && visible.find(s => s.node.offsetTop === current.node.offsetTop);
    highlight((firstInRow || current || visible[0])?.chip);
  }
  if (rail) {
    if (shelf) showShelf(sections[0]);
    else {
      window.addEventListener('scroll',track,{passive:true});
      window.addEventListener('resize',track);
    }
    sections.forEach(s => s.chip.addEventListener('click', event => {
      event.preventDefault();
      if (shelf && shelf.hasAttribute('data-paged')) {
        showShelf(s);
        return;
      }
      selected = s;
      s.node.scrollIntoView();
      highlight(s.chip);
    }));
    track();
  }
  function matchRows(s, value) {
    let hits = 0;
    const match = mode === 'category' && s.name.includes(value);
    for (const link of s.links) {
      const hit = !value || (mode === 'category' ? match : link.key.includes(value));
      link.row.hidden = !hit;
      if (hit) hits++;
    }
    s.fold?.(!!value);
    s.count.textContent = hits;
    s.node.hidden = !hits;
    return hits;
  }
  function filter() {
    selected = undefined;
    const value = mode === 'web' ? '' : q.value.trim().toLowerCase();
    const total = browse(value);
    status.textContent = !value ? '' : total ? '找到 ' + total + (${grouped} && mode === 'category' ? ' 个分类' : ' 个站点') :
      mode === 'category' ? '没有匹配的分类，试试其他关键词' : '未找到站点，按回车用' + engine.selectedOptions[0].text + '搜索';
    return total;
  }
  ${grouped ? directoryScript(template) : `
  function browse(value) {
    if (shortcuts) shortcuts.hidden = !!value;
    if (shelf) delete shelf.dataset.paged;
    let total = 0;
    for (const s of sections) {
      const n = matchRows(s, value);
      total += n;
      if (s.chip) {
        s.chip.hidden = !n;
        s.chip.querySelector('small').textContent = n;
      }
    }
    if (rail) rail.hidden = !total;
    if (shelf) {
      shelf.hidden = !total;
      if (!value) showShelf(currentShelf);
    }
    track();
    return total;
  }`}
  tabs.hidden = byId('find').hidden = byId('theme').hidden = false;
  tabs.querySelectorAll('button').forEach(btn => btn.onclick = () => {
    mode = btn.dataset.mode;
    tabs.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed',String(b === btn)));
    engine.hidden = mode === 'category';
    q.placeholder = {site:'搜索站点或输入网址',category:'输入分类名称',web:'输入网页关键词'}[mode];
    filter();
    q.focus();
  });
  function focusSearch() {
    scrollTo(0,0);
    q.focus({preventScroll:true});
    q.select();
  }
  byId('find').onclick = focusSearch;
  byId('theme').onclick = () => {
    const root = document.documentElement;
    const dark = root.dataset.theme === 'dark' || (root.dataset.theme === 'system' && matchMedia('(prefers-color-scheme:dark)').matches);
    root.dataset.theme = dark ? 'light' : 'dark';
  };
  document.addEventListener('keydown', e => {
    if (e.key === '/' && !e.metaKey && !e.altKey && !e.ctrlKey && e.target !== q && !e.isComposing) {
      e.preventDefault();
      focusSearch();
    }
  });
  q.oninput = engine.onchange = filter;
  q.onkeydown = e => {
    if (e.key === 'Escape' && !e.isComposing) { q.value = ''; filter(); }
  };
  byId('navsearch').onsubmit = e => {
    e.preventDefault();
    const value = q.value.trim();
    if (!value) return;
    if (mode === 'category') {
      if (filter()) ${grouped ? "document.querySelector('.folder:not([hidden])').click();" : 'sections.find(s => !s.node.hidden).node.scrollIntoView();'}
      return;
    }
    if (/^https?:\\/\\//i.test(value)) { location.href = value; return; }
    if (mode === 'site' && filter()) return;
    location.href = engines[engine.value] + encodeURIComponent(value);
  };
  if (byId('greet')) {
    const tick = () => {
      const now = new Date();
      const h = now.getHours();
      byId('greet').textContent = h < 6 ? '夜深了' : h < 11 ? '早上好' : h < 14 ? '中午好' : h < 18 ? '下午好' : '晚上好';
      ${cfg.showClock === false ? '' : `
      byId('navclock').textContent = now.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
      byId('navdate').textContent = now.toLocaleDateString('zh-CN',{month:'long',day:'numeric',weekday:'short'});`}
      setTimeout(tick, 60000 - Date.now() % 60000);
    };
    tick();
  }
  // blob 预览不可上报。委托点击避免给每个链接安装监听器。
  if (location.protocol !== 'blob:') byId('main').addEventListener('click', e => {
    const a = e.target.closest('a[data-bid]');
    if (!a) return;
    const payload = JSON.stringify({bookmarkId:a.dataset.bid});
    const url = '/s/${encodeURIComponent(slug)}/click';
    if (!navigator.sendBeacon?.(url,payload)) {
      fetch(url,{method:'POST',body:payload,keepalive:true}).catch(() => console.warn('点击统计发送失败'));
    }
  });
})();
</script>`
}

/** 密码访问页（F4.4；DEV-01：改为 POST 验证，密码不进查询参数） */
export function renderPasswordPage(title: string, slug: string, error = false): string {
    return `<!doctype html>
<html lang="zh-CN" data-theme="system"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · 访问验证</title>
<style>${navStyle}
  .box form { display:block;padding:0;box-shadow:none }
  .box { width: min(92%,360px);overflow-wrap:anywhere; margin: 15vh auto; background: var(--card); border: 1px solid var(--border);
         border-radius: 16px; padding: 32px; text-align: center; }
  .box input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid var(--border);
          background: var(--bg); color: var(--text); margin: 16px 0; }
  button { padding: 10px 24px; border-radius: 10px; border: none; background: var(--accent); color: #fff; cursor: pointer; }
  .err { color: #e5484d; font-size: 13px; }
</style></head>
<body><div class="box">${compass}<h2 style="margin:0">${esc(title)}</h2><p style="color:var(--muted)">此导航站已开启访问验证</p>
<form method="post" action="/s/${esc(slug)}/auth">
<input name="password" type="password" placeholder="访问密码" autofocus required>
${error ? '<p class="err">密码不正确，或尝试过于频繁，请稍后再试</p>' : ''}
<button>进入</button></form>
</div><footer>由 ${PRODUCT_NAME} 生成</footer></body></html>`
}

/** DEV-01：未发布站点占位页（存量站点升级后待管理员确认发布范围） */
export function renderUnpublishedPage(title: string): string {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>${esc(title)}</title></head>
<body style="font:15px/1.6 -apple-system,sans-serif;max-width:480px;margin:20vh auto;padding:0 24px;color:#333">
<h2>该站点暂未发布</h2><p>导航站升级后需要在管理台重新确认发布范围（书签/目录选择）后才会对外可见。这是 v0.4 的安全变更：公开内容不再默认全库。</p>
</body></html>`
}
