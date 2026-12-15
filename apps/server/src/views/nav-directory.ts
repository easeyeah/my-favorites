import type { NavTemplate } from '@mf/shared'
import { frontScript } from './nav-front'

/** 首页最多展示八个分区或快捷分类，剩余目录保留在完整索引。 */
export const NAV_ROOT_LIMIT = 8
/** 索引和子分类可占桌面四列四行，避免大量同级入口把直属站点挤到页底。 */
export const NAV_DIRECTORY_PAGE_SIZE = 16
/** 分类卡片的单行预览最多给两个子分类名或站点名。 */
export const NAV_FOLDER_HINT_SIZE = 2

/** 与即时搜索共享已经过公开范围校验的区块，不拼接用户 HTML，不另发请求，支持 blob 预览。 */
export function directoryScript(template: NavTemplate) {
    return `
  const directory = byId('directory'), crumbs = byId('crumbs');
  const title = byId('dir-title'), all = byId('all-folders');
  const siteTitle = document.title;
  const groups = new Map(sections.map(s => [s.node.id, s]));
  const folders = new Map(), roots = [];
  for (const link of directory.querySelectorAll('.folder')) {
    const s = groups.get(link.dataset.section);
    s.link = link;
    s.path = s.node.querySelector('h2').textContent;
    s.label = link.querySelector('strong').textContent;
    s.hint = link.querySelector('small');
    s.children = [];
    s.parent = folders.get('#folder/' + link.dataset.parent);
    (s.parent?.children || roots).push(s);
    folders.set(link.hash, s);
  }
  function anchor(hash, label) {
    const a = document.createElement('a');
    a.href = hash;
    a.textContent = label;
    return a;
  }
  ${frontScript(template, NAV_ROOT_LIMIT)}
  const samples = el('div','samples');
  directory.append(samples);
  function pageEntries(entries, home, searching, hash, query) {
    const pager = byId('folder-pages');
    pager.replaceChildren();
    if (searching) return new Set();
    if (home) return new Set();
    const size = ${NAV_DIRECTORY_PAGE_SIZE};
    const pages = Math.ceil(entries.length / size);
    const requested = Number(new URLSearchParams(query).get('page'));
    const page = Number.isInteger(requested) ? Math.max(1, Math.min(pages, requested)) : 1;
    if (pages > 1) {
      if (page > 1) pager.append(anchor(hash + '?page=' + (page-1), '上一页'));
      pager.append(page + ' / ' + pages);
      if (page < pages) pager.append(anchor(hash + '?page=' + (page+1), '下一页'));
    }
    return new Set(entries.slice((page - 1) * size, page * size));
  }
  function browse(value) {
    const categories = !!value && mode === 'category';
    const [hash, query] = location.hash.split('?');
    const current = folders.get(hash);
    const index = hash === '#folders';
    const home = !current && !index && !value;
    const entries = current?.children || roots;
    const shown = pageEntries(entries, home, value, hash, query);
    displayFront(home);
    directory.classList.toggle('is-front',home);
    samples.replaceChildren();
    if (shortcuts) shortcuts.hidden = !home;
    document.body.toggleAttribute('data-inner', !home && !value);
    document.title = current ? current.label + ' · ' + siteTitle : index ? '全部分类 · ' + siteTitle : siteTitle;
    crumbs.replaceChildren();
    if (!value && !home) {
      crumbs.append(anchor('#top','首页'));
      const path = [];
      for (let s = current; s; s = s.parent) path.unshift(s);
      for (const s of path) {
        crumbs.append(' / ', s === current ? s.label : anchor(s.link.hash, s.label));
      }
      if (index) crumbs.append(' / 全部分类');
    }
    all.hidden = !home;
    all.textContent = '全部分类 →';
    title.textContent = current ? '子分类' : ${JSON.stringify({
        grid: '分类导航', list: '书签目录', cards: '书签速查', home: '我的书签',
        coast: '分类速览', journal: '本期选读', board: '分类看板', orbit: '应用桌面',
    }[template])};
    if (home && topics !== roots) {
      const parent = topics[0].parent;
      title.replaceChildren(anchor(parent.link.hash, parent.path + ' ›'));
    }
    title.parentElement.hidden = !!value || index || (!!current && !entries.length);
    directory.classList.toggle('matching',categories);
    let total = 0;
    for (const s of sections) {
      if (s.link) {
        const match = categories && (s.label.toLowerCase().includes(value) ||
          (value.includes('/') && s.name.replaceAll(' ', '').includes(value.replaceAll(' ', ''))));
        s.link.hidden = value ? !match : !shown.has(s);
        if (!s.link.hidden) {
          const preview = s.children.length
            ? s.children.slice(0, ${NAV_FOLDER_HINT_SIZE}).map(c => c.label)
            : s.links.slice(0, ${NAV_FOLDER_HINT_SIZE}).map(l => l.row.querySelector('.label')?.textContent || l.row.textContent.trim());
          s.hint.textContent = categories ? s.path : preview.join(' · ');
          s.link.title = s.path;
          if (match) total++;
        }
      }
      const show = value ? !categories : s.link ? s === current : home;
      s.node.hidden = !show || !s.links.length;
      if (s.node.hidden) continue;
      const hits = matchRows(s, value);
      if (s.link) s.node.querySelector('h2').replaceChildren(value ? anchor(s.link.hash, s.path) : '本级站点');
      total += hits;
    }
    // 纯父节点也提供可用站点，免去逐层点到叶子的成本。
    if (!value && current && !current.links.length) {
      const preview = [];
      const queue = Array.from(shown);
      for (const branch of queue) {
        for (const item of branch.links.slice(0, capacity - preview.length)) preview.push(item);
        if (preview.length === capacity) break;
        for (const child of branch.children) queue.push(child);
      }
      const label = el('h2','sample-title');
      label.textContent = '下级站点';
      const body = el(layout === 'list' ? 'ul' : 'div', layout === 'home' ? 'tiles wide' : layout);
      samples.append(label, body);
      place(body, preview);
    }
    directory.hidden = !!value && (!categories || total === 0);
    const shelf = directory.closest('.shelf');
    if (shelf) shelf.hidden = !!value && !total;
    return total;
  }
  function navigate() {
    q.value = '';
    filter();
    scrollTo(0,0);
    directory.focus({preventScroll:true});
  }
  window.addEventListener('hashchange', navigate);
  document.addEventListener('click', e => {
    const a = e.target.closest('a[href^="#"]');
    if (a && a.hash === location.hash && !e.metaKey && !e.ctrlKey && !e.shiftKey) {
      e.preventDefault();
      navigate();
    }
  });
  filter();
  document.body.dataset.ready = '';
`

}

export const directoryStyle = `
@media(scripting:enabled){body:not([data-ready]) .group:not([data-top]){display:none}}
#directory{grid-column:1/-1;min-width:0;margin:24px 0 12px;outline:none}
#crumbs:not(:empty){display:flex;gap:8px;align-items:center;flex-wrap:wrap;overflow-wrap:anywhere;color:var(--text);font-size:16px;font-weight:650;margin-bottom:18px}
#all-folders{flex:none}
#crumbs a,#all-folders{color:var(--ink);font-size:14px;font-weight:550;padding:5px 0}
#directory a:hover,.heading h2 a:hover{color:var(--ink);text-decoration:underline}
#folder-pages:not(:empty){display:flex;align-items:center;justify-content:center;gap:18px;color:var(--muted);margin:18px auto 0}
#folder-pages a{padding:6px 12px;color:var(--ink);background:var(--wash);border-radius:10px}
.matching .folder small{white-space:normal;overflow-wrap:anywhere}
.dir-title{display:flex;align-items:center;justify-content:space-between;margin-bottom:14px}
.folders{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:14px}
.folder{display:flex;align-items:center;gap:12px;background:var(--card);padding:18px;border-radius:16px;box-shadow:var(--shadow);min-width:0}
#directory .folder:hover,.folder:focus-visible{text-decoration:none;box-shadow:0 6px 22px #19294a0f,inset 0 0 0 1px var(--accent)}
.folder i{display:grid;place-items:center;width:42px;height:42px;flex:none;border-radius:13px;background:var(--wash);color:var(--ink);font-size:21px}
.folder span:nth-child(2){min-width:0;flex:1}
.folder strong,.folder small{display:block;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
.folder strong{font-size:16px}
.folder small,.amount{font-size:12px;color:var(--muted)}
.folder small{margin-top:3px}
.amount{font-variant-numeric:tabular-nums}
.folder span:last-child{font-size:22px;color:var(--muted)}
[data-inner]:is([data-template=grid],[data-template=coast],[data-template=journal]) .hero{min-height:148px;padding-block:16px}
[data-inner][data-template=home] #greeting{display:none}
[data-template=home] #directory{margin:0}
[data-template=home] .shelf .group{margin-top:16px}

[data-template=coast] .folder i,[data-template=orbit] .folder i{border-radius:50%}
[data-template=board] #directory{margin:8px 0}
[data-template=orbit] .folders{grid-template-columns:repeat(2,minmax(0,1fr))}
:is([data-template=list],[data-template=journal]) .folders{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:36px;row-gap:0;counter-reset:folder}
:is([data-template=list],[data-template=journal]) .folder{border-radius:0;box-shadow:none;border-block-start:1px solid var(--border);background:none;padding:14px 0;counter-increment:folder}
:is([data-template=list],[data-template=journal]) .folder i{display:none}
:is([data-template=list],[data-template=journal]) .folder:before{content:counter(folder,decimal-leading-zero);color:var(--ink);font:14px monospace}
[data-template=journal] .folder:before{font:italic 24px Georgia}
[data-template=journal] .folder strong{font-family:Georgia,"Songti SC",serif;font-size:19px}
@media(max-width:1120px){.folders{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:650px){
 #directory{margin-top:18px}.dir-title{margin-bottom:10px}
 .matching .folders{grid-template-columns:1fr}
 .matching .folder{display:flex}
 .folders{gap:9px}.folder{padding:12px;gap:7px;display:grid;grid-template-columns:1fr auto}
 .folder i{width:30px;height:30px;font-size:16px;border-radius:9px}
 .folder span:nth-child(2){grid-row:2;grid-column:1/-1}
 .folder strong{font-size:14px}.folder span:last-child{display:none}
 :is([data-template=list],[data-template=journal]) .folders{grid-template-columns:1fr}
 :is([data-template=list],[data-template=journal]) .folder{display:flex;gap:12px;padding:10px 4px}
 #crumbs:not(:empty){gap:6px;font-size:14px;margin-bottom:12px}
}
`
